"""Indexed multi-channel retrieval and non-overlapping coreference case packaging."""

from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass
from typing import Iterable

from asset_coreference_contracts import SUBJECT_CATEGORIES, fail, normalized_text, stable_id
from delivery_validation_support import clean_text


SUBJECT_PRIORITY = {"characters": 0, "creatures": 1, "extras": 2}
MAX_CASE_ALIASES_PER_CANDIDATE = 8
MAX_CASE_EVIDENCE_PER_CANDIDATE = 12


def compatible_categories(left: str, right: str) -> bool:
    if left == right:
        return True
    return left in SUBJECT_CATEGORIES and right in SUBJECT_CATEGORIES


def all_evidence_ids(candidate: dict[str, object]) -> list[str]:
    result = []
    for field in ("mentions", "explicitIdentityLinks"):
        for item in candidate.get(field, []):
            result.extend(item.get("evidenceBlockIds", []))
    return list(dict.fromkeys(result))


def case_evidence_ids(candidate: dict[str, object]) -> list[str]:
    """Keep the strongest evidence choices bounded for Structured Outputs."""
    result = []
    # Explicit identity statements carry more identity information than
    # repeated scene mentions, so preserve them first.
    for field in ("explicitIdentityLinks", "mentions"):
        for item in candidate.get(field, []):
            result.extend(item.get("evidenceBlockIds", []))
    return list(dict.fromkeys(result))[:MAX_CASE_EVIDENCE_PER_CANDIDATE]


def enrich_candidate(
    candidate: dict[str, object], evidence: dict[str, str], rules: dict[str, object]
) -> dict[str, object]:
    searchable_parts = [
        clean_text(candidate.get("proposedName")),
        *[clean_text(value) for value in candidate.get("aliases", [])],
        clean_text(candidate.get("scriptSetting")),
        *[clean_text(mention.get("surface")) for mention in candidate.get("mentions", [])],
        *[evidence.get(block_id, "") for block_id in all_evidence_ids(candidate)],
    ]
    searchable = "\n".join(part for part in searchable_parts if part)
    matches = []
    for regex_rule in rules["compiledRegexRules"]:
        if not regex_rule["compiled"].search(searchable):
            continue
        location = "unknown"
        for location_rule in rules["compiledLocationRules"]:
            if location_rule["compiled"].search(searchable):
                location = location_rule["location"]
                break
        matches.append({
            "featureType": regex_rule["featureType"],
            "featureValue": regex_rule["featureValue"],
            "location": location,
            "ruleId": regex_rule["id"],
            "weight": regex_rule["weight"],
        })
    unique = {}
    for match in matches:
        key = (match["featureType"], match["featureValue"], match["location"])
        unique[key] = max(unique.get(key, match), match, key=lambda value: value["weight"])
    return {**candidate, "_regexMatches": list(unique.values())}


def name_tokens(candidate: dict[str, object]) -> dict[str, str]:
    values = [clean_text(candidate.get("proposedName")), *candidate.get("aliases", [])]
    return {normalized_text(value): value for value in values if normalized_text(value)}


def regex_tokens(candidate: dict[str, object]) -> dict[str, tuple[int, list[str]]]:
    result = {}
    for match in candidate.get("_regexMatches", []):
        parts = [match["featureType"], match["featureValue"], match["location"]]
        result["|".join(parts)] = (int(match["weight"]), parts)
    return result


def _channel_indexes(records: list[dict[str, object]]):
    token_maps = {}
    indexes = {
        "name_alias": defaultdict(list),
        "regex": defaultdict(list),
    }
    for candidate in records:
        candidate_id = candidate["candidateId"]
        maps = {
            "name_alias": {key: (100, [display]) for key, display in name_tokens(candidate).items()},
            "regex": regex_tokens(candidate),
        }
        token_maps[candidate_id] = maps
        for channel, values in maps.items():
            for token in values:
                indexes[channel][token].append(candidate_id)
    return token_maps, indexes


