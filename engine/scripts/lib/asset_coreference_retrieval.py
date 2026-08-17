"""Exact alias-posting retrieval and bounded coreference case packaging."""

from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass
from typing import Iterable

from asset_coreference_contracts import SUBJECT_CATEGORIES, normalized_text, stable_id
from delivery_validation_support import clean_text


SUBJECT_PRIORITY = {"characters": 0, "creatures": 1, "extras": 2}
MAX_CASE_ALIASES_PER_CANDIDATE = 8
MAX_CASE_EVIDENCE_PER_CANDIDATE = 12
MAX_CASE_NAME_CLAIMS_PER_CANDIDATE = MAX_CASE_ALIASES_PER_CANDIDATE + 1


def compatible_categories(left: str, right: str) -> bool:
    if left == right:
        return True
    return left in SUBJECT_CATEGORIES and right in SUBJECT_CATEGORIES


def all_evidence_ids(candidate: dict[str, object]) -> list[str]:
    values = list(candidate.get("evidenceBlockIds", []))
    for claim in candidate.get("nameClaims", []):
        values.extend(claim.get("evidenceBlockIds", []))
    return list(dict.fromkeys(values))


def case_evidence_ids(
    candidate: dict[str, object], selected_claims: Iterable[dict[str, object]],
) -> list[str]:
    """Keep both visual facts and name-claim facts visible to the Resolver."""
    visual = list(dict.fromkeys(candidate.get("evidenceBlockIds", [])))
    identity = []
    for claim in selected_claims:
        identity.extend(claim.get("evidenceBlockIds", []))
    for claim in candidate.get("nameClaims", []):
        identity.extend(claim.get("evidenceBlockIds", []))
    identity = list(dict.fromkeys(identity))
    result = []
    for values in (visual[:6], identity[:6], visual[6:], identity[6:]):
        for block_id in values:
            if block_id not in result:
                result.append(block_id)
            if len(result) == MAX_CASE_EVIDENCE_PER_CANDIDATE:
                return result
    return result


def enrich_candidate(
    candidate: dict[str, object], evidence: dict[str, str], rules: dict[str, object]
) -> dict[str, object]:
    """Return a detached candidate without deriving fuzzy identity features."""
    del evidence, rules
    return {**candidate}


def name_tokens(candidate: dict[str, object]) -> dict[str, str]:
    values = [clean_text(claim.get("text")) for claim in candidate.get("nameClaims", [])]
    return {normalized_text(value): value for value in values if normalized_text(value)}


def _pair_key(left: str, right: str) -> tuple[str, str]:
    return (left, right) if left < right else (right, left)


def retrieve_pairs(
    candidates: Iterable[dict[str, object]], rules: dict[str, object]
) -> list[dict[str, object]]:
    """Connect exact name/alias postings in linear space, without fuzzy scoring."""
    records = list(candidates)
    by_id = {record["candidateId"]: record for record in records}
    index: dict[str, list[str]] = defaultdict(list)
    displays: dict[tuple[str, str], str] = {}
    for candidate in records:
        candidate_id = candidate["candidateId"]
        for token, display in name_tokens(candidate).items():
            index[token].append(candidate_id)
            displays[(candidate_id, token)] = display
    maximum_posting = int(rules["retrieval"]["maxPostingSize"])
    contributions: dict[tuple[str, str], dict[str, str]] = defaultdict(dict)
    for token, posting in sorted(index.items()):
        buckets: dict[str, list[str]] = defaultdict(list)
        for candidate_id in posting:
            category = by_id[candidate_id]["category"]
            bucket = "subjects" if category in SUBJECT_CATEGORIES else category
            buckets[bucket].append(candidate_id)
        for member_ids in buckets.values():
            ordered = sorted(set(member_ids), key=lambda candidate_id: (
                int(by_id[candidate_id]["episode"]),
                int(by_id[candidate_id]["firstRequiredOrder"]),
                candidate_id,
            ))
            if len(ordered) < 2 or len(ordered) > maximum_posting:
                continue
            # A deterministic chain connects the complete exact-label posting.
            # It preserves the component while avoiding a quadratic pair clique.
            for left_id, right_id in zip(ordered, ordered[1:]):
                key = _pair_key(left_id, right_id)
                contributions[key][token] = displays[(left_id, token)]
    return [
        {
            "leftCandidateId": left_id,
            "rightCandidateId": right_id,
            "score": 100,
            "channels": [{
                "channel": "name_alias",
                "score": 100,
                "matches": [[display] for display in contributions[(left_id, right_id)].values()],
            }],
        }
        for left_id, right_id in sorted(contributions)
    ]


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


