"""Rebuild and replace only first-round cases affected by residual targets."""

from __future__ import annotations

from collections import defaultdict, deque
from dataclasses import dataclass
from typing import Iterable

from asset_coreference_contracts import fail, raw_snapshot_sha256, stable_id
from asset_coreference_residual_targeting import RESIDUAL_ROUND, ResidualTargetArtifacts
from asset_coreference_retrieval import build_case_packages


RESIDUAL_CASE_SCHEMA_VERSION = 6


def affected_case_closure(
    first_cases: Iterable[dict[str, object]], seed_candidate_ids: Iterable[str],
) -> tuple[set[str], set[str]]:
    cases = list(first_cases)
    by_candidate: dict[str, list[dict[str, object]]] = defaultdict(list)
    for case in cases:
        for candidate in case.get("candidates", []):
            by_candidate[str(candidate["candidateId"])].append(case)
    affected_cases: set[str] = set()
    affected_candidates = set(seed_candidate_ids)
    queue = deque(sorted(affected_candidates))
    while queue:
        candidate_id = queue.popleft()
        for case in by_candidate.get(candidate_id, []):
            case_id = str(case["caseId"])
            if case_id in affected_cases:
                continue
            affected_cases.add(case_id)
            for candidate in case.get("candidates", []):
                member_id = str(candidate["candidateId"])
                if member_id not in affected_candidates:
                    affected_candidates.add(member_id)
                    queue.append(member_id)
    return affected_cases, affected_candidates


@dataclass(frozen=True)
class ResidualCaseArtifacts:
    cases: tuple[dict[str, object], ...]
    affected_first_case_ids: tuple[str, ...]
    affected_candidate_ids: tuple[str, ...]
    residual_candidate_count: int
    target_count: int
    first_round_fingerprint: str


def build_residual_case_artifacts(
    candidates: Iterable[dict[str, object]],
    first_cases: Iterable[dict[str, object]],
    first_edges: Iterable[dict[str, object]],
    first_decisions: Iterable[dict[str, object]],
    first_alias_claims: Iterable[dict[str, object]],
    target_artifacts: ResidualTargetArtifacts,
    evidence: dict[str, str],
    rules: dict[str, object],
) -> ResidualCaseArtifacts:
    """Build the sole optional Resolver round from deterministic targets."""
    records, case_list = list(candidates), list(first_cases)
    decision_list = list(first_decisions)
    if {
        decision.get("caseId"): decision for decision in decision_list
    } != {
        decision.get("caseId"): decision
        for decision in target_artifacts.normalized_decisions
    }:
        fail("残余案件所用第一轮回执与临时实体索引不一致")
    targets = list(target_artifacts.targets)
    if not targets:
        return ResidualCaseArtifacts(
            cases=(), affected_first_case_ids=(), affected_candidate_ids=(),
            residual_candidate_count=len(target_artifacts.residual_candidate_ids),
            target_count=0,
            first_round_fingerprint=target_artifacts.first_round_fingerprint,
        )
    provisional = {
        str(entity["provisionalEntityId"]): entity
        for entity in target_artifacts.provisional_entities
    }
    residual_ids = set(target_artifacts.residual_candidate_ids)
    seen_targets, seed_ids = set(), set()
    for target in targets:
        source_id = str(target.get("residualCandidateId"))
        entity_id = str(target.get("provisionalEntityId"))
        pair = (source_id, entity_id)
        entity = provisional.get(entity_id)
        if source_id not in residual_ids or entity is None or pair in seen_targets:
            fail("残余目标引用未知、重复或不合格的临时候选")
        seen_targets.add(pair)
        seed_ids.add(source_id)
        seed_ids.update(entity["candidateIds"])
    affected_cases, affected_candidates = affected_case_closure(case_list, seed_ids)
    known_ids = {str(candidate["candidateId"]) for candidate in records}
    if not affected_candidates.issubset(known_ids):
        fail("残余案件闭包包含未知候选")
    for case in case_list:
        member_ids = {
            str(candidate["candidateId"]) for candidate in case.get("candidates", [])
        }
        if case["caseId"] not in affected_cases and member_ids.intersection(affected_candidates):
            fail("残余案件没有完整覆盖第一轮重叠案件闭包")

    edge_by_pair: dict[tuple[str, str], dict[str, object]] = {}
    for edge in first_edges:
        left, right = str(edge["leftCandidateId"]), str(edge["rightCandidateId"])
        if left in affected_candidates and right in affected_candidates:
            edge_by_pair[tuple(sorted((left, right)))] = {
                **edge,
                "channels": [dict(channel) for channel in edge.get("channels", [])],
            }
    for target in targets:
        entity = provisional[str(target["provisionalEntityId"])]
        left, right = sorted((
            str(target["residualCandidateId"]), str(entity["canonicalCandidateId"]),
        ))
        if left == right:
            fail("残余目标不能连接候选自身")
        pair = (left, right)
        channel = {
            "channel": "residual_target",
            "score": int(target["retrievalScore"]),
            "matches": [[
                *target["matchedNames"],
                *target["channels"],
                *target["sharedBigrams"],
            ]],
        }
        if pair in edge_by_pair:
            edge_by_pair[pair]["channels"].append(channel)
            edge_by_pair[pair]["score"] = max(
                int(target["retrievalScore"]), int(edge_by_pair[pair].get("score", 0)),
            )
        else:
            edge_by_pair[pair] = {
                "leftCandidateId": left,
                "rightCandidateId": right,
                "score": int(target["retrievalScore"]),
                "channels": [channel],
            }
    base_cases = build_case_packages(
        records, edge_by_pair.values(), evidence, rules, first_alias_claims,
    )
    rebuilt = []
    for case in base_cases:
        candidate_ids = [str(candidate["candidateId"]) for candidate in case["candidates"]]
        edge_signature = [
            f"{edge['leftCandidateId']}|{edge['rightCandidateId']}"
            for edge in case["retrievalEdges"]
        ]
        case_id = stable_id(
            "RCASE", target_artifacts.first_round_fingerprint,
            *candidate_ids, *edge_signature,
        )
        rebuilt.append({
            **case,
            "schemaVersion": RESIDUAL_CASE_SCHEMA_VERSION,
            "round": RESIDUAL_ROUND,
            "firstRoundFingerprint": target_artifacts.first_round_fingerprint,
            "caseId": case_id,
        })
    covered = {
        str(candidate["candidateId"])
        for case in rebuilt for candidate in case.get("candidates", [])
    }
    if covered != affected_candidates:
        fail("第二轮案件没有精确覆盖全部受影响候选")
    return ResidualCaseArtifacts(
        cases=tuple(rebuilt),
        affected_first_case_ids=tuple(sorted(affected_cases)),
        affected_candidate_ids=tuple(sorted(affected_candidates)),
        residual_candidate_count=len(target_artifacts.residual_candidate_ids),
        target_count=len(targets),
        first_round_fingerprint=target_artifacts.first_round_fingerprint,
    )


