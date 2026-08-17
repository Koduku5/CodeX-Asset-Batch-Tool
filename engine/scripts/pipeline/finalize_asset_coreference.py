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
    combine_replaced_cases_and_decisions,
    formal_analyses,
    pending_records,
    resolved_groups,
    world_facts,
)
from asset_coreference_storage import (  # noqa: E402
    CoreferenceStorageError, ensure_coreference_cache_layout,
)
from asset_alias_ledger import (  # noqa: E402
    apply_alias_ledger_to_assets,
    build_initial_alias_ledger,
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
    recover_pending_transaction,
    release_pipeline_lock,
    transactional_commit_json,
)
from project_storage_layout import screenplay_storage_paths  # noqa: E402
from screenplay_storage_layout import ScreenplayStorageLayoutError, resolve_screenplay_cache_root  # noqa: E402
from residual_coreference_checkpoint import (  # noqa: E402
    load_first_round_checkpoint,
    load_residual_resolution_checkpoint,
)
from source_manifest_protocol import build_source_manifest, validate_root_and_sources  # noqa: E402


class UserError(Exception):
    pass


def fail(message: str) -> None:
    raise UserError(message)


def run_locked(root: Path, cache: Path) -> dict[str, object]:
    storage = screenplay_storage_paths(cache)
    coreference_paths = ensure_coreference_cache_layout(cache)
    first = load_first_round_checkpoint(root, cache, coreference_paths)
    residual = load_residual_resolution_checkpoint(
        coreference_paths, first,
    )
    progress = first.progress
    discovered = list(first.discovered_episodes)
    analyses = list(first.analyses)
    artifacts = first.artifacts
    source_manifest = first.source_manifest
    combined_cases, combined_decisions = combine_replaced_cases_and_decisions(
        artifacts.cases,
        first.target_artifacts.normalized_decisions,
        residual.artifacts.cases,
        residual.decisions,
        residual.artifacts.affected_first_case_ids,
    )
    entity_groups, visual_groups, uncertain, normalized_decisions = resolved_groups(
        artifacts.candidates, combined_cases, combined_decisions,
    )
    formal_assets, candidate_to_asset, candidate_to_entity = build_formal_assets(
        artifacts.candidates, entity_groups, visual_groups, normalized_decisions,
        artifacts.alias_claims,
    )
    pending = pending_records(
        artifacts.candidates, combined_cases, uncertain, candidate_to_asset,
        artifacts.alias_claims,
    )
    alias_ledger = build_initial_alias_ledger(
        artifacts.candidates, artifacts.alias_claims, candidate_to_entity,
        uncertain, pending,
    )
    apply_alias_ledger_to_assets(formal_assets, alias_ledger)
    ensure_no_exact_identity_conflicts(formal_assets)
    ensure_asset_ids_unique(formal_assets)
    ensure_order_unique(formal_assets)
    formal_by_episode = formal_analyses(
        analyses, formal_assets, candidate_to_asset, uncertain,
    )
    # Per-episode complete formal-asset copies can be numerous. Publish each with atomic replace
    # while progress remains incomplete, then commit the small cumulative state
    # in one transaction. A crash is safely retryable and avoids an O(n²) giant
    # journal rewrite for long series.
    _, current_source_files = validate_root_and_sources(str(root))
    if build_source_manifest(current_source_files) != source_manifest:
        fail("剧本文件在身份与视觉形态消解期间发生变化，请重新切分后再提交")
    for episode, analysis in sorted(formal_by_episode.items()):
        atomic_write_json(storage.episode_results / f"第{episode:03d}集.json", analysis)
    _, final_source_files = validate_root_and_sources(str(root))
    if build_source_manifest(final_source_files) != source_manifest:
        fail("剧本文件在写入单集正式结果副本期间发生变化，请重新切分后再提交")
    updated_progress = {
        **progress,
        "completedEpisodes": list(discovered),
        "analysisPhase": "complete",
        "candidateCompletedEpisodes": list(discovered),
        "activeEpisodes": [],
        "coreferenceStatus": "pending_review" if pending else "complete",
        "residualStatus": "complete",
        "residualCaseTotal": len(residual.artifacts.cases),
        "residualCompletedCaseCount": len(residual.artifacts.cases),
        "lastCompletedEpisode": max(discovered),
        "currentEpisode": None,
        "currentStartedAt": None,
        "currentSessionToken": None,
        "currentResumedAt": None,
        "status": "complete",
        "updatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
    }
    targets = {
        storage.reading_progress: updated_progress,
        storage.pending_records: pending,
        coreference_paths.alias_ledger: alias_ledger,
        storage.cumulative_records / "世界观记录.json": world_facts(analyses),
    }
    for category, filename in CATEGORY_FILES.items():
        targets[storage.cumulative_records / filename] = formal_assets[category]
    transactional_commit_json(cache, "asset_coreference_finalize", targets)
    return {
        "ok": True,
        "episodes": len(discovered),
        "candidateCount": len(artifacts.candidates),
        "caseCount": len(combined_cases),
        "residualTargetCount": len(first.target_artifacts.targets),
        "residualCaseCount": len(residual.artifacts.cases),
        "formalAssetCount": sum(len(records) for records in formal_assets.values()),
        "entityCount": len(entity_groups),
        "visualFormCount": len(visual_groups),
        "mergedCandidateCount": sum(max(0, len(group) - 1) for group in visual_groups),
        "pendingCount": len(pending),
        "aliasClaimCount": len(alias_ledger["claims"]),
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
        AssetCoreferenceError,
        CoreferenceStorageError,
        EpisodeAssetMergeError,
        ProtocolError,
        OSError,
        KeyError,
    ) as exc:
        print(f"错误：{exc}", file=sys.stderr)
        raise SystemExit(1) from None
