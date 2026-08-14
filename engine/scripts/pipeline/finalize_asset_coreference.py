"""Apply all resolver receipts and atomically publish formal cumulative asset state."""

from __future__ import annotations

import json
import sys
from datetime import datetime, timezone
from pathlib import Path

LIB_DIR = Path(__file__).resolve().parents[1] / "lib"
if str(LIB_DIR) not in sys.path:
    sys.path.insert(0, str(LIB_DIR))

from asset_coreference import (  # noqa: E402
    AssetCoreferenceError,
    build_formal_assets,
    formal_analyses,
    load_coreference_rules,
    pending_records,
    prepare_coreference_artifacts,
    resolved_groups,
    validate_candidate_checkpoint,
    validate_episode_snapshot,
    world_facts,
)
from asset_appearance_statistics import (  # noqa: E402
    AppearanceStatisticsError,
    build_initial_appearance_ledger,
    render_character_appearance_statistics,
)
from asset_record_validation import CATEGORY_FILES  # noqa: E402
from episode_asset_merge import (  # noqa: E402
    EpisodeAssetMergeError,
    ensure_asset_ids_unique,
    ensure_no_exact_identity_conflicts,
    ensure_order_unique,
)
from pipeline_protocol import (  # noqa: E402
    ProtocolError,
    acquire_pipeline_lock,
    atomic_write_json,
    read_json,
    recover_pending_transaction,
    release_pipeline_lock,
    transactional_commit_json,
)
from screenplay_storage_layout import ScreenplayStorageLayoutError, resolve_screenplay_cache_root  # noqa: E402
from screenplay_sources import canonical_json_sha256  # noqa: E402
from source_manifest_protocol import build_source_manifest, validate_root_and_sources  # noqa: E402


class UserError(Exception):
    pass


def fail(message: str) -> None:
    raise UserError(message)


