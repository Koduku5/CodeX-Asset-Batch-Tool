"""One bounded, script-targeted residual resolver pass.

After the first resolver round the script builds a temporary entity index. It
uses only attested names and aliases to retrieve a small number of possible
targets for true isolated candidates and first-round identity uncertainties.
Those targets are invitations to one final Resolver round; they are never
treated as identity decisions and they never decide visual-form reuse.
"""

from __future__ import annotations

import re
from collections import defaultdict
from dataclasses import dataclass
from typing import Iterable

from asset_coreference_contracts import (
    SUBJECT_CATEGORIES,
    fail,
    normalized_text,
    raw_snapshot_sha256,
    stable_id,
)
from asset_coreference_decisions import resolved_groups
from delivery_validation_support import clean_text


RESIDUAL_ROUND = 1
_NUMERIC_MARKER = re.compile(r"[0-9]+|[零〇一二两三四五六七八九十百千万]+")


def _candidate_order(candidate: dict[str, object]) -> tuple[int, int, str]:
    return (
        int(candidate["episode"]),
        int(candidate["firstRequiredOrder"]),
        str(candidate["candidateId"]),
    )


def _bucket(category: str) -> str:
    return "subjects" if category in SUBJECT_CATEGORIES else category


def _candidate_names(
    candidate: dict[str, object], aliases_by_candidate: dict[str, list[str]],
) -> list[str]:
    values = [
        candidate.get("proposedName"),
        *candidate.get("aliases", []),
        *aliases_by_candidate.get(str(candidate["candidateId"]), []),
    ]
    names, seen = [], set()
    for value in values:
        display, key = clean_text(value), normalized_text(value)
        if key and key not in seen:
            seen.add(key)
            names.append(display)
    return names


def _canonical_candidate_id(
    member_ids: list[str],
    normalized_decisions: Iterable[dict[str, object]],
    by_id: dict[str, dict[str, object]],
) -> str:
    choices = [
        entity["canonicalCandidateId"]
        for decision in normalized_decisions
        for entity in decision["entities"]
        if entity["canonicalCandidateId"] in member_ids
    ]
    if not choices:
        return min(member_ids, key=lambda candidate_id: _candidate_order(by_id[candidate_id]))
    return max(choices, key=lambda candidate_id: (
        len(by_id[candidate_id].get("evidenceBlockIds", [])),
        -int(by_id[candidate_id]["episode"]),
        -int(by_id[candidate_id]["firstRequiredOrder"]),
        candidate_id,
    ))


def _provisional_entities(
    candidates: list[dict[str, object]],
    entity_groups: Iterable[Iterable[str]],
    uncertain: set[str],
    normalized_decisions: Iterable[dict[str, object]],
    alias_claims: Iterable[dict[str, object]],
) -> tuple[list[dict[str, object]], dict[str, list[str]]]:
    by_id = {str(candidate["candidateId"]): candidate for candidate in candidates}
    aliases_by_candidate: dict[str, list[str]] = defaultdict(list)
    for claim in alias_claims:
        candidate_id = clean_text(claim.get("targetCandidateId"))
        alias = clean_text(claim.get("alias"))
        if candidate_id in by_id and normalized_text(alias):
            aliases_by_candidate[candidate_id].append(alias)

    # Identity-uncertain candidates are indexed as independent singletons. A
    # first-round uncertain answer is not silently promoted to a stable entity.
    groups: list[list[str]] = []
    covered = set()
    for group in entity_groups:
        members = [
            candidate_id for candidate_id in set(group)
            if candidate_id in by_id and candidate_id not in uncertain
        ]
        if members:
            ordered = sorted(members, key=lambda item: _candidate_order(by_id[item]))
            if covered.intersection(ordered):
                fail("临时实体索引包含重复候选")
            groups.append(ordered)
            covered.update(ordered)
    for candidate_id in sorted(uncertain, key=lambda item: _candidate_order(by_id[item])):
        groups.append([candidate_id])
        covered.add(candidate_id)
    for candidate_id in sorted(set(by_id).difference(covered), key=lambda item: _candidate_order(by_id[item])):
        groups.append([candidate_id])

    result = []
    for member_ids in groups:
        members = [by_id[candidate_id] for candidate_id in member_ids]
        buckets = {_bucket(str(candidate["category"])) for candidate in members}
        if len(buckets) != 1:
            fail("临时实体索引跨越了不兼容资产类别")
        result.append({
            "provisionalEntityId": stable_id("TENTITY", *sorted(member_ids)),
            "bucket": next(iter(buckets)),
            "canonicalCandidateId": _canonical_candidate_id(
                member_ids, normalized_decisions, by_id,
            ),
            "candidateIds": member_ids,
            "episodes": sorted({int(candidate["episode"]) for candidate in members}),
        })
    return sorted(result, key=lambda entity: (
        str(entity["bucket"]), min(entity["episodes"]), str(entity["provisionalEntityId"]),
    )), aliases_by_candidate