def _pair_key(left: str, right: str) -> tuple[str, str]:
    return (left, right) if left < right else (right, left)


def retrieve_pairs(
    candidates: Iterable[dict[str, object]], rules: dict[str, object]
) -> list[dict[str, object]]:
    """Retrieve plausible pairs through bounded postings instead of an O(n²) scan."""
    records = list(candidates)
    by_id = {record["candidateId"]: record for record in records}
    token_maps, indexes = _channel_indexes(records)
    maximum_posting = int(rules["retrieval"]["maxPostingSize"])
    contributions: dict[tuple[str, str], dict[str, dict[str, object]]] = defaultdict(dict)
    for channel, index in indexes.items():
        for token, member_ids in index.items():
            if len(member_ids) < 2 or len(member_ids) > maximum_posting:
                continue
            for left_index, left_id in enumerate(member_ids):
                for right_id in member_ids[left_index + 1:]:
                    if not compatible_categories(by_id[left_id]["category"], by_id[right_id]["category"]):
                        continue
                    left_value = token_maps[left_id][channel][token]
                    right_value = token_maps[right_id][channel][token]
                    weight = max(left_value[0], right_value[0])
                    key = _pair_key(left_id, right_id)
                    item = contributions[key].setdefault(channel, {"score": 0, "matches": []})
                    item["score"] += weight
                    item["matches"].append(left_value[1])
    # Explicit links are directional and must survive even when they assert
    # different_from (negative score). They are indexed against names/aliases.
    names_index = indexes["name_alias"]
    for source in records:
        source_id = source["candidateId"]
        for link in source.get("explicitIdentityLinks", []):
            token = normalized_text(link.get("targetText"))
            target_posting = names_index.get(token, [])
            if len(target_posting) > maximum_posting:
                continue
            for target_id in target_posting:
                if target_id == source_id or not compatible_categories(
                    source["category"], by_id[target_id]["category"]
                ):
                    continue
                key = _pair_key(source_id, target_id)
                item = contributions[key].setdefault("explicit_identity", {"score": 0, "matches": []})
                relation_score = {"same_as": 140, "different_from": -200, "possibly_same_as": 45}[
                    link["relation"]
                ]
                # One explicit contradiction dominates all positive fuzzy channels.
                item["score"] = min(item["score"], relation_score) \
                    if relation_score < 0 else max(item["score"], relation_score)
                item["matches"].append({
                    "relation": link["relation"], "targetText": link["targetText"],
                })
    edges = []
    minimum = int(rules["retrieval"]["minimumScore"])
    for (left_id, right_id), channel_values in contributions.items():
        channels = []
        score = 0
        explicit_negative = False
        for channel in ("name_alias", "regex", "explicit_identity"):
            item = channel_values.get(channel)
            if not item:
                continue
            channel_score = min(100, item["score"]) if channel != "explicit_identity" else item["score"]
            if channel == "explicit_identity" and channel_score < 0:
                explicit_negative = True
            score += channel_score
            channels.append({"channel": channel, "score": channel_score, "matches": item["matches"]})
        if score < minimum and not explicit_negative:
            continue
        edges.append({
            "leftCandidateId": left_id, "rightCandidateId": right_id,
            "score": score, "channels": channels,
        })
    # Mutual top-K keeps recall bounded without depending on candidate completion order.
    top_k = int(rules["retrieval"]["topK"])
    by_candidate = {record["candidateId"]: [] for record in records}
    for edge in edges:
        by_candidate[edge["leftCandidateId"]].append(edge)
        by_candidate[edge["rightCandidateId"]].append(edge)
    # Explicit screenplay identity statements are authoritative retrieval
    # signals. In particular, a negative different_from edge sorts below fuzzy
    # matches and must not disappear merely because both endpoints hit top-K.
    strong_edge_score = int(rules["retrieval"]["strongEdgeScore"])
    selected = {
        (edge["leftCandidateId"], edge["rightCandidateId"])
        for edge in edges
        if edge["score"] >= strong_edge_score
        or any(channel["channel"] == "explicit_identity" for channel in edge["channels"])
    }
    edge_by_key = {
        (edge["leftCandidateId"], edge["rightCandidateId"]): edge
        for edge in edges
        if (edge["leftCandidateId"], edge["rightCandidateId"]) in selected
    }
    for candidate_edges in by_candidate.values():
        candidate_edges.sort(key=lambda item: (-item["score"], item["leftCandidateId"], item["rightCandidateId"]))
        for edge in candidate_edges[:top_k]:
            key = (edge["leftCandidateId"], edge["rightCandidateId"])
            selected.add(key)
            edge_by_key[key] = edge
    return [edge_by_key[key] for key in sorted(selected)]


