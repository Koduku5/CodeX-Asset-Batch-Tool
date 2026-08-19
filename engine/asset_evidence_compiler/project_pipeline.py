from __future__ import annotations

import hashlib
import json
import os
import tempfile
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

from jsonschema import Draft202012Validator
import pandas as pd

from .adjudication_prompt import build_adjudication_prompt
from .adjudication_validation import (
    preserve_continuity_ambiguities,
    validate_adjudication_receipt,
)
from .cache_layout import AssetEnginePaths, initialize_asset_engine_layout
from .component_builder import build_resolution_components, component_requires_agent
from .entity_materialization import materialize_entities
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
from .local_decisions import (
    build_local_exclusion_receipt,
    build_local_production_receipt,
    build_local_visual_receipt,
)
from .observation_delta_v2 import observation_delta_v2_schema, rehydrate_delta_v2_receipt
from .observation_delta_v2_prompt import build_observation_delta_v2_prompt
from .observation_input import OBSERVATION_INPUT_VIEW_VERSION
from .production_decision import (
    build_production_batches,
    validate_production_receipt,
)
from .production_materialization import materialize_production_assets
from .project_compiler import ProjectCompilation, compile_project
from .review_cases import build_review_cases
from .rule_snapshot import snapshot_rule_sources
from .scoring import LOCAL_PAIR_MODEL_VERSION, score_all_pairs
from .store import EvidenceStore
from .visual_case_builder import build_visual_cases
from .visual_form_validation import validate_visual_form_receipt