def _bigrams(value: str) -> frozenset[str]:
    return frozenset(value[index:index + 2] for index in range(len(value) - 1))


def _numeric_markers(value: str) -> frozenset[str]:
    return frozenset(_NUMERIC_MARKER.findall(value))


def _name_pair_score(
    left_display: str,
    right_display: str,
    *,
    minimum_shared_bigrams: int,
    minimum_score: int,
) -> dict[str, object] | None:
    left, right = normalized_text(left_display), normalized_text(right_display)
    if not left or not right:
        return None
    if left == right:
        return {
            "retrievalScore": 100,
            "channels": ["normalized_name_exact"],
            "matchedNames": [left_display, right_display],
            "sharedBigrams": sorted(_bigrams(left))[:16],
        }

    left_bigrams, right_bigrams = _bigrams(left), _bigrams(right)
    shared = left_bigrams.intersection(right_bigrams)
    channels = []
    if min(len(left), len(right)) >= 2 and (left in right or right in left):
        shorter, longer = min(len(left), len(right)), max(len(left), len(right))
        score = round(76 + 24 * shorter / longer)
        channels.append("normalized_name_containment")
    else:
        shared_numeric = _numeric_markers(left).intersection(_numeric_markers(right))
        if len(shared) < minimum_shared_bigrams and not (shared_numeric and shared):
            return None
        bigram_dice = 2 * len(shared) / max(1, len(left_bigrams) + len(right_bigrams))
        left_chars, right_chars = set(left), set(right)
        char_dice = 2 * len(left_chars.intersection(right_chars)) / max(
            1, len(left_chars) + len(right_chars),
        )
        score = round(70 * bigram_dice + 30 * char_dice)
        channels.append("name_bigram_overlap")
        if shared_numeric:
            score = min(99, score + 8)
            channels.append("shared_numeric_marker")
    if score < minimum_score:
        return None
    return {
        "retrievalScore": score,
        "channels": channels,
        "matchedNames": [left_display, right_display],
        "sharedBigrams": sorted(shared)[:16],
    }


def _best_name_match(
    query_names: Iterable[str],
    target_names: Iterable[str],
    *,
    minimum_shared_bigrams: int,
    minimum_score: int,
) -> dict[str, object] | None:
    matches = [
        result
        for left in query_names
        for right in target_names
        if (result := _name_pair_score(
            left,
            right,
            minimum_shared_bigrams=minimum_shared_bigrams,
            minimum_score=minimum_score,
        )) is not None
    ]
    if not matches:
        return None
    return max(matches, key=lambda item: (
        int(item["retrievalScore"]),
        len(item["sharedBigrams"]),
        tuple(item["matchedNames"]),
    ))


def _retrieve_targets(
    candidates: list[dict[str, object]],
    cases: list[dict[str, object]],
    provisional_entities: list[dict[str, object]],
    residual_ids: list[str],
    aliases_by_candidate: dict[str, list[str]],
    settings: dict[str, object] | None,
) -> list[dict[str, object]]:
    if not settings:
        return []
    maximum_targets = int(settings["maxTargetsPerCandidate"])
    maximum_posting = int(settings["maxFeaturePostingSize"])
    minimum_score = int(settings["minRetrievalScore"])
    minimum_shared = int(settings["minSharedNameBigrams"])
    by_id = {str(candidate["candidateId"]): candidate for candidate in candidates}
    entity_by_candidate = {
        candidate_id: str(entity["provisionalEntityId"])
        for entity in provisional_entities for candidate_id in entity["candidateIds"]
    }
    entity_by_id = {
        str(entity["provisionalEntityId"]): entity for entity in provisional_entities
    }
    already_met: dict[str, set[str]] = defaultdict(set)
    for case in cases:
        member_ids = {
            str(candidate["candidateId"]) for candidate in case.get("candidates", [])
        }
        for candidate_id in member_ids:
            already_met[candidate_id].update(member_ids)

    exact_postings: dict[str, set[tuple[str, str]]] = defaultdict(set)
    bigram_postings: dict[str, set[tuple[str, str]]] = defaultdict(set)
    for entity in provisional_entities:
        entity_id = str(entity["provisionalEntityId"])
        for candidate_id in entity["candidateIds"]:
            for name in _candidate_names(by_id[candidate_id], aliases_by_candidate):
                key = normalized_text(name)
                if not key:
                    continue
                exact_postings[key].add((entity_id, candidate_id))
                for feature in _bigrams(key):
                    bigram_postings[feature].add((entity_id, candidate_id))

    targets = []
    for residual_id in residual_ids:
        candidate = by_id[residual_id]
        query_names = _candidate_names(candidate, aliases_by_candidate)
        feature_votes: dict[str, int] = defaultdict(int)
        for name in query_names:
            key = normalized_text(name)
            raw_exact_posting = exact_postings.get(key, set())
            if len(raw_exact_posting) > maximum_posting:
                raw_exact_posting = set()
            exact_posting = {
                entity_id
                for entity_id, owner_id in raw_exact_posting
                if owner_id not in already_met[residual_id]
            }
            for entity_id in exact_posting:
                feature_votes[entity_id] += 10_000
            for feature in _bigrams(key):
                raw_posting = bigram_postings.get(feature, set())
                if len(raw_posting) > maximum_posting:
                    continue
                posting = {
                    entity_id
                    for entity_id, owner_id in raw_posting
                    if owner_id not in already_met[residual_id]
                }
                for entity_id in posting:
                    feature_votes[entity_id] += 1
        # maxFeaturePostingSize also caps the number of entities that receive
        # full name-pair scoring. A long name with many rare bigrams therefore
        # cannot turn this safety pass back into an unbounded all-entity scan.
        possible = [
            entity_id for entity_id, _votes in sorted(
                feature_votes.items(), key=lambda item: (-item[1], item[0]),
            )[:maximum_posting]
        ]
        ranked = []
        for entity_id in possible:
            entity = entity_by_id[entity_id]
            if entity_id == entity_by_candidate.get(residual_id):
                continue
            if set(entity["candidateIds"]).issubset(already_met[residual_id]):
                continue
            if _bucket(str(candidate["category"])) != entity["bucket"]:
                continue
            if not any(int(episode) != int(candidate["episode"]) for episode in entity["episodes"]):
                continue
            unseen_target_names = [
                name
                for candidate_id in entity["candidateIds"]
                if candidate_id not in already_met[residual_id]
                for name in _candidate_names(by_id[candidate_id], aliases_by_candidate)
            ]
            match = _best_name_match(
                query_names,
                unseen_target_names,
                minimum_shared_bigrams=minimum_shared,
                minimum_score=minimum_score,
            )
            if match is not None:
                ranked.append((entity_id, match))
        ranked.sort(key=lambda item: (
            -int(item[1]["retrievalScore"]),
            -len(item[1]["sharedBigrams"]),
            item[0],
        ))
        for entity_id, match in ranked[:maximum_targets]:
            targets.append({
                "residualCandidateId": residual_id,
                "provisionalEntityId": entity_id,
                **match,
            })
    return targets