def residual_case_descriptor(case: dict[str, object]) -> dict[str, object]:
    case_id = str(case["caseId"])
    return {
        "caseId": case_id,
        "filename": f"{case_id}.json",
        "round": RESIDUAL_ROUND,
        "candidateCount": len(case["candidates"]),
        "category": case["category"],
        "caseSha256": raw_snapshot_sha256(case),
    }


def residual_case_manifest(artifacts: ResidualCaseArtifacts) -> dict[str, object]:
    return {
        "schemaVersion": 1,
        "round": RESIDUAL_ROUND,
        "firstRoundFingerprint": artifacts.first_round_fingerprint,
        "residualCandidateCount": artifacts.residual_candidate_count,
        "targetCount": artifacts.target_count,
        "affectedFirstCaseIds": list(artifacts.affected_first_case_ids),
        "affectedCandidateIds": list(artifacts.affected_candidate_ids),
        "cases": [residual_case_descriptor(case) for case in artifacts.cases],
    }


def combine_replaced_cases_and_decisions(
    first_cases: Iterable[dict[str, object]],
    first_decisions: Iterable[dict[str, object]],
    residual_cases: Iterable[dict[str, object]],
    residual_decisions: Iterable[dict[str, object]],
    affected_first_case_ids: Iterable[str],
) -> tuple[list[dict[str, object]], list[dict[str, object]]]:
    first_case_list, first_decision_list = list(first_cases), list(first_decisions)
    residual_case_list, residual_decision_list = list(residual_cases), list(residual_decisions)
    affected = set(affected_first_case_ids)
    first_ids = {str(case["caseId"]) for case in first_case_list}
    if not affected.issubset(first_ids):
        fail("第二轮清单引用未知第一轮案件")
    first_decision_by_id = {
        str(decision["caseId"]): decision for decision in first_decision_list
    }
    residual_decision_by_id = {
        str(decision["caseId"]): decision for decision in residual_decision_list
    }
    if set(first_decision_by_id) != first_ids:
        fail("第一轮案件与回执数量不一致")
    if set(residual_decision_by_id) != {
        str(case["caseId"]) for case in residual_case_list
    }:
        fail("第二轮案件与回执数量不一致")
    affected_candidates = {
        str(candidate["candidateId"])
        for case in first_case_list if case["caseId"] in affected
        for candidate in case.get("candidates", [])
    }
    residual_candidates = {
        str(candidate["candidateId"])
        for case in residual_case_list for candidate in case.get("candidates", [])
    }
    if affected and not affected_candidates.issubset(residual_candidates):
        fail("第二轮案件缺少受影响的第一轮候选")
    for case in first_case_list:
        member_ids = {
            str(candidate["candidateId"]) for candidate in case.get("candidates", [])
        }
        if case["caseId"] not in affected and member_ids.intersection(residual_candidates):
            fail("未受影响第一轮案件与第二轮案件发生重叠")
    kept_cases = [case for case in first_case_list if case["caseId"] not in affected]
    kept_decisions = [first_decision_by_id[str(case["caseId"])] for case in kept_cases]
    return (
        [*kept_cases, *residual_case_list],
        [*kept_decisions, *(
            residual_decision_by_id[str(case["caseId"])] for case in residual_case_list
        )],
    )


__all__ = [
    "RESIDUAL_CASE_SCHEMA_VERSION", "ResidualCaseArtifacts",
    "affected_case_closure", "build_residual_case_artifacts",
    "combine_replaced_cases_and_decisions", "residual_case_descriptor",
    "residual_case_manifest",
]
