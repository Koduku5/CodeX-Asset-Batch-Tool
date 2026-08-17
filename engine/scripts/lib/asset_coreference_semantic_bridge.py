"""Bounded semantic recall and evidenced alias discovery.

The Scout can invite disconnected exact-name components into one resolver
case and can record a candidate-scoped alias claim.  Neither operation merges
identities or visual forms.  Identity remains owned by the resolver, while the
final script maps accepted candidate-scoped claims onto the resolved entity.
"""

from __future__ import annotations

from collections import defaultdict
from typing import Iterable

from asset_coreference_contracts import (
    SUBJECT_CATEGORIES,
    fail,
    normalized_text,
    raw_blocks,
    raw_snapshot_sha256,
    stable_id,
)
from asset_coreference_retrieval import UnionFind
from delivery_validation_support import clean_text


BRIDGE_BUCKETS = {
    "subjects": frozenset(SUBJECT_CATEGORIES),
    "props": frozenset({"props"}),
}
BRIDGE_SCHEMA_VERSION = 2
ALIAS_CLAIM_TYPES = frozenset({"attested", "derived"})
MAX_ALIAS_CLAIMS_PER_CANDIDATE = 16
MAX_ALIAS_EVIDENCE_REFS = 12


def _candidate_order(candidate: dict[str, object]) -> tuple[int, int, str]:
    return (
        int(candidate["episode"]),
        int(candidate["firstRequiredOrder"]),
        str(candidate["candidateId"]),
    )


def _component_candidate(
    candidate: dict[str, object], evidence: dict[str, str],
) -> dict[str, object]:
    claim_evidence_ids = list(dict.fromkeys(
        block_id
        for claim in candidate.get("nameClaims", [])
        for block_id in claim.get("evidenceBlockIds", [])
    ))
    return {
        key: candidate[key]
        for key in (
            "candidateId", "category", "episode", "proposedName", "aliases",
            "nameClaims",
        )
    } | {
        "identityEvidence": [
            {
                "refId": block_id,
                "kind": "block",
                "episode": int(candidate["episode"]),
                "text": evidence[block_id],
            }
            for block_id in claim_evidence_ids if block_id in evidence
        ],
    }


def exact_retrieval_components(
    candidates: Iterable[dict[str, object]],
    exact_edges: Iterable[dict[str, object]],
    evidence: dict[str, str] | None = None,
) -> list[dict[str, object]]:
    """Return every exact-retrieval component, including implicit singletons."""
    records = list(candidates)
    by_id = {candidate["candidateId"]: candidate for candidate in records}
    union = UnionFind(by_id)
    for edge in exact_edges:
        left, right = edge["leftCandidateId"], edge["rightCandidateId"]
        if left not in by_id or right not in by_id:
            fail("精确召回边引用未知候选")
        union.union(left, right)
    groups: dict[str, list[dict[str, object]]] = defaultdict(list)
    for candidate in records:
        groups[union.find(candidate["candidateId"])].append(candidate)

    components = []
    for members in groups.values():
        ordered = sorted(members, key=_candidate_order)
        categories = {candidate["category"] for candidate in ordered}
        matching_buckets = [
            bucket for bucket, allowed in BRIDGE_BUCKETS.items()
            if categories.issubset(allowed)
        ]
        if len(matching_buckets) != 1:
            # Scenes deliberately stay on exact recall only. Any future bucket
            # must be added explicitly instead of silently widening recall.
            continue
        candidate_ids = [candidate["candidateId"] for candidate in ordered]
        components.append({
            "componentId": stable_id("COMP", *candidate_ids),
            "bucket": matching_buckets[0],
            "episodes": sorted({int(candidate["episode"]) for candidate in ordered}),
            "candidates": [
                _component_candidate(candidate, evidence or {}) for candidate in ordered
            ],
        })
    return sorted(components, key=lambda component: (
        component["bucket"],
        min(component["episodes"]),
        component["componentId"],
    ))