def _selected_name_claims(
    candidate: dict[str, object], relevant_tokens: set[str],
) -> list[dict[str, object]]:
    claims = list(candidate.get("nameClaims", []))
    selected = []
    for claim in [
        *(item for item in claims if item.get("role") == "primary"),
        *(item for item in claims if normalized_text(item.get("text")) in relevant_tokens),
        *claims,
    ]:
        token = normalized_text(claim.get("text"))
        if token and all(normalized_text(item.get("text")) != token for item in selected):
            selected.append(claim)
        if len(selected) == MAX_CASE_NAME_CLAIMS_PER_CANDIDATE:
            break
    return [{
        "text": clean_text(claim.get("text")),
        "role": clean_text(claim.get("role")),
        "evidenceBlockIds": list(claim.get("evidenceBlockIds", [])),
    } for claim in selected]


def _case_candidate(
    candidate: dict[str, object], evidence: dict[str, str], relevant_tokens: set[str],
) -> dict[str, object]:
    selected_claims = _selected_name_claims(candidate, relevant_tokens)
    selected_evidence = case_evidence_ids(candidate, selected_claims)
    return {
        key: candidate[key]
        for key in (
            "candidateId", "category", "episode", "proposedName",
            "visualEvidenceMode", "scriptSetting", "evidenceBlockIds",
            "firstRequiredOrder",
        )
    } | {
        "aliases": [
            claim["text"] for claim in selected_claims if claim["role"] == "alias"
        ],
        "nameClaims": selected_claims,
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
    alias_claims: Iterable[dict[str, object]] = (),
) -> list[dict[str, object]]:
    by_id = {candidate["candidateId"]: candidate for candidate in candidates}
    edge_list = list(edges)
    claim_list = list(alias_claims)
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
            relevant_tokens: dict[str, set[str]] = defaultdict(set)
            for edge in package_edges:
                for channel in edge.get("channels", []):
                    channel_name = channel.get("channel")
                    if channel_name not in {"name_alias", "residual_target"}:
                        continue
                    tokens = {
                        normalized_text(value)
                        for match in channel.get("matches", [])
                        if isinstance(match, list) and match
                        for value in (
                            match[:1] if channel_name == "name_alias" else match[:2]
                        )
                        if normalized_text(value)
                    }
                    candidate_ids = (
                        (edge["leftCandidateId"], edge["rightCandidateId"])
                        if channel_name == "name_alias" else package_ids
                    )
                    for candidate_id in candidate_ids:
                        relevant_tokens[candidate_id].update(tokens)
            case_candidates = [
                _case_candidate(by_id[candidate_id], evidence, relevant_tokens[candidate_id])
                for candidate_id in package_ids
            ]
            case_category = min(
                (candidate["category"] for candidate in case_candidates),
                key=lambda value: SUBJECT_PRIORITY.get(value, 10),
            )
            case_identity = package_ids if len(bounded_packages) == 1 else [
                "partition-v1", *package_ids,
                *(f"{edge['leftCandidateId']}|{edge['rightCandidateId']}" for edge in package_edges),
            ]
            cases.append({
                "schemaVersion": 5,
                "caseId": stable_id("CASE", *case_identity),
                "category": case_category,
                "candidates": case_candidates,
                "aliasClaims": [
                    {
                        key: claim[key]
                        for key in (
                            "aliasClaimId", "targetCandidateId", "alias", "claimType",
                            "context", "evidenceRefs", "sourceBridgeIds", "evidence",
                        )
                    }
                    for claim in claim_list
                    if claim["targetCandidateId"] in package_ids
                ],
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
    alias_claims: tuple[dict[str, object], ...]


def prepare_coreference_artifacts(
    analyses: Iterable[dict[str, object]],
    raw_by_episode: dict[int, dict[str, object]],
    rules: dict[str, object],
    semantic_bridge_decisions: Iterable[dict[str, object]] | None = None,
) -> CoreferenceArtifacts:
    from asset_coreference_contracts import COREF_CATEGORIES, raw_blocks

    analysis_records = sorted(analyses, key=lambda value: int(value["episode"]))
    candidates, evidence = [], {}
    for analysis in analysis_records:
        episode = int(analysis["episode"])
        raw = raw_by_episode[episode]
        blocks = raw_blocks(raw, episode)
        episode_evidence = {block_id: block["text"] for block_id, block in blocks.items()}
        evidence.update(episode_evidence)
        for category in COREF_CATEGORIES:
            for candidate in analysis["candidates"][category]:
                candidates.append(enrich_candidate(candidate, episode_evidence, rules))
    edges = retrieve_pairs(candidates, rules)
    alias_claims: list[dict[str, object]] = []
    if semantic_bridge_decisions is not None:
        from asset_coreference_semantic_bridge import (
            build_semantic_bridge_packages,
            semantic_alias_claims,
            semantic_bridge_edges,
        )
        packages = build_semantic_bridge_packages(
            candidates, edges, rules, analysis_records, raw_by_episode,
        )
        alias_claims = semantic_alias_claims(packages, semantic_bridge_decisions)
        edges = [
            *edges,
            *semantic_bridge_edges(packages, semantic_bridge_decisions),
        ]
    cases = build_case_packages(candidates, edges, evidence, rules, alias_claims)
    return CoreferenceArtifacts(
        tuple(candidates), tuple(edges), tuple(cases), tuple(alias_claims),
    )