@dataclass(frozen=True)
class ResidualTargetArtifacts:
    provisional_entities: tuple[dict[str, object], ...]
    residual_candidate_ids: tuple[str, ...]
    targets: tuple[dict[str, object], ...]
    first_round_fingerprint: str
    normalized_decisions: tuple[dict[str, object], ...]


def build_residual_target_artifacts(
    candidates: Iterable[dict[str, object]],
    cases: Iterable[dict[str, object]],
    decisions: Iterable[dict[str, object]],
    alias_claims: Iterable[dict[str, object]],
    rules: dict[str, object],
    analyses: Iterable[dict[str, object]],
    raw_by_episode: dict[int, dict[str, object]],
) -> ResidualTargetArtifacts:
    """Build a temporary entity index and a bounded deterministic target list."""
    records = sorted(candidates, key=_candidate_order)
    case_list = sorted(cases, key=lambda case: str(case["caseId"]))
    decision_list = sorted(decisions, key=lambda decision: str(decision["caseId"]))
    analysis_list = sorted(analyses, key=lambda analysis: int(analysis["episode"]))
    claim_list = sorted(alias_claims, key=raw_snapshot_sha256)
    entity_groups, _visual_groups, uncertain, normalized_decisions = resolved_groups(
        records, case_list, decision_list,
    )
    provisional, aliases_by_candidate = _provisional_entities(
        records, entity_groups, uncertain, normalized_decisions, claim_list,
    )
    first_round_fingerprint = raw_snapshot_sha256({
        "round": RESIDUAL_ROUND,
        "rules": rules,
        "candidates": records,
        "cases": case_list,
        "decisions": normalized_decisions,
        "aliasClaims": claim_list,
        "analyses": analysis_list,
        "rawSnapshots": {
            str(episode): raw_snapshot_sha256(raw)
            for episode, raw in sorted(raw_by_episode.items())
        },
    })
    case_candidate_ids = {
        str(candidate["candidateId"])
        for case in case_list for candidate in case.get("candidates", [])
    }
    by_id = {str(candidate["candidateId"]): candidate for candidate in records}
    residual_ids = sorted(
        uncertain.union(set(by_id).difference(case_candidate_ids)),
        key=lambda candidate_id: _candidate_order(by_id[candidate_id]),
    )
    targets = _retrieve_targets(
        records,
        case_list,
        provisional,
        residual_ids,
        aliases_by_candidate,
        rules.get("residualTargeting"),
    )
    return ResidualTargetArtifacts(
        provisional_entities=tuple(provisional),
        residual_candidate_ids=tuple(residual_ids),
        targets=tuple(targets),
        first_round_fingerprint=first_round_fingerprint,
        normalized_decisions=tuple(normalized_decisions),
    )


__all__ = [
    "RESIDUAL_ROUND", "ResidualTargetArtifacts", "build_residual_target_artifacts",
]