def _overlapping_chunks(
    components: list[dict[str, object]], maximum: int,
) -> list[list[dict[str, object]]]:
    if len(components) <= maximum:
        return [components]
    # A small overlap protects identities revealed around a package boundary
    # without turning the Scout phase into an all-pairs or quadratic process.
    overlap = min(max(1, maximum // 5), 24)
    step = maximum - overlap
    chunks = []
    start = 0
    while start < len(components):
        chunk = components[start:start + maximum]
        if len(chunk) >= 2:
            chunks.append(chunk)
        if start + maximum >= len(components):
            break
        start += step
    return chunks


def build_semantic_bridge_packages(
    candidates: Iterable[dict[str, object]],
    exact_edges: Iterable[dict[str, object]],
    rules: dict[str, object],
    analyses: Iterable[dict[str, object]] = (),
    raw_by_episode: dict[int, dict[str, object]] | None = None,
) -> list[dict[str, object]]:
    settings = rules["semanticBridge"]
    maximum = int(settings["maxComponentsPerPackage"])
    maximum_group = int(settings["maxGroupComponents"])
    evidence: dict[str, str] = {}
    for episode, raw in sorted((raw_by_episode or {}).items()):
        evidence.update({
            block_id: clean_text(block["text"])
            for block_id, block in raw_blocks(raw, int(episode)).items()
        })
    identity_facts = []
    for analysis in sorted(analyses, key=lambda value: int(value["episode"])):
        episode = int(analysis["episode"])
        for index, fact in enumerate(analysis.get("scriptAnalysis", []), start=1):
            item, content = clean_text(fact.get("item")), clean_text(fact.get("content"))
            identity_facts.append({
                "factId": stable_id("FACT", episode, index, item, content),
                "episode": episode,
                "item": item,
                "content": content,
            })
    by_bucket: dict[str, list[dict[str, object]]] = defaultdict(list)
    for component in exact_retrieval_components(candidates, exact_edges, evidence):
        by_bucket[component["bucket"]].append(component)

    packages = []
    for bucket in BRIDGE_BUCKETS:
        ordered = sorted(by_bucket.get(bucket, []), key=lambda component: (
            min(component["episodes"]), component["componentId"],
        ))
        for chunk_index, chunk in enumerate(_overlapping_chunks(ordered, maximum), start=1):
            if len(chunk) < 2 or len({
                episode for component in chunk for episode in component["episodes"]
            }) < 2:
                continue
            component_ids = [component["componentId"] for component in chunk]
            episodes = {
                episode for component in chunk for episode in component["episodes"]
            }
            packages.append({
                "schemaVersion": BRIDGE_SCHEMA_VERSION,
                "bridgeId": stable_id("BRIDGE", bucket, chunk_index, *component_ids),
                "bucket": bucket,
                "maxGroupComponents": maximum_group,
                "components": chunk,
                "identityFacts": [
                    fact for fact in identity_facts if fact["episode"] in episodes
                ],
            })
    return packages


def semantic_bridge_descriptor(package: dict[str, object]) -> dict[str, object]:
    bridge_id = package["bridgeId"]
    return {
        "bridgeId": bridge_id,
        "filename": f"{bridge_id}.json",
        "bucket": package["bucket"],
        "componentCount": len(package["components"]),
        "bridgeSha256": raw_snapshot_sha256(package),
    }


def semantic_bridge_manifest(
    packages: Iterable[dict[str, object]], candidate_count: int, exact_edge_count: int,
) -> dict[str, object]:
    return {
        "schemaVersion": BRIDGE_SCHEMA_VERSION,
        "candidateCount": candidate_count,
        "exactEdgeCount": exact_edge_count,
        "packages": [semantic_bridge_descriptor(package) for package in packages],
    }


def _strict_component_ids(value: object, label: str) -> list[str]:
    if not isinstance(value, list) or not value \
            or any(not clean_text(item) for item in value):
        fail(f"{label} 必须是非空字符串数组")
    cleaned = [clean_text(item) for item in value]
    if len(cleaned) != len(set(cleaned)):
        fail(f"{label} 不得重复")
    return cleaned


def _package_evidence(package: dict[str, object]) -> dict[str, dict[str, object]]:
    evidence: dict[str, dict[str, object]] = {}
    for fact in package.get("identityFacts", []):
        if not isinstance(fact, dict):
            fail("语义补漏案件.identityFacts 含无效记录")
        ref_id = clean_text(fact.get("factId"))
        item, content = clean_text(fact.get("item")), clean_text(fact.get("content"))
        text = "：".join((item, content))
        if not ref_id or not item or not content or ref_id in evidence:
            fail("语义补漏案件.identityFacts 含无效或重复 factId")
        evidence[ref_id] = {
            "refId": ref_id,
            "kind": "fact",
            "episode": fact.get("episode"),
            "text": text,
        }
    for component in package.get("components", []):
        for candidate in component.get("candidates", []):
            for item in candidate.get("identityEvidence", []):
                if not isinstance(item, dict):
                    fail("语义补漏案件.identityEvidence 含无效记录")
                ref_id, text = clean_text(item.get("refId")), clean_text(item.get("text"))
                normalized = {
                    "refId": ref_id,
                    "kind": "block",
                    "episode": item.get("episode"),
                    "text": text,
                }
                if not ref_id or not text or (
                    ref_id in evidence and evidence[ref_id] != normalized
                ):
                    fail("语义补漏案件.identityEvidence 含无效或冲突 refId")
                evidence[ref_id] = normalized
    return evidence


def _package_candidates(package: dict[str, object]) -> dict[str, dict[str, object]]:
    candidates: dict[str, dict[str, object]] = {}
    for component in package.get("components", []):
        for candidate in component.get("candidates", []):
            candidate_id = clean_text(candidate.get("candidateId"))
            if not candidate_id or candidate_id in candidates:
                fail("语义补漏案件包含无效或重复 candidateId")
            candidates[candidate_id] = candidate
    return candidates


def _validate_alias_claims(
    value: object, package: dict[str, object],
) -> list[dict[str, object]]:
    if not isinstance(value, list):
        fail("语义补漏回执.aliasClaims 必须是数组")
    candidates = _package_candidates(package)
    evidence = _package_evidence(package)
    result, seen, counts = [], set(), defaultdict(int)
    for index, claim in enumerate(value, start=1):
        label = f"aliasClaims[{index}]"
        expected = {
            "targetCandidateId", "alias", "claimType", "context", "evidenceRefs",
        }
        if not isinstance(claim, dict) or set(claim) != expected:
            fail(f"语义补漏回执.{label} 字段无效")
        candidate_id = clean_text(claim.get("targetCandidateId"))
        alias = clean_text(claim.get("alias"))
        claim_type = clean_text(claim.get("claimType"))
        context = clean_text(claim.get("context"))
        alias_key = normalized_text(alias)
        if candidate_id not in candidates or not alias_key:
            fail(f"语义补漏回执.{label} 候选或别名无效")
        if claim_type not in ALIAS_CLAIM_TYPES or not context or len(context) > 500:
            fail(f"语义补漏回执.{label} claimType 或 context 无效")
        counts[candidate_id] += 1
        if counts[candidate_id] > MAX_ALIAS_CLAIMS_PER_CANDIDATE:
            fail(f"语义补漏回执.{label} 超过单候选别名声明上限")
        existing = {
            normalized_text(item.get("text"))
            for item in candidates[candidate_id].get("nameClaims", [])
        }
        if alias_key in existing:
            fail(f"语义补漏回执.{label} 不得重复候选已有称呼")
        refs = _strict_component_ids(claim.get("evidenceRefs"), f"{label}.evidenceRefs")
        if len(refs) > MAX_ALIAS_EVIDENCE_REFS or any(ref not in evidence for ref in refs):
            fail(f"语义补漏回执.{label}.evidenceRefs 无效")
        if claim_type == "attested" and not any(
            alias_key in normalized_text(evidence[ref]["text"]) for ref in refs
        ):
            fail(f"语义补漏回执.{label} 的 attested 别名未在所引证据中出现")
        key = (candidate_id, alias_key, claim_type, normalized_text(context))
        if key in seen:
            fail("语义补漏回执.aliasClaims 不得重复")
        seen.add(key)
        result.append({
            "targetCandidateId": candidate_id,
            "alias": alias,
            "claimType": claim_type,
            "context": context,
            "evidenceRefs": refs,
        })
    return result


def validate_semantic_bridge_decision(
    decision: object, package: dict[str, object],
) -> dict[str, object]:
    expected = {"bridgeId", "bridgeGroups", "aliasClaims"}
    if not isinstance(decision, dict) or set(decision) != expected \
            or decision.get("bridgeId") != package.get("bridgeId"):
        fail("语义补漏回执字段或 bridgeId 无效")
    groups = decision.get("bridgeGroups")
    if not isinstance(groups, list):
        fail("语义补漏回执.bridgeGroups 必须是数组")
    components = {
        component["componentId"]: component for component in package["components"]
    }
    maximum = int(package["maxGroupComponents"])
    used: set[str] = set()
    normalized_groups = []
    for index, group in enumerate(groups, start=1):
        label = f"bridgeGroups[{index}]"
        if not isinstance(group, dict) or set(group) != {"componentIds"}:
            fail(f"语义补漏回执.{label} 字段无效")
        component_ids = _strict_component_ids(group.get("componentIds"), f"{label}.componentIds")
        if len(component_ids) < 2 or len(component_ids) > maximum \
                or any(component_id not in components for component_id in component_ids):
            fail(f"语义补漏回执.{label}.componentIds 无效")
        if used.intersection(component_ids):
            fail("同一语义补漏组件不得在一个案件中重复分组")
        episodes = {
            episode for component_id in component_ids
            for episode in components[component_id]["episodes"]
        }
        if len(episodes) < 2:
            fail(f"语义补漏回执.{label} 必须连接不同集数")
        used.update(component_ids)
        normalized_groups.append({"componentIds": component_ids})
    return {
        "bridgeId": package["bridgeId"],
        "bridgeGroups": normalized_groups,
        "aliasClaims": _validate_alias_claims(decision.get("aliasClaims"), package),
    }


def _validated_decisions(
    packages: Iterable[dict[str, object]], decisions: Iterable[dict[str, object]],
) -> tuple[dict[str, dict[str, object]], dict[str, dict[str, object]]]:
    package_by_id = {package["bridgeId"]: package for package in packages}
    normalized = {}
    for decision in decisions:
        bridge_id = clean_text(decision.get("bridgeId")) if isinstance(decision, dict) else ""
        if bridge_id not in package_by_id or bridge_id in normalized:
            fail("语义补漏回执引用未知或重复案件")
        normalized[bridge_id] = validate_semantic_bridge_decision(
            decision, package_by_id[bridge_id],
        )
    if set(normalized) != set(package_by_id):
        fail("语义补漏案件与回执数量不一致")
    return package_by_id, normalized


def semantic_bridge_edges(
    packages: Iterable[dict[str, object]], decisions: Iterable[dict[str, object]],
) -> list[dict[str, object]]:
    package_by_id, normalized = _validated_decisions(packages, decisions)

    pair_matches: dict[tuple[str, str], set[tuple[str, str]]] = defaultdict(set)
    for bridge_id in sorted(normalized):
        package = package_by_id[bridge_id]
        components = {
            component["componentId"]: component for component in package["components"]
        }
        for group in normalized[bridge_id]["bridgeGroups"]:
            ordered = sorted(
                (components[component_id] for component_id in group["componentIds"]),
                key=lambda component: (
                    min(component["episodes"]), component["componentId"],
                ),
            )
            for left_component, right_component in zip(ordered, ordered[1:]):
                left_id = left_component["candidates"][0]["candidateId"]
                right_id = right_component["candidates"][0]["candidateId"]
                pair = tuple(sorted((left_id, right_id)))
                component_pair = tuple(sorted((
                    left_component["componentId"], right_component["componentId"],
                )))
                pair_matches[pair].add(component_pair)
    return [{
        "leftCandidateId": left_id,
        "rightCandidateId": right_id,
        "score": 100,
        "channels": [{
            "channel": "semantic_bridge",
            "score": 100,
            "matches": [list(match) for match in sorted(pair_matches[(left_id, right_id)])],
        }],
    } for left_id, right_id in sorted(pair_matches)]


def semantic_alias_claims(
    packages: Iterable[dict[str, object]], decisions: Iterable[dict[str, object]],
) -> list[dict[str, object]]:
    """Return deduplicated candidate-scoped alias claims with resolved evidence."""
    package_by_id, normalized = _validated_decisions(packages, decisions)
    aggregated: dict[tuple[str, str, str, str], dict[str, object]] = {}
    for bridge_id in sorted(normalized):
        evidence = _package_evidence(package_by_id[bridge_id])
        for claim in normalized[bridge_id]["aliasClaims"]:
            key = (
                claim["targetCandidateId"], normalized_text(claim["alias"]),
                claim["claimType"], normalized_text(claim["context"]),
            )
            record = aggregated.setdefault(key, {
                "aliasClaimId": stable_id("ALIAS", *key),
                **{field: claim[field] for field in (
                    "targetCandidateId", "alias", "claimType", "context",
                )},
                "evidenceRefs": [],
                "sourceBridgeIds": [],
                "evidence": [],
            })
            if bridge_id not in record["sourceBridgeIds"]:
                record["sourceBridgeIds"].append(bridge_id)
            existing_refs = set(record["evidenceRefs"])
            for ref_id in claim["evidenceRefs"]:
                if ref_id not in existing_refs:
                    existing_refs.add(ref_id)
                    record["evidenceRefs"].append(ref_id)
                    record["evidence"].append(dict(evidence[ref_id]))
    return [aggregated[key] for key in sorted(aggregated)]