def run_locked(root: Path, cache: Path) -> dict[str, object]:
    progress = read_json(cache / "阅读进度.json")
    discovered = progress.get("discoveredEpisodes") if isinstance(progress, dict) else None
    if progress.get("analysisProtocolVersion") != 2 or not isinstance(discovered, list) or not discovered:
        fail("阅读进度尚未初始化并发候选协议")
    _, source_files = validate_root_and_sources(str(root))
    source_manifest = build_source_manifest(source_files)
    if progress.get("sourceManifest") != source_manifest:
        fail("剧本指纹与阅读进度不一致，请先重新切分或清空 Cache")
    rules = load_coreference_rules(root / "assets" / "剧本分析" / "候选召回规则.json")
    manifest = read_json(cache / "身份案件清单.json")
    analyses, raw_by_episode = [], {}
    for episode in discovered:
        raw = read_json(cache / "单集原文" / f"第{episode:03d}集.json")
        validate_episode_snapshot(progress, raw, episode)
        supplied = read_json(cache / "候选分析" / f"第{episode:03d}集.json")
        analyses.append(validate_candidate_checkpoint(supplied, raw, episode, rules))
        raw_by_episode[episode] = raw
    artifacts = prepare_coreference_artifacts(analyses, raw_by_episode, rules)
    expected_manifest = [{
        "caseId": case["caseId"], "filename": f"{case['caseId']}.json",
        "candidateCount": len(case["candidates"]), "category": case["category"],
        "caseSha256": canonical_json_sha256(case),
    } for case in artifacts.cases]
    if not isinstance(manifest, dict) or manifest.get("schemaVersion") != 1 \
            or manifest.get("candidateCount") != len(artifacts.candidates) \
            or manifest.get("edgeCount") != len(artifacts.retrieval_edges) \
            or manifest.get("cases") != expected_manifest:
        fail("身份与视觉形态案件清单与当前候选快照不一致，请重新准备案件")
    decisions = []
    for case in artifacts.cases:
        receipt = read_json(cache / "身份回执" / f"{case['caseId']}.json")
        case_sha256 = canonical_json_sha256(case)
        if not isinstance(receipt, dict) or receipt.get("caseSha256") != case_sha256:
            fail(f"身份与视觉形态案件 {case['caseId']} 的回执不属于当前案件快照")
        decisions.append({key: value for key, value in receipt.items() if key != "caseSha256"})
    entity_groups, visual_groups, uncertain, normalized_decisions = resolved_groups(
        artifacts.candidates, artifacts.cases, decisions,
    )
    formal_assets, candidate_to_asset, candidate_to_entity = build_formal_assets(
        artifacts.candidates, entity_groups, visual_groups, normalized_decisions,
    )
    ensure_no_exact_identity_conflicts(formal_assets)
    ensure_asset_ids_unique(formal_assets)
    ensure_order_unique(formal_assets)
    formal_by_episode = formal_analyses(
        analyses, formal_assets, candidate_to_asset, uncertain,
    )
    pending = pending_records(
        artifacts.candidates, artifacts.cases, uncertain, candidate_to_asset,
    )
    appearance_ledger = build_initial_appearance_ledger(
        artifacts.candidates, candidate_to_entity, uncertain, pending,
    )
    statistics = render_character_appearance_statistics(
        appearance_ledger, formal_assets,
    )
    # Per-episode projections can be numerous. Publish each with atomic replace
    # while progress remains incomplete, then commit the small cumulative state
    # in one transaction. A crash is safely retryable and avoids an O(n²) giant
    # journal rewrite for long series.
    _, current_source_files = validate_root_and_sources(str(root))
    if build_source_manifest(current_source_files) != source_manifest:
        fail("剧本文件在身份与视觉形态消解期间发生变化，请重新切分后再提交")
    for episode, analysis in sorted(formal_by_episode.items()):
        atomic_write_json(cache / "单集分析" / f"第{episode:03d}集.json", analysis)
    _, final_source_files = validate_root_and_sources(str(root))
    if build_source_manifest(final_source_files) != source_manifest:
        fail("剧本文件在正式资产投影期间发生变化，请重新切分后再提交")
    updated_progress = {
        **progress,
        "completedEpisodes": list(discovered),
        "analysisPhase": "complete",
        "candidateCompletedEpisodes": list(discovered),
        "activeEpisodes": [],
        "coreferenceStatus": "pending_review" if pending else "complete",
        "lastCompletedEpisode": max(discovered),
        "currentEpisode": None,
        "currentStartedAt": None,
        "currentSessionToken": None,
        "currentResumedAt": None,
        "status": "complete",
        "updatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
    }
    targets = {
        cache / "阅读进度.json": updated_progress,
        cache / "待确认记录.json": pending,
        cache / "角色出场统计来源.json": appearance_ledger,
        cache / "角色出场统计.json": statistics,
        cache / "累计记录" / "世界观记录.json": world_facts(analyses),
    }
    for category, filename in CATEGORY_FILES.items():
        targets[cache / "累计记录" / filename] = formal_assets[category]
    transactional_commit_json(cache, "asset_coreference_finalize", targets)
    return {
        "ok": True,
        "episodes": len(discovered),
        "candidateCount": len(artifacts.candidates),
        "caseCount": len(artifacts.cases),
        "formalAssetCount": sum(len(records) for records in formal_assets.values()),
        "entityCount": len(entity_groups),
        "visualFormCount": len(visual_groups),
        "mergedCandidateCount": sum(max(0, len(group) - 1) for group in visual_groups),
        "pendingCount": len(pending),
    }


def main() -> None:
    if len(sys.argv) != 2:
        fail("用法：finalize_asset_coreference.py <project-root>")
    root = Path(sys.argv[1]).resolve(strict=True)
    try:
        cache = resolve_screenplay_cache_root(root)
    except ScreenplayStorageLayoutError as exc:
        fail(str(exc))
    lock = acquire_pipeline_lock(cache, "asset_coreference_finalize", "all", lease_mode="transient")
    try:
        recover_pending_transaction(cache)
        receipt = run_locked(root, cache)
    finally:
        release_pipeline_lock(cache, lock)
    print(json.dumps(receipt, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (
        UserError,
        AppearanceStatisticsError,
        AssetCoreferenceError,
        EpisodeAssetMergeError,
        ProtocolError,
        OSError,
        KeyError,
    ) as exc:
        print(f"错误：{exc}", file=sys.stderr)
        raise SystemExit(1) from None
