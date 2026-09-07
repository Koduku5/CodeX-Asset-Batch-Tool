from __future__ import annotations

import json
import os
import tempfile
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterable

from jsonschema import Draft202012Validator, ValidationError

from .adjudication_prompt import build_adjudication_prompt
from .adjudication_validation import (
    preserve_continuity_ambiguities,
    validate_adjudication_receipt,
)
from .asset_count_projection import (
    write_candidate_projection,
    write_formal_projection,
)
from .cache_layout import (
    AssetEnginePaths,
    initialize_asset_engine_layout,
    set_active_run,
    set_current_run,
)
from .identity_decision import (
    build_identity_decision_items,
    build_identity_decision_prompt,
    validate_identity_decision_receipt,
)
from .identity_pipeline import (
    identity_shard_plan_payload as _identity_shard_plan_payload,
    materialize_identity_stage,
    prepare_identity_stage,
    restore_identity_shard_plan as _restore_identity_shard_plan,
)
from .exclusion_audit import (
    apply_exclusion_promotions,
    build_exclusion_audit_batch,
    validate_exclusion_audit_receipt,
)
from .form_materialization import materialize_forms
from .formal_publisher import (
    build_formal_publication,
    formal_output_paths,
    write_formal_publication,
)
from .incremental_pairs import compute_incremental_pair_features
from .ingestion import ingest_receipt
from .agent_receipt_errors import AgentReceiptViolation
from .local_decisions import (
    build_local_exclusion_receipt,
    build_local_production_receipt,
    build_local_visual_receipt,
)
from .observation_delta_v3_prompt import build_observation_delta_v3_prompt
from .observation_delta_v3 import (
    observation_delta_v3_schema,
    rehydrate_delta_v3_receipt,
)
from .observation_input import (
    build_deterministic_ledger,
)
from .observation_wire_validation import (
    validate_deterministic_ledger,
    validate_wire_subject_references,
)
from .clause_evidence import (
    compile_packet_semantics,
)
from .semantic_contract import (
    CLAUSE_EVIDENCE_VERSION,
    OBSERVATION_INPUT_VIEW_VERSION,
    OBSERVATION_WIRE_VERSION,
    SEMANTIC_RESOLVER_VERSION,
    SEMANTIC_SCHEMA_VERSION,
)
from .semantic_reconciliation import refresh_semantic_resolutions
from .production_decision import (
    build_production_batches,
    validate_production_receipt,
)
from .production_materialization import materialize_production_assets
from . import narrative_importance as narrative
from . import series_stage as series
from .project_compiler import ProjectCompilation, compile_project
from .pipeline_stage_support import (
    downstream_artifacts as _downstream_artifacts,
    items_with_receipts as _items_with_receipts,
    prepare_stage_items as _prepare_stage_items,
)
from .receipt_attempt_lifecycle import (
    begin_receipt_attempt,
    schema_violation,
    semantic_violation,
)
from .receipt_validation import validate_observation_receipt
from .review_cases import build_review_cases
from .rule_snapshot import snapshot_rule_sources
from .scoring import LOCAL_PAIR_MODEL_VERSION
from .stage_repository import (
    canonical_json as _canonical_json,
    put_stage_item as _put_stage_item,
    receipt_attempts as _receipt_attempts,
    refresh_pending_stage_inputs as _refresh_pending_stage_inputs,
    stage_descriptors as _stage_descriptors,
    stage_input_descriptors as _stage_input_descriptors,
    stage_items as _stage_items,
    value_sha256 as _sha256,
)
from .store import EvidenceStore
from .visual_case_builder import build_visual_cases
from .visual_form_validation import validate_visual_form_receipt