class UnionFind:
    def __init__(self, values: Iterable[str]):
        self.parent = {value: value for value in values}

    def find(self, value: str) -> str:
        parent = self.parent[value]
        if parent != value:
            self.parent[value] = self.find(parent)
        return self.parent[value]

    def union(self, left: str, right: str) -> None:
        left_root, right_root = self.find(left), self.find(right)
        if left_root != right_root:
            self.parent[max(left_root, right_root)] = min(left_root, right_root)


def _edge_key(edge: dict[str, object]) -> tuple[str, str, int]:
    left, right = sorted((edge["leftCandidateId"], edge["rightCandidateId"]))
    return left, right, -int(edge.get("score", 0))


def _bounded_edge_packages(
    ordered_ids: list[str],
    edges: list[dict[str, object]],
    maximum: int,
) -> list[tuple[list[str], list[dict[str, object]]]]:
    """Cover every retrieval edge with connected, bounded, deterministic cases."""
    if len(ordered_ids) <= maximum:
        return [(ordered_ids, sorted(edges, key=_edge_key))]
    ordered_edges = sorted(edges, key=_edge_key)
    adjacency: dict[str, list[int]] = defaultdict(list)
    for index, edge in enumerate(ordered_edges):
        adjacency[edge["leftCandidateId"]].append(index)
        adjacency[edge["rightCandidateId"]].append(index)
    unassigned = set(range(len(ordered_edges)))
    order = {candidate_id: index for index, candidate_id in enumerate(ordered_ids)}
    packages = []
    while unassigned:
        seed_index = min(unassigned)
        seed = ordered_edges[seed_index]
        members = {seed["leftCandidateId"], seed["rightCandidateId"]}
        selected_indexes = []
        frontier = sorted(members, key=order.__getitem__)
        unassigned.remove(seed_index)
        selected_indexes.append(seed_index)
        cursor = 0
        while cursor < len(frontier):
            candidate_id = frontier[cursor]
            cursor += 1
            incident = sorted(
                (index for index in adjacency[candidate_id] if index in unassigned),
                key=lambda index: (
                    len({
                        ordered_edges[index]["leftCandidateId"],
                        ordered_edges[index]["rightCandidateId"],
                    }.difference(members)),
                    index,
                ),
            )
            for index in incident:
                if index not in unassigned:
                    continue
                edge = ordered_edges[index]
                endpoints = {edge["leftCandidateId"], edge["rightCandidateId"]}
                new_members = endpoints.difference(members)
                if len(members) + len(new_members) > maximum:
                    continue
                unassigned.remove(index)
                selected_indexes.append(index)
                for new_member in sorted(new_members, key=order.__getitem__):
                    members.add(new_member)
                    frontier.append(new_member)
        packages.append((
            sorted(members, key=order.__getitem__),
            [ordered_edges[index] for index in sorted(selected_indexes)],
        ))
    return packages


