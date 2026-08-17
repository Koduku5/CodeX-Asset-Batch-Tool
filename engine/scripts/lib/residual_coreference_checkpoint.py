"""Fingerprint-bound checkpoints for the sole optional residual Resolver round."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from asset_coreference_contracts import (
    fail,
    load_coreference_rules,
    raw_blocks,
    validate_candidate_checkpoint,
    validate_episode_snapshot,
)
from asset_coreference_decisions import validate_case_decision
from asset_coreference_residual_cases import (
    ResidualCaseArtifacts,
    build_residual_case_artifacts,
    residual_case_manifest,
)
from asset_coreference_residual_targeting import (
    ResidualTargetArtifacts,
    build_residual_target_artifacts,
)
from asset_coreference_retrieval import CoreferenceArtifacts, prepare_coreference_artifacts
from asset_coreference_storage import CoreferenceCachePaths
from pipeline_protocol import read_json
from project_storage_layout import screenplay_storage_paths
from screenplay_sources import canonical_json_sha256
from semantic_bridge_checkpoint import load_semantic_bridge_decisions
from source_manifest_protocol import build_source_manifest, validate_root_and_sources


@dataclass(frozen=True)
class FirstRoundCheckpoint:
    progress: dict[str, object]
    discovered_episodes: tuple[int, ...]
    rules: dict[str, object]
    analyses: tuple[dict[str, object], ...]
    raw_by_episode: dict[int, dict[str, object]]
    artifacts: CoreferenceArtifacts
    target_artifacts: ResidualTargetArtifacts
    source_manifest: object


@dataclass(frozen=True)
class ResidualResolutionCheckpoint:
    artifacts: ResidualCaseArtifacts
    decisions: tuple[dict[str, object], ...]


def _first_case_manifest(artifacts: CoreferenceArtifacts) -> dict[str, object]:
    return {
        "schemaVersion": 1,
        "candidateCount": len(artifacts.candidates),
        "edgeCount": len(artifacts.retrieval_edges),
        "cases": [{
            "caseId": case["caseId"],
            "filename": f"{case['caseId']}.json",
            "candidateCount": len(case["candidates"]),
            "category": case["category"],
            "caseSha256": canonical_json_sha256(case),
        } for case in artifacts.cases],
    }


def load_first_round_checkpoint(
    root: Path, cache: Path, paths: CoreferenceCachePaths,
) -> FirstRoundCheckpoint:
    storage = screenplay_storage_paths(cache)
    progress = read_json(storage.reading_progress)
    if not isinstance(progress, dict):
        fail("阅读进度结构无效")
    discovered = progress.get("discoveredEpisodes")
    if progress.get("analysisProtocolVersion") != 2 or not isinstance(discovered, list) \
            or not discovered or any(type(item) is not int for item in discovered):
        fail("阅读进度尚未初始化并发候选协议")
    _, source_files = validate_root_and_sources(str(root))
    source_manifest = build_source_manifest(source_files)
    if progress.get("sourceManifest") != source_manifest:
        fail("剧本指纹与阅读进度不一致，请先重新切分或清空 Cache")
    rules = load_coreference_rules(root / "assets" / "剧本分析" / "候选召回规则.json")
    analyses, raw_by_episode = [], {}
    for episode in discovered:
        raw = read_json(storage.episode_originals / f"第{episode:03d}集.json")
        validate_episode_snapshot(progress, raw, episode)
        supplied = read_json(paths.candidates / f"第{episode:03d}集.json")
        analyses.append(validate_candidate_checkpoint(supplied, raw, episode, rules))
        raw_by_episode[episode] = raw
    exact = prepare_coreference_artifacts(analyses, raw_by_episode, rules)
    bridge_decisions = load_semantic_bridge_decisions(
        cache, exact.candidates, exact.retrieval_edges, rules, analyses, raw_by_episode,
    )
    artifacts = exact if bridge_decisions is None else prepare_coreference_artifacts(
        analyses, raw_by_episode, rules, bridge_decisions,
    )
    expected_manifest = _first_case_manifest(artifacts)
    manifest = read_json(paths.resolver_manifest)
    if manifest != expected_manifest:
        fail("身份与视觉形态案件清单与当前候选快照不一致，请重新准备案件")
    decisions = []
    for case, descriptor in zip(artifacts.cases, expected_manifest["cases"]):
        stored_case = read_json(paths.resolver_inputs / descriptor["filename"])
        if stored_case != case:
            fail(f"身份与视觉形态案件 {case['caseId']} 与当前候选快照不一致")
        receipt = read_json(paths.resolver_receipts / descriptor["filename"])
        if not isinstance(receipt, dict) \
                or receipt.get("caseSha256") != descriptor["caseSha256"]:
            fail(f"身份与视觉形态案件 {case['caseId']} 的回执不属于当前案件快照")
        decisions.append(validate_case_decision(
            {key: value for key, value in receipt.items() if key != "caseSha256"}, case,
        ))
    target_artifacts = build_residual_target_artifacts(
        artifacts.candidates, artifacts.cases, decisions, artifacts.alias_claims,
        rules, analyses, raw_by_episode,
    )
    return FirstRoundCheckpoint(
        progress=progress,
        discovered_episodes=tuple(discovered),
        rules=rules,
        analyses=tuple(analyses),
        raw_by_episode=raw_by_episode,
        artifacts=artifacts,
        target_artifacts=target_artifacts,
        source_manifest=source_manifest,
    )


def build_current_residual_resolution(
    first: FirstRoundCheckpoint,
) -> tuple[ResidualCaseArtifacts, dict[str, object]]:
    evidence = {
        block_id: block["text"]
        for episode, raw in first.raw_by_episode.items()
        for block_id, block in raw_blocks(raw, int(episode)).items()
    }
    artifacts = build_residual_case_artifacts(
        first.artifacts.candidates,
        first.artifacts.cases,
        first.artifacts.retrieval_edges,
        first.target_artifacts.normalized_decisions,
        first.artifacts.alias_claims,
        first.target_artifacts,
        evidence,
        first.rules,
    )
    manifest = residual_case_manifest(artifacts)
    return artifacts, manifest


def load_residual_resolution_checkpoint(
    paths: CoreferenceCachePaths,
    first: FirstRoundCheckpoint,
) -> ResidualResolutionCheckpoint:
    artifacts, expected_manifest = build_current_residual_resolution(first)
    manifest = read_json(paths.residual_resolver_manifest)
    if manifest != expected_manifest:
        fail("第二轮案件清单与当前残余目标不一致，请重新准备案件")
    decisions = []
    for case, descriptor in zip(artifacts.cases, expected_manifest["cases"]):
        stored_case = read_json(paths.residual_resolver_inputs / descriptor["filename"])
        if stored_case != case:
            fail(f"第二轮案件 {case['caseId']} 与当前残余目标不一致")
        receipt = read_json(paths.residual_resolver_receipts / descriptor["filename"])
        if not isinstance(receipt, dict) \
                or receipt.get("caseSha256") != descriptor["caseSha256"]:
            fail(f"第二轮案件 {case['caseId']} 的回执不属于当前案件快照")
        decisions.append(validate_case_decision(
            {key: value for key, value in receipt.items() if key != "caseSha256"}, case,
        ))
    return ResidualResolutionCheckpoint(
        artifacts=artifacts, decisions=tuple(decisions),
    )


__all__ = [
    "FirstRoundCheckpoint", "ResidualResolutionCheckpoint",
    "build_current_residual_resolution",
    "load_first_round_checkpoint", "load_residual_resolution_checkpoint",
]