ENGINE_VERSION = "asset-engine-v1-wire-v2-local-post-v11"
PAIR_MODEL_VERSION = LOCAL_PAIR_MODEL_VERSION
PAIR_INPUT_VERSION = "aec-pair-v1"
ENTITY_RUN_SUFFIX = "identity"
FORM_RUN_SUFFIX = "visual-form"
PRODUCTION_RUN_SUFFIX = "production"
_TERMINAL_PAIR_STATES = {"SAME", "DIFFERENT", "RELATED", "HUMAN"}
_SCHEMAS = {
    "observation": "observation-delta-v2-receipt.schema.json",
    "exclusion": "exclusion-audit-receipt.schema.json",
    "identity": "adjudication-receipt.schema.json",
    "visual": "visual-form-receipt.schema.json",
    "production": "production-decision-receipt.schema.json",
}
_SDK_UNSUPPORTED_SCHEMA_KEYWORDS = {
    "minLength", "maxLength", "minItems", "maxItems",
    "minimum", "maximum", "uniqueItems",
}


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _canonical_json(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _sha256(value: object) -> str:
    return hashlib.sha256(_canonical_json(value).encode("utf-8")).hexdigest()


def _read_schema(stage: str) -> dict[str, Any]:
    return json.loads(
        Path(__file__).with_name(_SCHEMAS[stage]).read_text(encoding="utf-8")
    )


def _sdk_output_schema(value: Any) -> Any:
    """Make the engine-owned SDK projection explicit and fingerprinted.

    The Node worker receives this already-compatible projection and never
    applies the legacy shared schema adapter to asset-engine receipts. Local
    validation still receives the complete contract below.
    """

    if isinstance(value, list):
        return [_sdk_output_schema(item) for item in value]
    if not isinstance(value, dict):
        return value
    return {
        key: _sdk_output_schema(child)
        for key, child in value.items()
        if key not in _SDK_UNSUPPORTED_SCHEMA_KEYWORDS
    }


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


def _clear_internal_database(paths: AssetEnginePaths) -> None:
    targets = [
        paths.database,
        Path(str(paths.database) + ".wal"),
        paths.fts,
        Path(str(paths.fts) + "-wal"),
        Path(str(paths.fts) + "-shm"),
        paths.review_cases,
        paths.review_decisions,
        paths.timings,
        paths.pause,
    ]
    for target in targets:
        if target.is_symlink():
            raise ValueError(f"Unsafe engine state path: {target}")
        if target.exists():
            if not target.is_file():
                raise ValueError(f"Engine state path is not a file: {target}")
            target.unlink()


def _ensure_public_layout(project_root: Path) -> None:
    cache_root = project_root / "cache"
    screenplay_root = cache_root / "screenplay"
    marker = cache_root / ".layout.json"
    if cache_root.is_symlink() or screenplay_root.is_symlink() or marker.is_symlink():
        raise ValueError("Project Cache layout cannot contain symlinks")
    cache_root.mkdir(parents=True, exist_ok=True)
    expected_marker = {"version": 3, "owner": "ka-project-storage"}
    if marker.exists():
        if json.loads(marker.read_text(encoding="utf-8-sig")) != expected_marker:
            raise ValueError("Project Cache layout version is unsupported")
    else:
        if screenplay_root.exists() and any(screenplay_root.iterdir()):
            raise ValueError("Unmarked screenplay Cache contains existing data")
        _atomic_json(marker, expected_marker)
    for relative in (
        ("元数据",), ("单集正式结果",), ("累计记录",), ("待确认",),
        ("身份消解", "账本"), ("统计",), ("世界观",), ("视觉规格",),
        ("出图",), ("出图", "配置"), ("出图", "批量重绘"),
        ("出图", "内置出图"), ("交付",), (".runtime", "locks"),
        (".runtime", "transactions"), (".runtime", "staging"),
        (".runtime", "staging", "visual-specs"),
        (".runtime", "staging", "prompt-branch-classification"),
    ):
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
    return project, compilation, stored, paths, store


def _stage_payload(
    stage: str,
    item_id: str,
    prompt: str,
    payload: dict[str, Any],
    *,
    output_schema: dict[str, Any] | None = None,
) -> dict[str, Any]:
    local_schema = output_schema if output_schema is not None else _read_schema(stage)
    return {
        "stage": stage,
        "itemId": item_id,
        "prompt": prompt,
        "outputSchema": local_schema,
        "sdkOutputSchema": _sdk_output_schema(local_schema),
        "businessPayload": payload,
    }


def _put_stage_item(
    store: EvidenceStore,
    *,
    run_id: str,
    stage: str,
    item_id: str,
    prompt: str,
    payload: dict[str, Any],
    needs_agent: bool = True,
    output_schema: dict[str, Any] | None = None,
    refresh_pending_input: bool = False,
) -> dict[str, Any]:
    model_input = _stage_payload(
        stage, item_id, prompt, payload, output_schema=output_schema,
    )
    input_sha = _sha256(model_input)
    existing = store.connection.execute(
        "SELECT input_sha256, status FROM stage_items WHERE run_id = ? AND stage = ? AND item_id = ?",
        [run_id, stage, item_id],
    ).fetchone()
    if existing and existing[0] != input_sha:
        existing_status = str(existing[1])
        if refresh_pending_input and existing_status == "COMMITTED":
            # A committed receipt is immutable. Run identity already seals the
            # screenplay and Skill bundle; retain its original request SHA
            # while allowing unfinished siblings to receive a wire-only fix.
            input_sha = str(existing[0])
        elif not refresh_pending_input or existing_status != "PENDING":
            raise ValueError(f"Stage item changed inside one run: {stage}/{item_id}")
        else:
            store.connection.execute(
                "UPDATE stage_items SET input_sha256 = ?, payload = ?, commit_seq = ? "
                "WHERE run_id = ? AND stage = ? AND item_id = ? AND status = 'PENDING'",
                [input_sha, _canonical_json(model_input), store.next_commit_seq(),
                 run_id, stage, item_id],
            )
    status = str(existing[1]) if existing else ("PENDING" if needs_agent else "AUTO")
    if not existing:
        store.connection.execute(
            "INSERT INTO stage_items VALUES (?, ?, ?, ?, ?, ?, ?)",
            [run_id, stage, item_id, input_sha, _canonical_json(model_input), status,
             store.next_commit_seq()],
        )
    return {"itemId": item_id, "inputSha256": input_sha, "status": status}


def _stage_items(store: EvidenceStore, run_id: str, stage: str) -> list[dict[str, Any]]:
    rows = store.connection.execute(
        "SELECT item_id, input_sha256, payload, status FROM stage_items "
        "WHERE run_id = ? AND stage = ? ORDER BY item_id",
        [run_id, stage],
    ).fetchall()
    return [
        {
            "itemId": row[0], "inputSha256": row[1],
            "payload": json.loads(row[2]) if isinstance(row[2], str) else row[2],
            "status": row[3],
        }
        for row in rows
    ]


def _cached_receipt_envelope(
    paths: AssetEnginePaths,
    *,
    run_id: str,
    stage: str,
    item: dict[str, Any],
) -> dict[str, Any] | None:
    """Return one exact input-bound durable receipt, or decline to guess.

    Agent output is written before semantic validation.  A validator or writer
    crash therefore leaves a replayable receipt on disk while the stage item
    remains PENDING.  Multiple distinct payloads for one input are deliberately
    not auto-selected: choosing between model answers is not a recovery action.
    """

    directory = paths.receipts / stage
    if item.get("status") != "PENDING" or not directory.is_dir():
        return None
    candidates: dict[str, dict[str, Any]] = {}
    for path in sorted(directory.glob(f"{item['itemId']}.*.json")):
        try:
            wrapper = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(wrapper, dict):
            continue
        receipt = wrapper.get("receipt")
        payload_sha = wrapper.get("payloadSha256")
        if (
            wrapper.get("runId") != run_id
            or wrapper.get("stage") != stage
            or wrapper.get("itemId") != item["itemId"]
            or wrapper.get("inputSha256") != item["inputSha256"]
            or not isinstance(receipt, dict)
            or not isinstance(payload_sha, str)
            or payload_sha != _sha256(receipt)
        ):
            continue
        candidates[payload_sha] = {
            "inputSha256": item["inputSha256"],
            "receipt": receipt,
            "timing": wrapper.get("timing") if isinstance(wrapper.get("timing"), dict) else {},
        }
    if len(candidates) != 1:
        return None
    return next(iter(candidates.values()))


def _stage_input_descriptors(
    items: Iterable[dict[str, Any]],
    *,
    paths: AssetEnginePaths | None = None,
    run_id: str | None = None,
    stage: str | None = None,
) -> list[dict[str, Any]]:
    descriptors = [
        {
            "itemId": item["itemId"],
            "inputSha256": item["inputSha256"],
            "status": item["status"],
            "prompt": item["payload"]["prompt"],
            "outputSchema": item["payload"]["outputSchema"],
            "sdkOutputSchema": item["payload"]["sdkOutputSchema"],
        }
        for item in items
    ]
    if paths is None or run_id is None or stage is None:
        return descriptors
    by_id = {item["itemId"]: item for item in items}
    for descriptor in descriptors:
        cached = _cached_receipt_envelope(
            paths,
            run_id=run_id,
            stage=stage,
            item=by_id[descriptor["itemId"]],
        )
        if cached is not None:
            descriptor["cachedReceipt"] = cached
    return descriptors


def _stage_descriptors(items: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    """Return the transport-safe stage manifest, never prompts or source text."""

    return [
        {
            "itemId": item["itemId"],
            "inputSha256": item["inputSha256"],
            "status": item["status"],
        }
        for item in items
    ]


def _assert_stage_complete(store: EvidenceStore, run_id: str, stage: str) -> None:
    pending = store.connection.execute(
        "SELECT item_id FROM stage_items WHERE run_id = ? AND stage = ? AND status = 'PENDING' "
        "ORDER BY item_id",
        [run_id, stage],
    ).fetchall()
    if pending:
        raise ValueError(f"Stage {stage} has uncommitted items: {[row[0] for row in pending[:10]]}")


def _checkpoint(store: EvidenceStore, run_id: str, key: str, payload: object) -> None:
    store.connection.execute(
        "INSERT OR REPLACE INTO run_checkpoints VALUES (?, ?, ?, ?, current_timestamp)",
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


def prepare_project(
    project_root: str | Path,
    *,
    skills_root: str | Path | None = None,
) -> dict[str, Any]:
    project = Path(project_root).expanduser().resolve()
    compilation = compile_project(project)
    run = _run_identity(compilation, snapshot_rule_sources(skills_root))
    paths = initialize_asset_engine_layout(project)
    existing = _safe_json_file(paths.run)
    if (not existing or existing.get("runId") != run["runId"]):
        artifacts = _downstream_artifacts(project)
        if artifacts:
            raise ValueError(
                "Existing visual specifications, workbook, registered assets or image state "
                "blocks preparation of a different asset-engine run: "
                + ", ".join(artifacts[:10])
            )
    if existing and existing.get("runId") != run["runId"]:
        _clear_internal_database(paths)
        run["createdAt"] = _utc_now()
    elif existing:
        run["createdAt"] = existing.get("createdAt", run["createdAt"])
    _atomic_json(paths.run, run)
    store = EvidenceStore(paths.run.parent)
    try:
        store.initialize()
        for key, value in {
            "engine_version": ENGINE_VERSION,
            "run_id": run["runId"],
            "source_sha256": run["sourceSha256"],
            "source_manifest": run["sourceManifest"],
            "rule_snapshot": run["rules"],
        }.items():
            store.connection.execute(
                "INSERT INTO engine_meta VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                [key, _canonical_json(value)],
            )
        for packet in compilation.packets:
            packet_value = _packet_dict(packet)
            _put_stage_item(
                store, run_id=run["runId"], stage="observation",
                item_id=packet.packet_id,
                prompt=build_observation_delta_v2_prompt(packet),
                payload=packet_value,
                output_schema=observation_delta_v2_schema(packet_value),
                # A code-only wire clarification may safely refresh unfinished
                # packets. Committed receipts retain their original input SHA;
                # source/rule changes still produce a different run ID.
                refresh_pending_input=True,
            )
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
        return {
            "ok": True, "runId": run["runId"],
            "sourceSha256": run["sourceSha256"],
            "episodes": [row["episode"] for row in run["episodes"]],
            "packets": len(compilation.packets),
            "completedPackets": len(completed_packets),
            "resumed": bool(existing and existing.get("runId") == run["runId"]),
        }
    finally:
        store.close()


def list_stage_items(
    project_root: str | Path,
    stage: str,
    *,
    skills_root: str | Path | None = None,
) -> dict[str, Any]:
    _, _, run, _, store = _open_current(project_root, skills_root=skills_root)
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
) -> dict[str, Any]:
    """Read every model input for a stage through one DuckDB connection.

    The desktop worker deliberately calls this once before starting its Agent
    pool.  In particular, it must not spawn one Python reader per concurrent
    Agent because DuckDB file handles are exclusive across Windows processes
    while the serialized commit subprocess is active.
    """

    _, _, run, paths, store = _open_current(project_root, skills_root=skills_root)
    try:
        items = _stage_items(store, run["runId"], stage)
        return {
            "ok": True, "runId": run["runId"], "stage": stage,
            "items": _stage_input_descriptors(
                items, paths=paths, run_id=run["runId"], stage=stage,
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
) -> dict[str, Any]:
    _, _, run, _, store = _open_current(project_root, skills_root=skills_root)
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
) -> None:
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
            "INSERT INTO agent_receipts VALUES (?, ?, ?, ?, ?, ?, ?, current_timestamp)",
            [run_id, stage, item_id, input_sha256, payload_sha,
             _canonical_json(receipt), store.next_commit_seq()],
        )
    store.connection.execute(
        "UPDATE stage_items SET status = 'COMMITTED', commit_seq = ? "
        "WHERE run_id = ? AND stage = ? AND item_id = ?",
        [store.next_commit_seq(), run_id, stage, item_id],
    )
    timing = timing if isinstance(timing, dict) else {}
    # A stage receipt arrives after an Agent call, but the worker already knows
    # when that call was started and finished.  Persist those timestamps rather
    # than two copies of the commit time: otherwise a concurrent run has no
    # auditable wall-clock trace and its throughput cannot be reconstructed.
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
    event_id = f"{run_id}:{stage}:{item_id}"
    store.connection.execute(
        "INSERT OR REPLACE INTO stage_events "
        "(event_id, run_id, packet_id, episode, stage, started_at, finished_at, "
        "agent_seconds, input_tokens, output_tokens, retry_count, details) "
        "VALUES (?, ?, ?, NULL, ?, coalesce(?, current_timestamp), coalesce(?, current_timestamp), ?, ?, ?, ?, ?)",
        [event_id, run_id, item_id if stage == "observation" else None, stage,
         started_at, finished_at,
         max(0.0, float(timing.get("agentSeconds", 0))),
         max(0, int(timing.get("inputTokens", 0))),
         max(0, int(timing.get("outputTokens", 0))),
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
) -> dict[str, Any]:
    project, compilation, run, paths, store = _open_current(project_root, skills_root=skills_root)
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
        payload_sha256 = _sha256(receipt)
        # The Agent response is durable before any validation or DuckDB write.
        # If the writer crashes, the exact same input-bound receipt can be
        # replayed locally without spending another SDK call.
        receipt_path = paths.receipts / stage / f"{item_id}.{payload_sha256}.json"
        _atomic_json(receipt_path, {
            "schemaVersion": 1,
            "runId": run["runId"],
            "stage": stage,
            "itemId": item_id,
            "inputSha256": item["inputSha256"],
            "payloadSha256": payload_sha256,
            "receipt": receipt,
            "timing": envelope.get("timing") if isinstance(envelope.get("timing"), dict) else {},
        })
        business = item["payload"]["businessPayload"]
        Draft202012Validator(item["payload"]["outputSchema"]).validate(receipt)
        if stage == "identity":
            receipt = preserve_continuity_ambiguities(receipt, business)
        report: object
        if stage == "observation":
            expanded = rehydrate_delta_v2_receipt(receipt, business)
            ingestion = ingest_receipt(
                store, receipt=expanded, packet=business,
                source_sha256=compilation.document.source_sha256,
            )
            pair_report = compute_incremental_pair_features(store, packet_id=item_id)
            report = {"ingestion": asdict(ingestion), "pairs": asdict(pair_report)}
        elif stage == "exclusion":
            report = asdict(validate_exclusion_audit_receipt(receipt, business))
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
            report = asdict(validate_adjudication_receipt(receipt, business))
        elif stage == "visual":
            report = asdict(validate_visual_form_receipt(receipt, business))
        elif stage == "production":
            report = asdict(validate_production_receipt(receipt, business))
        else:
            raise ValueError(f"Unsupported stage: {stage}")
        _record_agent_receipt(
            store, run_id=run["runId"], stage=stage, item_id=item_id,
            input_sha256=item["inputSha256"], receipt=receipt,
            timing=envelope.get("timing"),
        )
        if stage == "observation":
            completed_packets = {
                row[0] for row in store.connection.execute(
                    "SELECT item_id FROM stage_items WHERE run_id = ? AND stage = 'observation' "
                    "AND status = 'COMMITTED'", [run["runId"]]
                ).fetchall()
            }
            completed_episodes = [
                episode.episode for episode in compilation.document.episodes
                if all(packet.packet_id in completed_packets for packet in compilation.packets
                       if packet.episode == episode.episode)
            ]
            _write_compatibility_prepare(
                project, compilation, run, completed_episodes=completed_episodes,
            )
        return {"ok": True, "stage": stage, "itemId": item_id, "report": report}
    finally:
        store.close()


def _prepare_stage_items(
    store: EvidenceStore,
    run_id: str,
    stage: str,
    rows: Iterable[tuple[str, str, dict[str, Any], bool]],
    *,
    refresh_pending_input: bool = False,
) -> list[dict[str, Any]]:
    result = []
    for item_id, prompt, payload, needs_agent in rows:
        result.append(_put_stage_item(
            store, run_id=run_id, stage=stage, item_id=item_id,
            prompt=prompt, payload=payload, needs_agent=needs_agent,
            refresh_pending_input=refresh_pending_input,
        ))
    return result


def advance_stage(
    project_root: str | Path,
    stage: str,
    *,
    skills_root: str | Path | None = None,
) -> dict[str, Any]:
    _, _, run, _, store = _open_current(project_root, skills_root=skills_root)
    run_id = run["runId"]
    try:
        prepared_key = {
            "exclusion": "exclusion",
            "identity": "identity-prepared",
            "visual": "visual-prepared",
            "production": "production-prepared",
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
            pair_count = int(store.connection.execute(
                "SELECT count(*) FROM pair_features WHERE model_input_version = ?",
                [PAIR_INPUT_VERSION],
            ).fetchone()[0])
            scoring = asdict(score_all_pairs(store)) if pair_count else {
                "subject_count": int(store.connection.execute(
                    "SELECT count(*) FROM local_subjects"
                ).fetchone()[0]),
                "exhaustive_pair_count": 0,
                "splink_prediction_count": 0,
            }
            components, component_report = build_resolution_components(store)
            rows = []
            for component in components:
                needs_agent = component_requires_agent(component)
                rows.append((
                    component["componentId"], build_adjudication_prompt(component),
                    component, needs_agent,
                ))
            descriptors = _prepare_stage_items(store, run_id, stage, rows)
            _checkpoint(store, run_id, "identity-prepared", {
                "scoring": scoring, "components": asdict(component_report),
            })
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


def _write_temp_payloads(
    directory: Path,
    items: list[dict[str, Any]],
    *,
    receipts: bool,
) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    for item in items:
        if receipts:
            value = item["receipt"]
        else:
            value = item["payload"]["businessPayload"]
        (directory / f"{item['itemId']}.json").write_text(
            json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8"
        )


def _items_with_receipts(
    store: EvidenceStore,
    run_id: str,
    stage: str,
) -> list[dict[str, Any]]:
    items = _stage_items(store, run_id, stage)
    receipts = {
        row[0]: json.loads(row[1]) if isinstance(row[1], str) else row[1]
        for row in store.connection.execute(
            "SELECT item_id, payload FROM agent_receipts WHERE run_id = ? AND stage = ?",
            [run_id, stage],
        ).fetchall()
    }
    return [{**item, "receipt": receipts.get(item["itemId"])} for item in items]


def _seal_pair_terminals(store: EvidenceStore, *, entity_run_id: str) -> dict[str, int]:
    entity_by_subject = {
        row[0]: row[1] for row in store.connection.execute(
            "SELECT subject_id, entity_id FROM entity_memberships WHERE run_id = ?",
            [entity_run_id],
        ).fetchall()
    }
    human_pairs: set[tuple[str, str]] = set()
    for raw in store.connection.execute(
        "SELECT unresolved_pairs FROM human_components WHERE run_id = ?", [entity_run_id]
    ).fetchall():
        pairs = json.loads(raw[0]) if isinstance(raw[0], str) else raw[0]
        human_pairs.update(tuple(sorted((row["leftId"], row["rightId"]))) for row in pairs)
    related_pairs = {
        tuple(sorted(row[0] or []))
        for row in store.connection.execute(
            "SELECT member_ids FROM agent_judgements WHERE run_id = ? AND decision_kind = 'RELATED'",
            [entity_run_id],
        ).fetchall()
        if len(row[0] or []) == 2
    }
    counts: dict[str, int] = {}
    rows = store.connection.execute(
        "SELECT left_id, right_id FROM pair_features WHERE model_input_version = ? "
        "ORDER BY left_id, right_id", [PAIR_INPUT_VERSION]
    ).fetchall()
    updates: list[tuple[str, str, str, str]] = []
    seal_commit_seq = store.next_commit_seq()
    for left_id, right_id in rows:
        pair = tuple(sorted((left_id, right_id)))
        if pair in human_pairs:
            state = "HUMAN"
        elif entity_by_subject[left_id] == entity_by_subject[right_id]:
            state = "SAME"
        elif pair in related_pairs:
            state = "RELATED"
        else:
            state = "DIFFERENT"
        counts[state] = counts.get(state, 0) + 1
        updates.append((left_id, right_id, PAIR_INPUT_VERSION, state))
    if updates:
        frame = pd.DataFrame.from_records(
            updates,
            columns=["left_id", "right_id", "model_input_version", "terminal_state"],
        )
        store.connection.register("_pair_terminal_updates", frame)
        try:
            store.connection.execute(
                "UPDATE pair_audit AS target SET state = source.terminal_state, commit_seq = ? "
                "FROM _pair_terminal_updates AS source "
                "WHERE target.left_id = source.left_id AND target.right_id = source.right_id "
                "AND target.model_input_version = source.model_input_version",
                [seal_commit_seq],
            )
        finally:
            store.connection.unregister("_pair_terminal_updates")
    audit = store.connection.execute(
        "SELECT state, count(*) FROM pair_audit WHERE model_input_version = ? GROUP BY state",
        [PAIR_INPUT_VERSION],
    ).fetchall()
    invalid = {str(state): int(count) for state, count in audit if state not in _TERMINAL_PAIR_STATES}
    if invalid:
        raise ValueError(f"Pair terminal seal failed: {invalid}")
    return dict(sorted(counts.items()))


def materialize_stage(
    project_root: str | Path,
    stage: str,
    *,
    skills_root: str | Path | None = None,
) -> dict[str, Any]:
    _, _, run, _, store = _open_current(project_root, skills_root=skills_root)
    run_id = run["runId"]
    try:
        _assert_stage_complete(store, run_id, stage)
        checkpoint = {
            "identity": "identity-materialized",
            "visual": "visual-materialized",
            "production": "production-materialized",
        }.get(stage)
        if checkpoint is None:
            raise ValueError(f"Unsupported materialization stage: {stage}")
        prior = _checkpoint_payload(store, run_id, checkpoint)
        if isinstance(prior, dict):
            return {
                "ok": True, "runId": run_id, "stage": stage,
                "resumed": True, **prior,
            }
        items = _items_with_receipts(store, run_id, stage)
        with tempfile.TemporaryDirectory(prefix=f"asset-engine-{stage}-") as temporary:
            root = Path(temporary)
            inputs = root / "inputs"
            receipts = root / "receipts"
            if stage == "identity":
                _write_temp_payloads(inputs, items, receipts=False)
                committed = [item for item in items if item["receipt"] is not None]
                _write_temp_payloads(receipts, committed, receipts=True)
                entities, report = materialize_entities(
                    store, components_directory=inputs,
                    adjudication_directories=[receipts],
                    run_id=f"{run_id}:{ENTITY_RUN_SUFFIX}",
                    model_version=PAIR_MODEL_VERSION,
                )
                terminals = _seal_pair_terminals(
                    store, entity_run_id=f"{run_id}:{ENTITY_RUN_SUFFIX}",
                )
                result = {"report": asdict(report), "pairTerminals": terminals,
                          "entityCount": len(entities)}
            elif stage == "visual":
                _write_temp_payloads(inputs, items, receipts=False)
                local_items = [
                    {**item, "receipt": build_local_visual_receipt(
                        item["payload"]["businessPayload"]
                    )}
                    for item in items
                ]
                _write_temp_payloads(receipts, local_items, receipts=True)
                forms, report = materialize_forms(
                    store, entity_run_id=f"{run_id}:{ENTITY_RUN_SUFFIX}",
                    cases_directory=inputs, adjudications_directory=receipts,
                    run_id=f"{run_id}:{FORM_RUN_SUFFIX}",
                )
                result = {"report": asdict(report), "formCount": len(forms)}
            elif stage == "production":
                _write_temp_payloads(inputs, items, receipts=False)
                local_items = [
                    {**item, "receipt": build_local_production_receipt(
                        item["payload"]["businessPayload"]
                    )}
                    for item in items
                ]
                _write_temp_payloads(receipts, local_items, receipts=True)
                assets, report = materialize_production_assets(
                    store, entity_run_id=f"{run_id}:{ENTITY_RUN_SUFFIX}",
                    form_run_id=f"{run_id}:{FORM_RUN_SUFFIX}",
                    batches_directory=inputs, receipts_directory=receipts,
                    run_id=f"{run_id}:{PRODUCTION_RUN_SUFFIX}",
                )
                result = {"report": asdict(report), "assetCount": len(assets)}
        _checkpoint(store, run_id, checkpoint, result)
        return {
            "ok": True, "runId": run_id, "stage": stage,
            "resumed": False, **result,
        }
    finally:
        store.close()


def _downstream_artifacts(project_root: Path) -> list[str]:
    root = formal_output_paths(project_root).root
    targets = [root / "视觉规格", root / "出图", root / "交付"]
    found: list[str] = []
    for target in targets:
        if target.exists():
            found.extend(
                str(path.relative_to(project_root)) for path in target.rglob("*")
                if path.is_file() and not path.is_symlink()
            )
    found.extend(
        str(path.relative_to(project_root))
        for path in project_root.glob("*.xlsx") if path.is_file() and not path.is_symlink()
    )
    delivery_root = project_root / "输出"
    if delivery_root.exists():
        found.extend(
            str(path.relative_to(project_root))
            for path in delivery_root.rglob("*.xlsx")
            if path.is_file() and not path.is_symlink()
        )
    return sorted(set(found))


def publish_project(
    project_root: str | Path,
    *,
    skills_root: str | Path | None = None,
) -> dict[str, Any]:
    project, compilation, run, paths, store = _open_current(
        project_root, skills_root=skills_root
    )
    run_id = run["runId"]
    try:
        if not _has_checkpoint(store, run_id, "production-materialized"):
            raise ValueError("Production has not been materialized")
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
        )
        if len(cases) > 10:
            raise ValueError(f"Human review component limit exceeded: {len(cases)} > 10")
        _atomic_json(paths.review_cases, {"schemaVersion": 1, "runId": run_id, "cases": cases})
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
        )
        written = write_formal_publication(project, bundle)
        store.connection.execute(
            "INSERT INTO engine_meta VALUES ('published_run_id', ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [_canonical_json(run_id)],
        )
        summary = {
            "review": asdict(review_report),
            "assets": {key: len(value) for key, value in bundle.cumulative.items()},
            "episodes": len(bundle.episode_results),
            "pending": len(bundle.pending_records),
            "formalRoot": str(written.root),
        }
        _checkpoint(store, run_id, "published", summary)
        _write_compatibility_prepare(
            project, compilation, run,
            completed_episodes=[episode.episode for episode in compilation.document.episodes],
            status="complete",
        )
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
            if choice == "defer" or choice not in allowed:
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
        )
        if bundle.pending_records:
            raise ValueError("Finalized review projection still contains pending cases")
        written = write_formal_publication(project, bundle)
        summary = {
            "appliedCount": len(review_decisions),
            "renumberedCount": sum(len(value) for value in bundle.cumulative.values()),
            "assets": {key: len(value) for key, value in bundle.cumulative.items()},
            "formalRoot": str(written.root),
        }
        _checkpoint(store, run_id, "review-finalized", summary)
        return {"ok": True, "runId": run_id, "finalized": True, **summary}
    finally:
        store.close()


def engine_status(
    project_root: str | Path,
    *,
    skills_root: str | Path | None = None,
) -> dict[str, Any]:
    _, _, run, _, store = _open_current(project_root, skills_root=skills_root)
    try:
        stages = {}
        for stage in ("observation", "exclusion", "identity", "visual", "production"):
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
                "inputTokens": int(row[2] or 0),
                "outputTokens": int(row[3] or 0),
                "retries": int(row[4] or 0),
            }
            for row in store.connection.execute(
                "SELECT stage, sum(agent_seconds), sum(input_tokens), sum(output_tokens), "
                "sum(retry_count) FROM stage_events WHERE run_id = ? GROUP BY stage",
                [run["runId"]],
            ).fetchall()
        }
        return {
            "ok": True, "runId": run["runId"], "stages": stages,
            "checkpoints": checkpoints, "timings": timings,
        }
    finally:
        store.close()


__all__ = [
    "ENGINE_VERSION", "advance_stage", "commit_stage_item", "engine_status",
    "list_stage_items", "materialize_stage", "prepare_project",
    "publish_project", "read_stage_item", "read_stage_inputs",
    "republish_review_decisions",
]