def _case_candidate(
    candidate: dict[str, object], evidence: dict[str, str]
) -> dict[str, object]:
    selected_evidence = case_evidence_ids(candidate)
    return {
        key: candidate[key]
        for key in (
            "candidateId", "category", "episode", "proposedName", "scriptSetting",
            "explicitIdentityLinks", "firstRequiredOrder",
        )
    } | {
        "aliases": list(candidate.get("aliases", []))[:MAX_CASE_ALIASES_PER_CANDIDATE],
        "mentions": candidate.get("mentions", []),
        "evidence": [
            {"blockId": block_id, "text": evidence[block_id]}
            for block_id in selected_evidence if block_id in evidence
        ],
    }


def build_case_packages(
    candidates: Iterable[dict[str, object]],
    edges: Iterable[dict[str, object]],
    evidence: dict[str, str],
    rules: dict[str, object],
) -> list[dict[str, object]]:
    by_id = {candidate["candidateId"]: candidate for candidate in candidates}
    edge_list = list(edges)
    union = UnionFind(by_id)
    for edge in edge_list:
        union.union(edge["leftCandidateId"], edge["rightCandidateId"])
    groups: dict[str, set[str]] = defaultdict(set)
    for edge in edge_list:
        groups[union.find(edge["leftCandidateId"])].update((
            edge["leftCandidateId"], edge["rightCandidateId"],
        ))
    maximum = int(rules["retrieval"]["maxCaseCandidates"])
    cases = []
    for member_ids in sorted(groups.values(), key=lambda values: sorted(values)):
        ordered_ids = sorted(member_ids, key=lambda candidate_id: (
            int(by_id[candidate_id]["episode"]), int(by_id[candidate_id]["firstRequiredOrder"]),
            candidate_id,
        ))
        selected_edges = [
            edge for edge in edge_list
            if edge["leftCandidateId"] in member_ids and edge["rightCandidateId"] in member_ids
        ]
        bounded_packages = _bounded_edge_packages(ordered_ids, selected_edges, maximum)
        for package_ids, package_edges in bounded_packages:
            case_candidates = [_case_candidate(by_id[candidate_id], evidence) for candidate_id in package_ids]
            case_category = min(
                (candidate["category"] for candidate in case_candidates),
                key=lambda value: SUBJECT_PRIORITY.get(value, 10),
            )
            case_identity = package_ids if len(bounded_packages) == 1 else [
                "partition-v1", *package_ids,
                *(f"{edge['leftCandidateId']}|{edge['rightCandidateId']}" for edge in package_edges),
            ]
            cases.append({
                "schemaVersion": 1,
                "caseId": stable_id("CASE", *case_identity),
                "category": case_category,
                "candidates": case_candidates,
                "retrievalEdges": sorted(
                    package_edges,
                    key=lambda item: (-item["score"], item["leftCandidateId"], item["rightCandidateId"]),
                ),
            })
    return cases


@dataclass(frozen=True)
class CoreferenceArtifacts:
    candidates: tuple[dict[str, object], ...]
    retrieval_edges: tuple[dict[str, object], ...]
    cases: tuple[dict[str, object], ...]


def prepare_coreference_artifacts(
    analyses: Iterable[dict[str, object]],
    raw_by_episode: dict[int, dict[str, object]],
    rules: dict[str, object],
) -> CoreferenceArtifacts:
    from asset_coreference_contracts import COREF_CATEGORIES, raw_blocks

    candidates, evidence = [], {}
    for analysis in sorted(analyses, key=lambda value: int(value["episode"])):
        episode = int(analysis["episode"])
        raw = raw_by_episode[episode]
        blocks = raw_blocks(raw, episode)
        episode_evidence = {block_id: block["text"] for block_id, block in blocks.items()}
        evidence.update(episode_evidence)
        for category in COREF_CATEGORIES:
            for candidate in analysis["candidates"][category]:
                candidates.append(enrich_candidate(candidate, episode_evidence, rules))
    edges = retrieve_pairs(candidates, rules)
    cases = build_case_packages(candidates, edges, evidence, rules)
    return CoreferenceArtifacts(tuple(candidates), tuple(edges), tuple(cases))