_PROJECT_STORAGE_LAYOUT_SPEC = json.loads(
    (Path(__file__).parents[1] / "scripts" / "lib" / "project_storage_layout.json")
    .read_text(encoding="utf-8")
)
ENGINE_VERSION = "asset-engine-v5-pair-identity-review-budget-v1"
PAIR_MODEL_VERSION = LOCAL_PAIR_MODEL_VERSION
PAIR_INPUT_VERSION = "aec-pair-v1"
ENTITY_RUN_SUFFIX = "identity"
FORM_RUN_SUFFIX = "visual-form"
PRODUCTION_RUN_SUFFIX = "production"
# This is an input-byte boundary for the compact dynamic adjudication prompt,
# not a model-context claim.  The SDK wrapper separately records the complete
# prompt (including native Skill instructions) at the actual SDK boundary.
IDENTITY_SHARD_PROMPT_MAX_UTF8_BYTES = 160 * 1024
REVIEW_TARGET = 10
REVIEW_LIMIT = 20


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _atomic_json(path: Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary_name = tempfile.mkstemp(
        prefix=f".{path.name}.", suffix=".tmp", dir=path.parent
    )
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as handle:
            json.dump(value, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary_name, path)
    except Exception:
        try:
            os.unlink(temporary_name)
        except FileNotFoundError:
            pass
        raise


def _packet_dict(packet: object) -> dict[str, Any]:
    value = asdict(packet)
    # jsonschema and the JS bridge consume arrays, not dataclass tuples.
    return json.loads(json.dumps(value, ensure_ascii=False))


def _run_identity(compilation: ProjectCompilation, rules: list[dict[str, Any]]) -> dict[str, Any]:
    basis = {
        "engineVersion": ENGINE_VERSION,
        "sourceSha256": compilation.document.source_sha256,
        "sourceManifest": list(compilation.source_manifest),
        "rules": rules,
        "packetMaxCharacters": 8_000,
        "observationInputViewVersion": OBSERVATION_INPUT_VIEW_VERSION,
        "observationWireVersion": OBSERVATION_WIRE_VERSION,
        "clauseEvidenceVersion": CLAUSE_EVIDENCE_VERSION,
        "semanticSchemaVersion": SEMANTIC_SCHEMA_VERSION,
        "semanticResolverVersion": SEMANTIC_RESOLVER_VERSION,
        "narrativeRuleVersion": narrative.RULE_VERSION,
    }
    digest = _sha256(basis)
    episodes = []
    for episode in compilation.document.episodes:
        episodes.append({
            "episode": episode.episode,
            "declaredEpisode": episode.declared_episode,
            "declaredOccurrence": episode.declared_occurrence,
            "sourceName": episode.source_name,
            "renumbered": episode.renumbered,
            "numberingReasons": list(episode.numbering_reasons),
            "sceneCount": len(episode.scenes),
            "blockCount": sum(len(scene.blocks) for scene in episode.scenes),
        })
    return {
        "schemaVersion": 1,
        "engineVersion": ENGINE_VERSION,
        "runId": f"AERUN-{digest[:24]}",
        "sourceSha256": compilation.document.source_sha256,
        "sourceManifest": list(compilation.source_manifest),
        "rules": rules,
        "ruleBundleSha256": _sha256([row["bundleSha256"] for row in rules]),
        "observationInputViewVersion": OBSERVATION_INPUT_VIEW_VERSION,
        "observationWireVersion": OBSERVATION_WIRE_VERSION,
        "clauseEvidenceVersion": CLAUSE_EVIDENCE_VERSION,
        "semanticSchemaVersion": SEMANTIC_SCHEMA_VERSION,
        "semanticResolverVersion": SEMANTIC_RESOLVER_VERSION,
        "episodes": episodes,
        "packetCount": len(compilation.packets),
        "createdAt": _utc_now(),
    }


def _safe_json_file(path: Path) -> dict[str, Any] | None:
    if not path.exists():
        return None
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 16 * 1024 * 1024:
        raise ValueError(f"Unsafe engine state file: {path}")
    value = json.loads(path.read_text(encoding="utf-8-sig"))
    if not isinstance(value, dict):
        raise ValueError(f"Malformed engine state file: {path}")
    return value


def _ensure_public_layout(project_root: Path) -> None:
    cache_root = project_root / "cache"
    screenplay_root = cache_root / "screenplay"
    marker = cache_root / ".layout.json"
    if cache_root.is_symlink() or screenplay_root.is_symlink() or marker.is_symlink():
        raise ValueError("Project Cache layout cannot contain symlinks")
    cache_root.mkdir(parents=True, exist_ok=True)
    expected_marker = {
        "version": int(_PROJECT_STORAGE_LAYOUT_SPEC["version"]),
        "owner": str(_PROJECT_STORAGE_LAYOUT_SPEC["markerOwner"]),
    }
    if marker.exists():
        if json.loads(marker.read_text(encoding="utf-8-sig")) != expected_marker:
            raise ValueError("Project Cache layout version is unsupported")
    else:
        if screenplay_root.exists() and any(screenplay_root.iterdir()):
            raise ValueError("Unmarked screenplay Cache contains existing data")
        _atomic_json(marker, expected_marker)
    for relative in _PROJECT_STORAGE_LAYOUT_SPEC["requiredScreenplayDirectories"]:
        screenplay_root.joinpath(*relative).mkdir(parents=True, exist_ok=True)


def _write_compatibility_prepare(
    project_root: Path,
    compilation: ProjectCompilation,
    run: dict[str, Any],
    *,
    completed_episodes: Iterable[int] = (),
    status: str = "ready",
) -> None:
    _ensure_public_layout(project_root)
    output = formal_output_paths(project_root)
    previous_manifest = _safe_json_file(output.manifest)
    now = _utc_now()
    manifest = {
        "protocolVersion": 1,
        "layoutVersion": 3,
        "owner": "screenplay-pipeline",
        "sourceManifest": list(compilation.source_manifest),
        "createdAt": previous_manifest.get("createdAt", now) if previous_manifest else now,
        "updatedAt": now,
    }
    episodes = [episode.episode for episode in compilation.document.episodes]
    completed = sorted(set(int(value) for value in completed_episodes) & set(episodes))
    episode_manifest = [
        {
            "episode": row["episode"],
            "declaredEpisode": row["declaredEpisode"],
            "declaredOccurrence": row["declaredOccurrence"],
            "source": row["sourceName"],
            "renumbered": row["renumbered"],
            "numberingReasons": row["numberingReasons"],
        }
        for row in run["episodes"]
    ]
    progress = {
        "sources": [str(row["name"]) for row in compilation.source_manifest],
        "sourceManifest": list(compilation.source_manifest),
        "sourceSha256": compilation.document.source_sha256,
        "assetEngineRunId": run["runId"],
        "assetEngineVersion": ENGINE_VERSION,
        "assetEngineProtocolVersion": 1,
        "episodeManifest": episode_manifest,
        "discoveredEpisodes": episodes,
        "completedEpisodes": completed,
        # Kept for old readers. In the new engine this means committed Observation.
        "candidateCompletedEpisodes": completed,
        "analysisProtocolVersion": 2,
        "analysisPhase": "complete" if len(completed) == len(episodes) else "ready",
        "activeEpisodes": [],
        "coreferenceStatus": "complete" if status == "complete" else "not_started",
        "coreferenceCaseTotal": 0,
        "coreferenceCompletedCaseCount": 0,
        "residualStatus": "complete" if status == "complete" else "not_started",
        "residualCaseTotal": 0,
        "residualCompletedCaseCount": 0,
        "lastCompletedEpisode": max(completed) if completed else None,
        "currentEpisode": None,
        "currentStartedAt": None,
        "currentSessionToken": None,
        "currentResumedAt": None,
        "pipelineStartedAt": run["createdAt"],
        "status": status,
        "updatedAt": now,
    }
    _atomic_json(output.manifest, manifest)
    _atomic_json(output.reading_progress, progress)


def _open_current(
    project_root: str | Path,
    *,
    skills_root: str | Path | None = None,
) -> tuple[Path, ProjectCompilation, dict[str, Any], AssetEnginePaths, EvidenceStore]:
    project = Path(project_root).expanduser().resolve()
    compilation = compile_project(project)
    run_candidate = _run_identity(compilation, snapshot_rule_sources(skills_root))
    paths = initialize_asset_engine_layout(project)
    stored = _safe_json_file(paths.run)
    if stored is None or stored.get("runId") != run_candidate["runId"]:
        raise ValueError("Asset engine prepare is missing or source/rule fingerprint changed")
    store = EvidenceStore(paths.run.parent)
    store.initialize()
    row = store.connection.execute(
        "SELECT value FROM engine_meta WHERE key = 'semantic_schema_version'"
    ).fetchone()
    expected = _canonical_json(SEMANTIC_SCHEMA_VERSION)
    if row is None or str(row[0]) != expected:
        store.close()
        raise ValueError("Run is missing the required semantic schema marker")
    return project, compilation, stored, paths, store


CurrentOpener = Callable[..., tuple[
    Path, ProjectCompilation, dict[str, Any], AssetEnginePaths, EvidenceStore,
]]


def _acquire_current(
    project_root: str | Path,
    *,
    skills_root: str | Path | None,
    current_opener: CurrentOpener | None,
) -> tuple[Path, ProjectCompilation, dict[str, Any], AssetEnginePaths, EvidenceStore]:
    return (current_opener or _open_current)(
        project_root, skills_root=skills_root,
    )


def _observation_conflict_violation(resolutions: Iterable[dict[str, Any]]) -> AgentReceiptViolation | None:
    """Turn one internally contradictory Observation receipt into a repairable error.

    A semantic resolution is derived entirely from one packet's receipt plus its
    deterministic evidence.  It must therefore be rejected before ingestion,
    rather than being allowed to poison the whole-stage barrier after every
    Observation item has already been committed.
    """

    conflicts = [row for row in resolutions if row.get("status") == "CONFLICT"]
    if not conflicts:
        return None
    details = []
    for row in conflicts[:5]:
        support = ",".join(str(value) for value in row.get("supportAssertionIds") or [])
        refute = ",".join(str(value) for value in row.get("refuteAssertionIds") or [])
        details.append(
            f"event={row.get('eventId')}, subject={row.get('scopeKey')}, "
            f"predicate={row.get('predicate')}, support=[{support}], refute=[{refute}]"
        )
    suffix = "；另有更多冲突" if len(conflicts) > len(details) else ""
    return AgentReceiptViolation(
        reason_code="SEMANTIC_VALIDATION_FAILED",
        path="$.h/$.o/$.s",
        message=(
            "Observation 回执对同一事件和主体给出了不兼容的语义结论；"
            "请只保留由原文证据支持的一种结论，并同步修正 appearance 与 scoped correction："
            f"{'；'.join(details)}{suffix}"
        ),
    )


def _assert_stage_complete(store: EvidenceStore, run_id: str, stage: str) -> None:
    pending = store.connection.execute(
        "SELECT item_id FROM stage_items WHERE run_id = ? AND stage = ? AND status = 'PENDING' "
        "ORDER BY item_id",
        [run_id, stage],
    ).fetchall()
    if pending:
        raise ValueError(f"Stage {stage} has uncommitted items: {[row[0] for row in pending[:10]]}")
    if stage == "observation":
        has_conflicts = store.connection.execute(
            "SELECT EXISTS(SELECT 1 FROM semantic_resolutions WHERE status = 'CONFLICT')"
        ).fetchone()[0]
        if has_conflicts:
            refresh_semantic_resolutions(store.connection)
        conflicts = store.connection.execute(
            "SELECT event_id, scope_key, predicate FROM semantic_resolutions "
            "WHERE status = 'CONFLICT' ORDER BY event_id, scope_key, predicate LIMIT 10"
        ).fetchall()
        if conflicts:
            raise ValueError(f"Observation semantic conflicts block the barrier: {conflicts}")
        invalid_spans = int(store.connection.execute(
            """
            SELECT count(*)
            FROM semantic_spans s
            JOIN blocks b ON b.block_id = s.block_id
            WHERE s.source_start < 0 OR s.source_end < s.source_start
               OR s.source_end > length(b.raw_text)
               OR s.semantic_start < 0 OR s.semantic_end < s.semantic_start
               OR (s.parent_span_id IS NOT NULL AND NOT EXISTS (
                    SELECT 1 FROM semantic_spans p WHERE p.span_id = s.parent_span_id
               ))
               OR (s.span_kind = 'CLAUSE' AND s.parent_span_id IS NOT NULL)
               OR (s.span_kind = 'EVENT' AND NOT EXISTS (
                    SELECT 1 FROM semantic_spans p
                    WHERE p.span_id = s.parent_span_id AND p.span_kind = 'CLAUSE'
                      AND p.block_id = s.block_id
                      AND p.source_start <= s.source_start AND s.source_end <= p.source_end
                      AND p.semantic_start <= s.semantic_start
                      AND s.semantic_end <= p.semantic_end
               ))
               OR (s.span_kind = 'ARGUMENT' AND NOT EXISTS (
                    SELECT 1 FROM semantic_spans p
                    WHERE p.span_id = s.parent_span_id AND p.span_kind = 'EVENT'
                      AND p.block_id = s.block_id
                      AND p.source_start <= s.source_start AND s.source_end <= p.source_end
                      AND p.semantic_start <= s.semantic_start
                      AND s.semantic_end <= p.semantic_end
               ))
            """
        ).fetchone()[0])
        if invalid_spans:
            raise ValueError(
                f"Observation semantic span integrity failed: {invalid_spans} invalid rows"
            )
        incomplete = int(store.connection.execute(
            """
                SELECT
                    (SELECT count(*) FROM blocks b
                     WHERE NOT EXISTS (
                         SELECT 1 FROM semantic_spans c
                         WHERE c.block_id = b.block_id AND c.span_kind = 'CLAUSE'
                     ))
                  + (SELECT count(*) FROM semantic_spans c
                     WHERE c.span_kind = 'CLAUSE' AND NOT EXISTS (
                         SELECT 1 FROM semantic_spans e
                         WHERE e.parent_span_id = c.span_id AND e.span_kind = 'EVENT'
                     ))
                  + (SELECT count(*) FROM semantic_assertions a
                     WHERE NOT EXISTS (
                         SELECT 1 FROM semantic_spans s WHERE s.span_id = a.span_id
                     ))
                  + (SELECT count(*) FROM semantic_resolutions r
                     WHERE NOT EXISTS (
                         SELECT 1 FROM semantic_spans e
                         WHERE e.span_id = r.event_id AND e.span_kind = 'EVENT'
                     ))
                  + (SELECT count(*) FROM semantic_spans e
                     WHERE e.span_kind = 'EVENT' AND (
                         NOT EXISTS (
                             SELECT 1 FROM semantic_resolutions r
                             WHERE r.event_id = e.span_id
                               AND r.scope_key = '$event'
                               AND r.predicate = 'EVENT_MODALITY'
                         ) OR NOT EXISTS (
                             SELECT 1 FROM semantic_resolutions r
                             WHERE r.event_id = e.span_id
                               AND r.scope_key = '$event'
                               AND r.predicate = 'DELIVERY'
                         )
                     ))
                  + (SELECT count(*) FROM semantic_spans s
                     JOIN blocks b ON b.block_id = s.block_id
                     WHERE s.commit_seq <> b.commit_seq)
                  + (SELECT count(*) FROM semantic_assertions a
                     JOIN semantic_spans s ON s.span_id = a.span_id
                     WHERE a.commit_seq <> s.commit_seq)
                  + (SELECT count(*) FROM semantic_resolutions r
                     JOIN semantic_spans e ON e.span_id = r.event_id
                     WHERE r.commit_seq <> e.commit_seq)
                  + (SELECT count(*) FROM appearances a
                     JOIN local_subjects s ON s.subject_id = a.subject_id
                     WHERE a.commit_seq <> s.commit_seq)
            """
        ).fetchone()[0])
        if incomplete:
            raise ValueError(
                "Observation semantic graph/commit coverage failed: "
                f"{incomplete} invalid rows"
            )


def _checkpoint(store: EvidenceStore, run_id: str, key: str, payload: object) -> None:
    store.connection.execute(
        "INSERT OR REPLACE INTO run_checkpoints "
        "(run_id, checkpoint_key, payload, commit_seq, completed_at) "
        "VALUES (?, ?, ?, ?, current_timestamp)",
        [run_id, key, _canonical_json(payload), store.next_commit_seq()],
    )


def _has_checkpoint(store: EvidenceStore, run_id: str, key: str) -> bool:
    return store.connection.execute(
        "SELECT 1 FROM run_checkpoints WHERE run_id = ? AND checkpoint_key = ?",
        [run_id, key],
    ).fetchone() is not None


def _checkpoint_payload(store: EvidenceStore, run_id: str, key: str) -> object | None:
    row = store.connection.execute(
        "SELECT payload FROM run_checkpoints WHERE run_id = ? AND checkpoint_key = ?",
        [run_id, key],
    ).fetchone()
    if row is None:
        return None
    return json.loads(row[0]) if isinstance(row[0], str) else row[0]


def _write_candidate_asset_counts(
    project: Path,
    run: dict[str, Any],
    store: EvidenceStore,
    phase: str,
) -> dict[str, Any]:
    run_id = run["runId"]
    return write_candidate_projection(
        project,
        run,
        store,
        phase=phase,
        entity_run_id=f"{run_id}:{ENTITY_RUN_SUFFIX}",
        form_run_id=f"{run_id}:{FORM_RUN_SUFFIX}",
        production_run_id=f"{run_id}:{PRODUCTION_RUN_SUFFIX}",
    )


def _rebuild_asset_count_projection(
    project: Path,
    run: dict[str, Any],
    store: EvidenceStore,
) -> dict[str, Any]:
    run_id = run["runId"]
    published = _checkpoint_payload(store, run_id, "published")
    if isinstance(published, dict) and isinstance(published.get("assets"), dict):
        return write_formal_projection(project, run, published["assets"])
    if _has_checkpoint(store, run_id, "production-materialized"):
        phase = "production"
    elif _has_checkpoint(store, run_id, "visual-materialized"):
        phase = "visual"
    elif _has_checkpoint(store, run_id, "identity-materialized"):
        phase = "identity"
    else:
        phase = "observation"
    return _write_candidate_asset_counts(project, run, store, phase)


def prepare_project(
    project_root: str | Path,
    *,
    skills_root: str | Path | None = None,
) -> dict[str, Any]:
    project = Path(project_root).expanduser().resolve()
    compilation = compile_project(project)
    run = _run_identity(compilation, snapshot_rule_sources(skills_root))
    current_paths = initialize_asset_engine_layout(project)
    current = _safe_json_file(current_paths.run)
    if (not current or current.get("runId") != run["runId"]):
        artifacts = _downstream_artifacts(project)
        if artifacts:
            raise ValueError(
                "Existing visual specifications, workbook, registered assets or image state "
                "blocks preparation of a different asset-engine run: "
                + ", ".join(artifacts[:10])
            )

    # Every Run is isolated under state/runs/<runId>; no legacy in-place
    # database path remains in the current writer.
    paths = initialize_asset_engine_layout(project, run_id=run["runId"])
    existing = _safe_json_file(paths.run)
    if existing and existing.get("runId") != run["runId"]:
        raise ValueError("Run-isolated asset engine directory contains another run")
    if existing:
        run["createdAt"] = existing.get("createdAt", run["createdAt"])
    _atomic_json(paths.run, run)
    paths = set_current_run(project, run["runId"])
    # Public validators read this manifest; mutable engine state remains in
    # the isolated run directory selected by current-run.json.
    _atomic_json(paths.root / "state" / "run.json", run)
    store = EvidenceStore(paths.run.parent)
    try:
        store.initialize()
        semantic_marker = store.connection.execute(
            "SELECT value FROM engine_meta WHERE key = 'semantic_schema_version'"
        ).fetchone()
        if existing and semantic_marker is None:
            raise ValueError("Existing Run is missing its semantic schema marker")
        expected_semantic_marker = _canonical_json(SEMANTIC_SCHEMA_VERSION)
        if semantic_marker is not None and str(semantic_marker[0]) != expected_semantic_marker:
            raise ValueError("Run semantic schema version mismatch")
        if semantic_marker is None:
            store.initialize_semantic_schema(SEMANTIC_SCHEMA_VERSION)
        for key, value in {
            "engine_version": ENGINE_VERSION,
            "run_id": run["runId"],
            "source_sha256": run["sourceSha256"],
            "source_manifest": run["sourceManifest"],
            "rule_snapshot": run["rules"],
            "observation_input_view_version": run["observationInputViewVersion"],
            "observation_wire_version": run["observationWireVersion"],
            "clause_evidence_version": run["clauseEvidenceVersion"],
            "semantic_schema_version": run["semanticSchemaVersion"],
            "semantic_resolver_version": run["semanticResolverVersion"],
        }.items():
            store.connection.execute(
                "INSERT INTO engine_meta(key, value) VALUES (?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                [key, _canonical_json(value)],
            )
        for packet in compilation.packets:
            packet_value = _packet_dict(packet)
            ledger = build_deterministic_ledger(packet_value)
            validate_deterministic_ledger(ledger)
            semantic = compile_packet_semantics(
                packet_value["block_metadata"],
                candidate_mentions=ledger["candidateMentions"],
            )
            # Prompt, dynamic Schema, rehydration and ingestion share this
            # exact immutable semantic object; there is no Block-only branch.
            packet_value["_deterministicLedger"] = ledger
            packet_value["_semanticEvidence"] = semantic
            prompt = build_observation_delta_v3_prompt(
                packet_value, semantic=semantic, ledger=ledger,
            )
            output_schema = observation_delta_v3_schema(
                packet_value, semantic, ledger=ledger,
            )
            _put_stage_item(
                store, run_id=run["runId"], stage="observation",
                item_id=packet.packet_id,
                prompt=prompt,
                payload=packet_value,
                output_schema=output_schema,
                # A code-only wire clarification may safely refresh unfinished
                # packets. Committed receipts retain their original input SHA;
                # source/rule changes still produce a different run ID.
                refresh_pending_input=True,
            )
        if not _has_checkpoint(store, run["runId"], "series-snapshot"):
            _checkpoint(store, run["runId"], "series-snapshot", series.freeze(project))
        completed_packets = {
            row[0] for row in store.connection.execute(
                "SELECT item_id FROM stage_items WHERE run_id = ? AND stage = 'observation' "
                "AND status = 'COMMITTED'",
                [run["runId"]],
            ).fetchall()
        }
        completed_episodes = [
            episode.episode for episode in compilation.document.episodes
            if all(packet.packet_id in completed_packets for packet in compilation.packets
                   if packet.episode == episode.episode)
        ]
        _write_compatibility_prepare(
            project, compilation, run, completed_episodes=completed_episodes,
            status="complete" if _has_checkpoint(store, run["runId"], "published") else "ready",
        )
        projection = _rebuild_asset_count_projection(project, run, store)
        return {
            "ok": True, "runId": run["runId"],
            "sourceSha256": run["sourceSha256"],
            "observationInputViewVersion": run["observationInputViewVersion"],
            "observationWireVersion": run["observationWireVersion"],
            "clauseEvidenceVersion": run["clauseEvidenceVersion"],
            "semanticSchemaVersion": run["semanticSchemaVersion"],
            "semanticResolverVersion": run["semanticResolverVersion"],
            "episodes": [row["episode"] for row in run["episodes"]],
            "packets": len(compilation.packets),
            "completedPackets": len(completed_packets),
            "resumed": bool(existing and existing.get("runId") == run["runId"]),
            "assetCountProjection": projection,
        }
    finally:
        store.close()


def list_stage_items(
    project_root: str | Path,
    stage: str,
    *,
    skills_root: str | Path | None = None,
    current_opener: CurrentOpener | None = None,
) -> dict[str, Any]:
    _, _, run, paths, store = _acquire_current(
        project_root, skills_root=skills_root, current_opener=current_opener,
    )
    try:
        items = _stage_items(store, run["runId"], stage)
        return {
            "ok": True, "runId": run["runId"], "stage": stage,
            "items": [
                {key: item[key] for key in ("itemId", "inputSha256", "status")}
                for item in items
            ],
        }
    finally:
        store.close()


def read_stage_inputs(
    project_root: str | Path,
    stage: str,
    *,
    skills_root: str | Path | None = None,
    current_opener: CurrentOpener | None = None,
) -> dict[str, Any]:
    """Read every model input for a stage through one DuckDB connection.

    The desktop worker deliberately calls this once before starting its Agent
    pool.  In particular, it must not spawn one Python reader per concurrent
    Agent because DuckDB file handles are exclusive across Windows processes
    while the resident Resolver owns the single writer connection.
    """

    _, _, run, paths, store = _acquire_current(
        project_root, skills_root=skills_root, current_opener=current_opener,
    )
    try:
        _refresh_pending_stage_inputs(store, run["runId"], stage)
        items = _stage_items(store, run["runId"], stage)
        attempts = _receipt_attempts(store, run_id=run["runId"], stage=stage)
        return {
            "ok": True, "runId": run["runId"], "stage": stage,
            "items": _stage_input_descriptors(
                items, paths=paths, run_id=run["runId"], stage=stage,
                attempts=attempts,
            ),
        }
    finally:
        store.close()


def read_stage_item(
    project_root: str | Path,
    stage: str,
    item_id: str,
    *,
    skills_root: str | Path | None = None,
    current_opener: CurrentOpener | None = None,
) -> dict[str, Any]:
    _, _, run, _, store = _acquire_current(
        project_root, skills_root=skills_root, current_opener=current_opener,
    )
    try:
        items = {row["itemId"]: row for row in _stage_items(store, run["runId"], stage)}
        if item_id not in items:
            raise ValueError(f"Unknown stage item: {stage}/{item_id}")
        item = items[item_id]
        return {
            "ok": True, "runId": run["runId"], "stage": stage,
            "itemId": item_id, "inputSha256": item["inputSha256"],
            "status": item["status"], "prompt": item["payload"]["prompt"],
            "outputSchema": item["payload"]["outputSchema"],
        }
    finally:
        store.close()


def _record_agent_receipt(
    store: EvidenceStore,
    *,
    run_id: str,
    stage: str,
    item_id: str,
    input_sha256: str,
    receipt: dict[str, Any],
    timing: dict[str, Any] | None,
    commit_seq: int | None = None,
) -> None:
    commit_seq = int(commit_seq) if commit_seq is not None else store.next_commit_seq()
    payload_sha = _sha256(receipt)
    existing = store.connection.execute(
        "SELECT input_sha256, payload_sha256 FROM agent_receipts "
        "WHERE run_id = ? AND stage = ? AND item_id = ?",
        [run_id, stage, item_id],
    ).fetchone()
    if existing:
        if existing[0] != input_sha256 or existing[1] != payload_sha:
            raise ValueError(f"Agent receipt changed after commit: {stage}/{item_id}")
    else:
        store.connection.execute(
            "INSERT INTO agent_receipts "
            "(run_id, stage, item_id, input_sha256, payload_sha256, payload, "
            "commit_seq, committed_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, current_timestamp)",
            [run_id, stage, item_id, input_sha256, payload_sha,
             _canonical_json(receipt), commit_seq],
        )
    store.connection.execute(
        "UPDATE stage_items SET status = 'COMMITTED', commit_seq = ? "
        "WHERE run_id = ? AND stage = ? AND item_id = ?",
        [commit_seq, run_id, stage, item_id],
    )
    timing = timing if isinstance(timing, dict) else {}
    # A stage receipt arrives after an Agent call, but the worker already knows
    # when that call was started and finished. Persist those timestamps.
    def timing_timestamp(field: str) -> datetime | None:
        value = timing.get(field)
        if not isinstance(value, str) or not value.strip():
            return None
        try:
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return None
        if parsed.tzinfo is not None:
            parsed = parsed.astimezone(timezone.utc).replace(tzinfo=None)
        return parsed

    started_at = timing_timestamp("startedAt")
    finished_at = timing_timestamp("finishedAt")
    if started_at is not None and finished_at is not None and finished_at < started_at:
        raise ValueError("Agent timing finishedAt precedes startedAt")

    def optional_token_count(field: str) -> int | None:
        value = timing.get(field)
        if isinstance(value, bool) or not isinstance(value, int) or value < 0:
            return None
        return value

    event_id = f"{run_id}:{stage}:{item_id}"
    store.connection.execute(
        "INSERT OR REPLACE INTO stage_events "
        "(event_id, run_id, packet_id, episode, stage, started_at, finished_at, "
        "agent_seconds, input_tokens, cached_input_tokens, cache_write_input_tokens, "
        "output_tokens, reasoning_output_tokens, retry_count, details) "
        "VALUES (?, ?, ?, NULL, ?, coalesce(?, current_timestamp), coalesce(?, current_timestamp), "
        "?, ?, ?, ?, ?, ?, ?, ?)",
        [event_id, run_id, item_id if stage == "observation" else None, stage,
         started_at, finished_at,
         max(0.0, float(timing.get("agentSeconds", 0))),
         optional_token_count("inputTokens"),
         optional_token_count("cachedInputTokens"),
         optional_token_count("cacheWriteInputTokens"),
         optional_token_count("outputTokens"),
         optional_token_count("reasoningOutputTokens"),
         max(0, int(timing.get("retryCount", 0))),
         _canonical_json(timing)],
    )


def commit_stage_item(
    project_root: str | Path,
    stage: str,
    item_id: str,
    envelope: dict[str, Any],
    *,
    skills_root: str | Path | None = None,
    current_opener: CurrentOpener | None = None,
) -> dict[str, Any]:
    project, compilation, run, paths, store = _acquire_current(
        project_root, skills_root=skills_root, current_opener=current_opener,
    )
    try:
        items = {row["itemId"]: row for row in _stage_items(store, run["runId"], stage)}
        item = items.get(item_id)
        if item is None:
            raise ValueError(f"Unknown stage item: {stage}/{item_id}")
        if envelope.get("inputSha256") != item["inputSha256"]:
            raise ValueError("Agent receipt input fingerprint does not match current input")
        receipt = envelope.get("receipt")
        if not isinstance(receipt, dict):
            raise ValueError("Agent receipt must be an object")
        # The Agent response is durable before any validation or DuckDB write.
        # If the writer crashes, the exact same input-bound receipt can be
        # replayed locally without spending another SDK call.
        lifecycle = begin_receipt_attempt(
            store,
            receipt_directory=paths.receipts / stage,
            run_id=run["runId"],
            stage=stage,
            item=item,
            receipt=receipt,
            envelope=envelope,
        )
        payload_sha256 = lifecycle.payload_sha256

        business = item["payload"]["businessPayload"]
        try:
            Draft202012Validator(item["payload"]["outputSchema"]).validate(receipt)
        except ValidationError as error:
            lifecycle.reject(schema_violation(error))
        if stage == "identity":
            try:
                receipt = preserve_continuity_ambiguities(receipt, business)
            except ValueError as error:
                lifecycle.reject(semantic_violation(error))
        report: object
        receipt_recorded = False
        if stage == "observation":
            narrative.initialize(store)
            semantic = business.get("_semanticEvidence")
            if not isinstance(semantic, dict):
                raise ValueError("Observation item is missing compiled semantics")
            if receipt.get("v") != OBSERVATION_WIRE_VERSION:
                lifecycle.reject(AgentReceiptViolation(
                    reason_code="UNSUPPORTED_WIRE_VERSION",
                    path="$.v",
                    message="只接受 Observation Wire V3 回执",
                ))
            try:
                validate_wire_subject_references(
                    receipt, business["_deterministicLedger"],
                )
                semantic_result = rehydrate_delta_v3_receipt(
                    receipt, business, semantic=semantic,
                )
                validate_observation_receipt(semantic_result.receipt, business)
            except ValueError as error:
                lifecycle.reject(semantic_violation(error))
            conflict = _observation_conflict_violation(semantic_result.resolutions)
            if conflict is not None:
                lifecycle.reject(conflict)
            expanded = semantic_result.receipt

            # Blocks, subjects, typed semantics, derived appearances, receipt
            # audit and the stage COMMITTED marker share one semantic sequence
            # and one DuckDB transaction.  SQLite remains a rebuildable index
            # and is reconciled only after the authoritative commit succeeds.
            semantic_commit_seq = store.next_commit_seq()
            store.connection.execute("BEGIN TRANSACTION")
            try:
                ingestion = ingest_receipt(
                    store, receipt=expanded, packet=business,
                    source_sha256=compilation.document.source_sha256,
                    semantic=semantic_result.semantic,
                    semantic_assertions=semantic_result.assertions,
                    semantic_resolutions=semantic_result.resolutions,
                    agent_provenance={
                        "runId": run["runId"],
                        "stage": stage,
                        "itemId": item_id,
                        "inputSha256": item["inputSha256"],
                        "payloadSha256": payload_sha256,
                    },
                    commit_seq=semantic_commit_seq,
                    manage_transaction=False,
                    reconcile_fts=False,
                )
                _record_agent_receipt(
                    store, run_id=run["runId"], stage=stage, item_id=item_id,
                    input_sha256=item["inputSha256"], receipt=receipt,
                    timing=envelope.get("timing"), commit_seq=ingestion.commit_seq,
                )
                narrative.ingest_events(store, receipt, business, expanded, compilation.document.source_sha256)
                store.connection.execute("COMMIT")
                receipt_recorded = True
            except Exception:
                store.connection.execute("ROLLBACK")
                raise
            store.reconcile_fts(up_to_commit_seq=ingestion.commit_seq)
            pair_report = compute_incremental_pair_features(store, packet_id=item_id)
            report = {"ingestion": asdict(ingestion), "pairs": asdict(pair_report)}
            report["semantics"] = {
                "spans": sum(
                    len(semantic_result.semantic.get(key) or [])
                    for key in ("clauses", "events", "arguments")
                ),
                "assertions": len(semantic_result.assertions),
                "resolutions": len(semantic_result.resolutions),
                "conflicts": sum(
                    row["status"] == "CONFLICT"
                    for row in semantic_result.resolutions
                ),
            }
        elif stage == "exclusion":
            try:
                report = asdict(validate_exclusion_audit_receipt(receipt, business))
            except ValueError as error:
                lifecycle.reject(semantic_violation(error))
            promotions = apply_exclusion_promotions(store, receipt=receipt, batch=business)
            recovery_packets = sorted({
                str(row[0]) for row in store.connection.execute(
                    "SELECT DISTINCT packet_id FROM local_subjects WHERE packet_id LIKE 'RECOVERY:%'"
                ).fetchall()
            })
            pair_reports = [
                asdict(compute_incremental_pair_features(store, packet_id=packet_id))
                for packet_id in recovery_packets
            ]
            report = {"validation": report, "promotions": promotions, "pairs": pair_reports}
        elif stage == "identity":
            try:
                report = validate_identity_decision_receipt(receipt, business)
            except ValueError as error:
                lifecycle.reject(semantic_violation(error))
        elif stage == "visual":
            try:
                report = asdict(validate_visual_form_receipt(receipt, business))
            except ValueError as error:
                lifecycle.reject(semantic_violation(error))
        elif stage in ("narrative", "narrative_context"):
            try:
                report = narrative.validate_receipt(receipt, business)
            except ValueError as error:
                lifecycle.reject(semantic_violation(error))
        elif stage == "series":
            try:
                report = series.validate(receipt, business)
            except ValueError as error:
                lifecycle.reject(semantic_violation(error))
        elif stage == "production":
            try:
                report = asdict(validate_production_receipt(receipt, business))
            except ValueError as error:
                lifecycle.reject(semantic_violation(error))
        else:
            raise ValueError(f"Unsupported stage: {stage}")
        if not receipt_recorded:
            _record_agent_receipt(
                store, run_id=run["runId"], stage=stage, item_id=item_id,
                input_sha256=item["inputSha256"], receipt=receipt,
                timing=envelope.get("timing"),
            )
        if (
            stage == "identity"
            and receipt.get("decision") == "INSUFFICIENT"
            and int(business.get("attemptOrdinal", 0)) == 0
            and bool(business.get("productionImpact"))
        ):
            prepared = _checkpoint_payload(store, run["runId"], "identity-prepared")
            components = (
                prepared.get("identityComponents", [])
                if isinstance(prepared, dict) else []
            )
            parent_id = str(business.get("parentComponentId") or "")
            parent = next((
                row for row in components
                if isinstance(row, dict) and row.get("componentId") == parent_id
            ), None)
            if parent is None:
                raise ValueError(f"Identity decision parent component is missing: {parent_id}")
            followups = build_identity_decision_items(
                parent,
                store=store,
                attempt_ordinal=1,
                root_decision_id=str(business["rootDecisionId"]),
            )
            if len(followups) != 1:
                raise ValueError("Identity targeted evidence expansion is not unique")
            followup = followups[0]
            followup.payload["runtimeFingerprint"] = business.get("runtimeFingerprint")
            followup.payload["cacheKey"] = _sha256({
                "engineVersion": ENGINE_VERSION,
                "decisionInputSha256": followup.payload["inputSha256"],
                "runtime": business.get("runtimeFingerprint"),
            })
            followup_descriptor = _put_stage_item(
                store,
                run_id=run["runId"],
                stage="identity",
                item_id=followup.decision_id,
                prompt=build_identity_decision_prompt(followup.payload),
                payload=followup.payload,
                needs_agent=True,
            )
            cache_path = paths.root / "runtime" / "identity-decision-cache.json"
            cache_entries = (_safe_json_file(cache_path) or {}).get("entries", {})
            cached_followup = (
                cache_entries.get(followup.payload["cacheKey"])
                if isinstance(cache_entries, dict) else None
            )
            if (
                isinstance(cached_followup, dict)
                and isinstance(cached_followup.get("receipt"), dict)
                and cached_followup["receipt"].get("decision") in {"SAME", "DIFFERENT"}
            ):
                cached_receipt = {
                    **cached_followup["receipt"],
                    "decisionId": followup.decision_id,
                }
                validate_identity_decision_receipt(cached_receipt, followup.payload)
                _record_agent_receipt(
                    store,
                    run_id=run["runId"], stage="identity",
                    item_id=followup.decision_id,
                    input_sha256=followup_descriptor["inputSha256"],
                    receipt=cached_receipt,
                    timing={"agentSeconds": 0, "cacheReused": True},
                )
                report = {**report, "targetedEvidenceCacheReused": True}
            report = {**report, "targetedEvidenceDecisionId": followup.decision_id}
        lifecycle.accept()
        if stage == "identity" and isinstance(business.get("cacheKey"), str):
            cache_path = paths.root / "runtime" / "identity-decision-cache.json"
            cache_document = _safe_json_file(cache_path) or {}
            entries = cache_document.get("entries", {})
            if not isinstance(entries, dict):
                entries = {}
            entries[business["cacheKey"]] = {
                "receipt": {
                    key: receipt[key]
                    for key in ("decisionId", "decision", "evidenceBlockIds", "reasonCode")
                },
                "engineVersion": ENGINE_VERSION,
                "runtimeFingerprint": business.get("runtimeFingerprint"),
                "updatedAt": _utc_now(),
            }
            # Deterministic bounded retention prevents an unbounded project file.
            if len(entries) > 10_000:
                entries = dict(sorted(
                    entries.items(),
                    key=lambda row: str(row[1].get("updatedAt", "")),
                    reverse=True,
                )[:10_000])
            _atomic_json(cache_path, {
                "schemaVersion": 1,
                "entries": entries,
            })
        if stage == "observation":
            packet = next(
                candidate for candidate in compilation.packets
                if candidate.packet_id == item_id
            )
            episode_packet_ids = [
                candidate.packet_id for candidate in compilation.packets
                if candidate.episode == packet.episode
            ]
            placeholders = ", ".join("?" for _ in episode_packet_ids)
            committed_count = int(store.connection.execute(
                "SELECT count(*) FROM stage_items "
                "WHERE run_id = ? AND stage = 'observation' AND status = 'COMMITTED' "
                f"AND item_id IN ({placeholders})",
                [run["runId"], *episode_packet_ids],
            ).fetchone()[0])
            if committed_count == len(episode_packet_ids):
                # Persist reading progress only at the semantic episode
                # boundary.  Raw receipts remain durable per item, while an
                # incomplete episode never causes repeated manifest fsyncs.
                output = formal_output_paths(project)
                existing_progress = _safe_json_file(output.reading_progress) or {}
                completed_episodes = sorted({
                    int(value)
                    for value in existing_progress.get("completedEpisodes", [])
                    if isinstance(value, int) and value > 0
                } | {packet.episode})
                _write_compatibility_prepare(
                    project, compilation, run,
                    completed_episodes=completed_episodes,
                )
                _write_candidate_asset_counts(project, run, store, "observation")
        return {"ok": True, "stage": stage, "itemId": item_id, "report": report}
    finally:
        store.close()


def advance_stage(
    project_root: str | Path,
    stage: str,
    *,
    skills_root: str | Path | None = None,
    current_opener: CurrentOpener | None = None,
    runtime_identity: dict[str, Any] | None = None,
) -> dict[str, Any]:
    _, _, run, paths, store = _acquire_current(
        project_root, skills_root=skills_root, current_opener=current_opener,
    )
    run_id = run["runId"]
    try:
        prepared_key = {
            "exclusion": "exclusion",
            "identity": "identity-prepared",
            "visual": "visual-prepared",
            "production": "production-prepared",
            "narrative": "narrative-prepared",
            "narrative_context": "narrative-context-prepared",
            "series": "series-prepared",
        }.get(stage)
        existing_items = _stage_items(store, run_id, stage)
        if existing_items or (prepared_key and _has_checkpoint(store, run_id, prepared_key)):
            return {
                "ok": True, "runId": run_id, "stage": stage,
                "resumed": True,
                "items": _stage_descriptors(existing_items),
            }
        if stage == "exclusion":
            _assert_stage_complete(store, run_id, "observation")
            batch = build_exclusion_audit_batch(store)
            receipt = build_local_exclusion_receipt(batch)
            validation = validate_exclusion_audit_receipt(receipt, batch)
            promotions = apply_exclusion_promotions(store, receipt=receipt, batch=batch)
            recovery_packets = sorted({
                str(row[0]) for row in store.connection.execute(
                    "SELECT DISTINCT packet_id FROM local_subjects WHERE packet_id LIKE 'RECOVERY:%'"
                ).fetchall()
            })
            pair_reports = [
                asdict(compute_incremental_pair_features(store, packet_id=packet_id))
                for packet_id in recovery_packets
            ]
            descriptors = []
            _checkpoint(store, run_id, "exclusion", {
                "mode": "LOCAL", "validation": asdict(validation),
                "promotions": promotions, "pairs": pair_reports,
            })
        elif stage == "identity":
            _assert_stage_complete(store, run_id, "exclusion")
            descriptors = prepare_identity_stage(
                store,
                run_id=run_id,
                paths=paths,
                runtime_identity=runtime_identity,
                engine_version=ENGINE_VERSION,
                pair_input_version=PAIR_INPUT_VERSION,
                checkpoint=_checkpoint,
                safe_json_file=_safe_json_file,
                atomic_json=_atomic_json,
                record_agent_receipt=_record_agent_receipt,
            )
        elif stage == "visual":
            if not _has_checkpoint(store, run_id, "identity-materialized"):
                raise ValueError("Identity has not been materialized")
            cases, report = build_visual_cases(
                store, entity_run_id=f"{run_id}:{ENTITY_RUN_SUFFIX}",
            )
            rows = [
                (case["caseId"], "LOCAL_VISUAL_STATE_MACHINE", case, False)
                for case in cases
            ]
            descriptors = _prepare_stage_items(store, run_id, stage, rows)
            _checkpoint(store, run_id, "visual-prepared", asdict(report))
        elif stage == "narrative":
            if not _has_checkpoint(store, run_id, "visual-materialized"):
                raise ValueError("Visual forms have not been materialized")
            descriptors = narrative.prepare_items(store, run_id, f"{run_id}:{ENTITY_RUN_SUFFIX}", f"{run_id}:{FORM_RUN_SUFFIX}")
            _checkpoint(store, run_id, "narrative-prepared", {"items": len(descriptors)})
        elif stage == "narrative_context":
            _assert_stage_complete(store, run_id, "narrative")
            descriptors = narrative.prepare_context_items(store, run_id)
            _checkpoint(store, run_id, "narrative-context-prepared", {"items": len(descriptors)})
        elif stage == "series":
            if not _has_checkpoint(store, run_id, "production-materialized"):
                raise ValueError("Production has not been materialized")
            snapshot = _checkpoint_payload(store, run_id, "series-snapshot")
            if snapshot is None:
                snapshot = series.freeze(project_root)
                _checkpoint(store, run_id, "series-snapshot", snapshot)
            descriptors = []
            if snapshot.get("enabled"):
                from .formal_publisher import _publication_rows
                descriptors = series.prepare(store, run_id, snapshot, _publication_rows(
                    store, entity_run_id=f"{run_id}:{ENTITY_RUN_SUFFIX}",
                    form_run_id=f"{run_id}:{FORM_RUN_SUFFIX}",
                    production_run_id=f"{run_id}:{PRODUCTION_RUN_SUFFIX}"))
            _checkpoint(store, run_id, "series-prepared", {"items": len(descriptors)})
        elif stage == "production":
            if not _has_checkpoint(store, run_id, "visual-materialized"):
                raise ValueError("Visual forms have not been materialized")
            batches = build_production_batches(
                store,
                entity_run_id=f"{run_id}:{ENTITY_RUN_SUFFIX}",
                form_run_id=f"{run_id}:{FORM_RUN_SUFFIX}",
                # Production is now local; token-budget batching is an Agent
                # concern and would prevent cross-component suppression.
                max_estimated_tokens=1_000_000_000,
            )
            rows = [
                (batch["batchId"], "LOCAL_PRODUCTION_ROUTER", batch, False)
                for batch in batches
            ]
            descriptors = _prepare_stage_items(store, run_id, stage, rows)
            _checkpoint(store, run_id, "production-prepared", {
                "batchCount": len(batches),
                "entityCount": sum(len(batch["entityIds"]) for batch in batches),
            })
        else:
            raise ValueError(f"Unsupported advance stage: {stage}")
        return {
            "ok": True, "runId": run_id, "stage": stage,
            "resumed": False,
            "items": _stage_descriptors(_stage_items(store, run_id, stage)),
        }
    finally:
        store.close()


def materialize_stage(
    project_root: str | Path,
    stage: str,
    *,
    skills_root: str | Path | None = None,
    current_opener: CurrentOpener | None = None,
) -> dict[str, Any]:
    _, _, run, _, store = _acquire_current(
        project_root, skills_root=skills_root, current_opener=current_opener,
    )
    run_id = run["runId"]
    try:
        _assert_stage_complete(store, run_id, stage)
        checkpoint = {
            "identity": "identity-materialized",
            "visual": "visual-materialized",
            "production": "production-materialized",
            "narrative": "narrative-materialized",
            "series": "series-materialized",
        }.get(stage)
        if checkpoint is None:
            raise ValueError(f"Unsupported materialization stage: {stage}")
        prior = _checkpoint_payload(store, run_id, checkpoint)
        if isinstance(prior, dict) and stage != "narrative":
            if stage not in ("narrative", "series"):
                _write_candidate_asset_counts(project_root, run, store, stage)
            return {
                "ok": True, "runId": run_id, "stage": stage,
                "resumed": True, **prior,
            }
        items = _items_with_receipts(store, run_id, stage)
        if stage == "identity":
            prepared = _checkpoint_payload(store, run_id, "identity-prepared")
            result = materialize_identity_stage(
                store,
                run_id=run_id,
                prepared=prepared,
                items=items,
                entity_run_id=f"{run_id}:{ENTITY_RUN_SUFFIX}",
                pair_model_version=PAIR_MODEL_VERSION,
                pair_input_version=PAIR_INPUT_VERSION,
            )
        elif stage == "visual":
            cases = {
                str(item["payload"]["businessPayload"]["caseId"]):
                    item["payload"]["businessPayload"]
                for item in items
            }
            adjudications = {
                case_id: build_local_visual_receipt(case)
                for case_id, case in cases.items()
            }
            forms, report = materialize_forms(
                store, entity_run_id=f"{run_id}:{ENTITY_RUN_SUFFIX}",
                case_payloads=cases,
                adjudication_payloads=adjudications,
                run_id=f"{run_id}:{FORM_RUN_SUFFIX}",
            )
            result = {"report": asdict(report), "formCount": len(forms)}
        elif stage == "narrative":
            _assert_stage_complete(store, run_id, "narrative_context")
            result = narrative.materialize(store, run_id)
        elif stage == "series":
            snapshot = _checkpoint_payload(store, run_id, "series-snapshot")
            result = series.materialize(store, run_id, snapshot) if snapshot.get("enabled") else {}
        elif stage == "production":
            batches = {
                str(item["payload"]["businessPayload"]["batchId"]):
                    item["payload"]["businessPayload"]
                for item in items
            }
            receipts = {
                batch_id: build_local_production_receipt(batch)
                for batch_id, batch in batches.items()
            }
            assets, report = materialize_production_assets(
                store, entity_run_id=f"{run_id}:{ENTITY_RUN_SUFFIX}",
                form_run_id=f"{run_id}:{FORM_RUN_SUFFIX}",
                batch_payloads=batches,
                receipt_payloads=receipts,
                run_id=f"{run_id}:{PRODUCTION_RUN_SUFFIX}",
            )
            result = {"report": asdict(report), "assetCount": len(assets)}
        _checkpoint(store, run_id, checkpoint, result)
        if stage not in ("narrative", "series"):
            _write_candidate_asset_counts(project_root, run, store, stage)
        return {
            "ok": True, "runId": run_id, "stage": stage,
            "resumed": False, **result,
        }
    finally:
        store.close()


def retry_narrative(project_root, *, skills_root=None, current_opener=None):
    _, _, run, _, store = _acquire_current(project_root, skills_root=skills_root, current_opener=current_opener)
    try:
        narrative.prepare_retry_items(store, run["runId"])
        return {"ok": True, "runId": run["runId"], "sourceFingerprint": run["sourceSha256"]}
    finally:
        store.close()


def narrative_results(project_root, *, skills_root=None, current_opener=None):
    project, compilation, run, paths, store = _acquire_current(project_root, skills_root=skills_root, current_opener=current_opener)
    try:
        run_id = run["runId"]
        _assert_stage_complete(store, run_id, "narrative_context")
        narrative.materialize(store, run_id)
        output = formal_output_paths(project)
        catalog = _safe_json_file(output.root / "narrative" / "current.json")
        if not catalog or catalog.get("engineRunId") != run_id or catalog.get("sourceFingerprint") != run["sourceSha256"]:
            raise ValueError("Narrative retry is not bound to the currently published engine run")
        for asset in catalog["assets"].values():
            importance = narrative.importance_for_form(store, run_id, asset["formId"])
            if importance:
                asset["importance"] = importance
                raw = store.connection.execute("SELECT payload FROM narrative_assessments WHERE run_id=? AND form_id=?", [run_id, asset["formId"]]).fetchone()[0]
                asset["evidenceIds"] = json.loads(raw)["evidenceIds"] if isinstance(raw, str) else raw["evidenceIds"]
        catalog["inputHash"] = _sha256(catalog["assets"])
        values = [json.loads(row[0]) if isinstance(row[0], str) else row[0] for row in store.connection.execute(
            "SELECT payload FROM narrative_assessments WHERE run_id=?", [run_id]).fetchall()]
        catalog["failures"] = [{"message": value["reason"]} for value in values if value["status"] == "failed"]
        catalog["links"] = [link for value in values for link in value["links"]]
        return {"ok": True, "catalog": catalog}
    finally:
        store.close()


def publish_project(
    project_root: str | Path,
    *,
    skills_root: str | Path | None = None,
    shadow: bool = False,
    current_opener: CurrentOpener | None = None,
) -> dict[str, Any]:
    if not isinstance(shadow, bool):
        raise TypeError("shadow must be a boolean")
    project, compilation, run, paths, store = _acquire_current(
        project_root, skills_root=skills_root, current_opener=current_opener,
    )
    run_id = run["runId"]
    try:
        if not _has_checkpoint(store, run_id, "production-materialized"):
            raise ValueError("Production has not been materialized")
        migration = _safe_json_file(project / ".ka/state/series/migration.json") or {}
        migrated_publication = migration.get("complete") and store.meta().get("published_run_id") == run_id
        if series.settings_for(project) and not migrated_publication and not _has_checkpoint(store, run_id, "series-materialized"):
            raise ValueError("Cross-season decisions have not been materialized")
        if not shadow:
            existing_publisher = store.meta().get("published_run_id")
            artifacts = _downstream_artifacts(project)
            published_checkpoint = store.connection.execute(
                "SELECT payload FROM run_checkpoints WHERE run_id = ? AND checkpoint_key = 'published'",
                [run_id],
            ).fetchone()
            if artifacts and existing_publisher == run_id and published_checkpoint:
                prior = (
                    json.loads(published_checkpoint[0])
                    if isinstance(published_checkpoint[0], str)
                    else published_checkpoint[0]
                )
                # Recovery may arrive after the durable publication/checkpoint
                # but before active-run.json was switched. Downstream work
                # prevents a safe rewrite, yet restoring the pointer to the
                # already published run completes that transaction.
                if paths.run != paths.root / "state" / "run.json":
                    set_active_run(project, run_id)
                if isinstance(prior.get("assets"), dict):
                    write_formal_projection(project, run, prior["assets"])
                return {"ok": True, "runId": run_id, "reused": True, **prior}
            if artifacts:
                raise ValueError(
                    "Existing visual specifications, workbook or image state blocks cumulative overwrite: "
                    + ", ".join(artifacts[:10])
                )
        cases, review_report = build_review_cases(
            store,
            entity_run_id=f"{run_id}:{ENTITY_RUN_SUFFIX}",
            form_run_id=f"{run_id}:{FORM_RUN_SUFFIX}",
            engine_run_id=run_id,
            review_target=REVIEW_TARGET,
            review_limit=REVIEW_LIMIT,
        )
        quality_flags = [
            "REVIEW_BUDGET_EXCEEDED"
        ] if review_report.budget_exceeded else []
        workflow_status = "WAITING_FOR_REVIEW" if cases else "COMPLETED"
        _atomic_json(paths.review_cases, {
            "schemaVersion": 2,
            "runId": run_id,
            "generatedAt": _utc_now(),
            "status": workflow_status,
            "qualityFlags": quality_flags,
            "reviewBudget": {
                "target": REVIEW_TARGET,
                "limit": REVIEW_LIMIT,
                "actual": len(cases),
                "excess": review_report.excess_count,
                "budgetExceeded": review_report.budget_exceeded,
            },
            "cases": cases,
        })
        if not paths.review_decisions.exists():
            _atomic_json(paths.review_decisions, {"schemaVersion": 1, "runId": run_id, "decisions": []})
        output = formal_output_paths(project)
        previous_history = _safe_json_file(output.asset_id_history)
        bundle = build_formal_publication(
            store, compilation,
            entity_run_id=f"{run_id}:{ENTITY_RUN_SUFFIX}",
            form_run_id=f"{run_id}:{FORM_RUN_SUFFIX}",
            production_run_id=f"{run_id}:{PRODUCTION_RUN_SUFFIX}",
            review_cases=cases,
            previous_history=previous_history,
            series_decisions=_checkpoint_payload(store, run_id, "series-materialized"),
        )
        series_pending = len((bundle.series_usage or {}).get("pending", []))
        if series_pending:
            workflow_status = "WAITING_FOR_REVIEW"
        # Preserve a complete run-local candidate before touching the public
        # compatibility projection.  The active pointer is moved only after
        # both the public write and the published checkpoint succeed.
        _atomic_json(paths.publication / "bundle.json", asdict(bundle))
        run_local = write_formal_publication(
            project, bundle, output_root=paths.publication,
        )
        if shadow:
            summary = {
                "review": asdict(review_report),
                "status": workflow_status,
                "qualityFlags": quality_flags,
                "assets": {key: len(value) for key, value in bundle.cumulative.items()},
                "episodes": len(bundle.episode_results),
                "pending": len(bundle.pending_records) + series_pending,
                "formalRoot": str(run_local.root),
                "shadow": True,
            }
            # This checkpoint is deliberately distinct from ``published``.
            # It never updates published_run_id, the compatibility projection,
            # or active-run.json, so a shadow candidate cannot become public by
            # recovery side effect.
            _checkpoint(store, run_id, "shadow-published", summary)
            _write_candidate_asset_counts(project, run, store, "production")
            return {"ok": True, "runId": run_id, **summary}
        written = write_formal_publication(project, bundle)
        summary = {
            "review": asdict(review_report),
            "status": workflow_status,
            "qualityFlags": quality_flags,
            "assets": {key: len(value) for key, value in bundle.cumulative.items()},
            "episodes": len(bundle.episode_results),
            "pending": len(bundle.pending_records) + series_pending,
            "formalRoot": str(written.root),
        }
        _write_compatibility_prepare(
            project, compilation, run,
            completed_episodes=[episode.episode for episode in compilation.document.episodes],
            status="complete",
        )
        # The database seal is one transaction: recovery must never observe a
        # published_run_id without the matching checkpoint (or vice versa).
        # All filesystem projections are durable before this commit.
        store.connection.execute("BEGIN TRANSACTION")
        try:
            store.connection.execute(
                "INSERT INTO engine_meta(key, value) VALUES ('published_run_id', ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                [_canonical_json(run_id)],
            )
            _checkpoint(store, run_id, "published", summary)
            store.connection.execute("COMMIT")
        except Exception:
            store.connection.execute("ROLLBACK")
            raise
        if paths.run != paths.root / "state" / "run.json":
            set_active_run(project, run_id)
        write_formal_projection(project, run, summary["assets"])
        return {"ok": True, "runId": run_id, **summary}
    finally:
        store.close()


def republish_review_decisions(
    project_root: str | Path,
    review_decisions: dict[str, str],
    *,
    skills_root: str | Path | None = None,
) -> dict[str, Any]:
    """Atomically project controlled human choices after every case is resolved."""

    project, compilation, run, paths, store = _open_current(
        project_root, skills_root=skills_root
    )
    run_id = run["runId"]
    try:
        artifacts = _downstream_artifacts(project)
        if artifacts:
            raise ValueError(
                "Existing visual specifications, workbook or image state blocks review finalization: "
                + ", ".join(artifacts[:10])
            )
        case_document = _safe_json_file(paths.review_cases)
        cases = case_document.get("cases", []) if isinstance(case_document, dict) else []
        case_ids = {str(case.get("reviewCaseId") or "") for case in cases}
        if set(review_decisions) != case_ids:
            missing = sorted(case_ids - set(review_decisions))
            unknown = sorted(set(review_decisions) - case_ids)
            raise ValueError(f"Review decisions do not cover cases; missing={missing}, unknown={unknown}")
        for case in cases:
            case_id = str(case["reviewCaseId"])
            allowed = {
                str(option.get("caseOptionId") or "")
                for option in case.get("options", []) if isinstance(option, dict)
            }
            choice = review_decisions[case_id]
            if choice not in allowed:
                raise ValueError(f"Review case is not finalizable: {case_id}:{choice}")
        output = formal_output_paths(project)
        bundle = build_formal_publication(
            store, compilation,
            entity_run_id=f"{run_id}:{ENTITY_RUN_SUFFIX}",
            form_run_id=f"{run_id}:{FORM_RUN_SUFFIX}",
            production_run_id=f"{run_id}:{PRODUCTION_RUN_SUFFIX}",
            review_cases=cases,
            review_decisions=review_decisions,
            previous_history=_safe_json_file(output.asset_id_history),
            series_decisions=_checkpoint_payload(store, run_id, "series-materialized"),
        )
        deferred_count = sum(choice == "defer" for choice in review_decisions.values())
        if len(bundle.pending_records) != deferred_count:
            raise ValueError(
                "Finalized review projection contains records not explicitly kept unresolved"
            )
        written = write_formal_publication(project, bundle)
        summary = {
            "appliedCount": len(review_decisions),
            "renumberedCount": sum(len(value) for value in bundle.cumulative.values()),
            "assets": {key: len(value) for key, value in bundle.cumulative.items()},
            "formalRoot": str(written.root),
            "deferredCount": deferred_count,
            "status": "WAITING_FOR_REVIEW" if (bundle.series_usage or {}).get("pending") else "COMPLETED",
            "qualityFlags": (["UNRESOLVED_ASSETS_WITHHELD"] if deferred_count else []),
        }
        if bundle.series_usage:
            _checkpoint(store, run_id, "series-materialized", {
                "snapshot": bundle.series_usage["review"]["snapshot"],
                "mappings": bundle.series_usage["decisions"],
                "reviewForms": bundle.series_usage["review"]["forms"],
            })
        if isinstance(case_document, dict):
            _atomic_json(paths.review_cases, {
                **case_document,
                "status": "COMPLETED",
                "finalizedAt": _utc_now(),
                "deferredCount": deferred_count,
                "qualityFlags": sorted(set([
                    *case_document.get("qualityFlags", []),
                    *summary["qualityFlags"],
                ])),
            })
        _checkpoint(store, run_id, "review-finalized", summary)
        write_formal_projection(project, run, summary["assets"])
        return {"ok": True, "runId": run_id, "finalized": True, **summary}
    finally:
        store.close()


def engine_status(
    project_root: str | Path,
    *,
    skills_root: str | Path | None = None,
    current_opener: CurrentOpener | None = None,
) -> dict[str, Any]:
    project, _, run, paths, store = _acquire_current(
        project_root, skills_root=skills_root, current_opener=current_opener,
    )
    try:
        stages = {}
        for stage in ("observation", "exclusion", "identity", "visual", "narrative", "narrative_context", "production", "series"):
            rows = store.connection.execute(
                "SELECT status, count(*) FROM stage_items WHERE run_id = ? AND stage = ? "
                "GROUP BY status", [run["runId"], stage]
            ).fetchall()
            stages[stage] = {str(status): int(count) for status, count in rows}
        checkpoints = [
            row[0] for row in store.connection.execute(
                "SELECT checkpoint_key FROM run_checkpoints WHERE run_id = ? ORDER BY checkpoint_key",
                [run["runId"]],
            ).fetchall()
        ]
        timings = {
            str(row[0]): {
                "agentSeconds": float(row[1] or 0),
                "inputTokens": int(row[2]) if row[2] is not None else None,
                "cachedInputTokens": int(row[3]) if row[3] is not None else None,
                "cacheWriteInputTokens": int(row[4]) if row[4] is not None else None,
                "outputTokens": int(row[5]) if row[5] is not None else None,
                "reasoningOutputTokens": int(row[6]) if row[6] is not None else None,
                "retries": int(row[7] or 0),
            }
            for row in store.connection.execute(
                "SELECT stage, sum(agent_seconds), sum(input_tokens), "
                "sum(cached_input_tokens), sum(cache_write_input_tokens), "
                "sum(output_tokens), sum(reasoning_output_tokens), sum(retry_count) "
                "FROM stage_events WHERE run_id = ? GROUP BY stage",
                [run["runId"]],
            ).fetchall()
        }
        attribution = _safe_json_file(paths.run_root / "identity-input-attribution.json") or {}
        review_document = _safe_json_file(paths.review_cases) or {}
        review_decisions_document = _safe_json_file(paths.review_decisions) or {}
        review_budget = review_document.get("reviewBudget", {})
        workflow_status = (
            str(review_document.get("status"))
            if review_document.get("status") in {"WAITING_FOR_REVIEW", "COMPLETED"}
            else "RUNNING"
        )
        series_usage = _safe_json_file(project / "cache/screenplay/series-usage.json") or {}
        if series_usage.get("pending"):
            workflow_status = "WAITING_FOR_REVIEW"
        review_started_at = review_document.get("generatedAt")
        review_finished_at = review_document.get("finalizedAt")
        human_elapsed_seconds = 0.0
        if isinstance(review_started_at, str):
            decision_times = [
                row.get("resolvedAt")
                for row in review_decisions_document.get("decisions", [])
                if isinstance(row, dict) and isinstance(row.get("resolvedAt"), str)
            ]
            end_value = review_finished_at or (max(decision_times) if decision_times else None)
            if isinstance(end_value, str):
                try:
                    human_elapsed_seconds = max(0.0, (
                        datetime.fromisoformat(end_value.replace("Z", "+00:00"))
                        - datetime.fromisoformat(review_started_at.replace("Z", "+00:00"))
                    ).total_seconds())
                except ValueError:
                    human_elapsed_seconds = 0.0
        automatic_elapsed_seconds = 0.0
        automatic_end_at = review_started_at or _utc_now()
        try:
            automatic_elapsed_seconds = max(0.0, (
                datetime.fromisoformat(str(automatic_end_at).replace("Z", "+00:00"))
                - datetime.fromisoformat(str(run["createdAt"]).replace("Z", "+00:00"))
            ).total_seconds())
        except (KeyError, ValueError):
            automatic_elapsed_seconds = 0.0
        identity_attempts = store.connection.execute(
            "SELECT state, count(*) FROM agent_receipt_attempts "
            "WHERE run_id = ? AND stage = 'identity' GROUP BY state",
            [run["runId"]],
        ).fetchall()
        identity_attempt_counts = {
            str(state): int(count) for state, count in identity_attempts
        }
        identity_failed = int(store.connection.execute(
            """
            SELECT count(*) FROM (
              SELECT state, row_number() OVER (
                PARTITION BY item_id, attempt_group_id
                ORDER BY repair_ordinal DESC
              ) AS ordinal
              FROM agent_receipt_attempts
              WHERE run_id = ? AND stage = 'identity'
            ) WHERE ordinal = 1 AND state = 'rejected'
            """,
            [run["runId"]],
        ).fetchone()[0])
        identity_cache_reused = sum(
            bool((json.loads(raw) if isinstance(raw, str) else (raw or {})).get("cacheReused"))
            for (raw,) in store.connection.execute(
                "SELECT details FROM stage_events WHERE run_id = ? AND stage = 'identity'",
                [run["runId"]],
            ).fetchall()
        )
        return {
            "ok": True, "runId": run["runId"], "stages": stages,
            "checkpoints": checkpoints, "timings": timings,
            "status": workflow_status,
            "automaticElapsedSeconds": automatic_elapsed_seconds,
            "qualityFlags": list(review_document.get("qualityFlags", [])),
            "identity": {
                "pairTotal": int(attribution.get("pairs", {}).get("total", 0)),
                "supernodeCount": int(attribution.get("components", {}).get("supernodeCount", 0)),
                "localPairSeconds": float(attribution.get("pairs", {}).get("localSeconds", 0)),
                "ambiguousDecisionCount": int(attribution.get("decisions", {}).get("supernodePairCount", 0)),
                "agentNewCalls": int(identity_attempt_counts.get("accepted", 0)),
                "cacheReused": identity_cache_reused,
                "targetedEvidence": int(store.connection.execute(
                    "SELECT count(*) FROM stage_items WHERE run_id = ? AND stage = 'identity' "
                    "AND item_id LIKE '%:E1'", [run["runId"]],
                ).fetchone()[0]),
                "failed": identity_failed,
                "validationRejected": int(identity_attempt_counts.get("rejected", 0)),
                "promptBytes": attribution.get("decisions", {}).get("promptBytes", {}),
                "agentSeconds": float(timings.get("identity", {}).get("agentSeconds", 0)),
            },
            "review": {
                "target": int(review_budget.get("target", REVIEW_TARGET)),
                "limit": int(review_budget.get("limit", REVIEW_LIMIT)),
                "actual": int(review_budget.get("actual", 0)),
                "excess": int(review_budget.get("excess", 0)),
                "budgetExceeded": bool(review_budget.get("budgetExceeded", False)),
                "humanElapsedSeconds": human_elapsed_seconds,
            },
            "observationInputViewVersion": run["observationInputViewVersion"],
            "observationWireVersion": run["observationWireVersion"],
            "clauseEvidenceVersion": run["clauseEvidenceVersion"],
            "semanticSchemaVersion": run["semanticSchemaVersion"],
            "semanticResolverVersion": run["semanticResolverVersion"],
        }
    finally:
        store.close()


__all__ = [
    "ENGINE_VERSION", "advance_stage", "commit_stage_item", "engine_status",
    "list_stage_items", "materialize_stage", "prepare_project",
    "publish_project", "read_stage_item", "read_stage_inputs",
    "republish_review_decisions",
]
