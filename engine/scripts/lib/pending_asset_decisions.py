"""Draft lifecycle and optimistic-concurrency orchestration for pending assets."""

from __future__ import annotations

from copy import deepcopy
from pathlib import Path

from pending_asset_contracts import (
    assert_no_downstream_artifacts,
    fail,
    load_assets,
    load_progress,
    now_text,
    pending_revision,
    read_json,
)
from pending_asset_resolution import apply_staged_decisions
from pipeline_protocol import recover_pending_transaction, transactional_commit_json
from project_storage_layout import screenplay_storage_paths
from screenplay_storage_layout import resolve_screenplay_cache_root
from delivery_validation_support import clean_text


DECISION_FIELDS = {
    "decision",
    "resolution",
    "resolvedAt",
    "targetAssetId",
    "targetPendingId",
    "finalAsset",
}


def _active_pending_items(pending: list[object]) -> list[dict[str, object]]:
    return [
        item
        for item in pending
        if isinstance(item, dict)
        and isinstance(item.get("draftAsset"), dict)
        and not clean_text(item.get("appliedAt"))
    ]


def _find_pending_item(
    pending: list[object], pending_id: str
) -> dict[str, object]:
    matches = [
        item
        for item in _active_pending_items(pending)
        if clean_text(item.get("pendingId")) == pending_id
    ]
    if len(matches) != 1:
        fail(f"pendingId 无法唯一命中未应用待确认项：{pending_id}")
    return matches[0]


def _clear_draft_decision(item: dict[str, object]) -> None:
    for field in DECISION_FIELDS:
        item.pop(field, None)
    item["status"] = "pending"


def _validate_draft_set(
    cache: Path,
    pending: list[object],
    discovered: set[int],
    episodes: list[int],
) -> None:
    apply_staged_decisions(
        cache,
        deepcopy(load_assets(cache)),
        deepcopy(pending),
        discovered,
        episodes,
    )


def _assert_revision(pending: object, expected_revision: object) -> None:
    if pending_revision(pending) != expected_revision:
        fail("待确认决定集已经被其他操作修订，请刷新后重试")


def submit_decision(
    root: Path,
    payload: dict[str, object],
    current_source_manifest: list[dict[str, object]],
    *,
    refresh_source_manifest=None,
    cache: Path | None = None,
) -> dict[str, object]:
    cache = cache if cache is not None else resolve_screenplay_cache_root(root)
    paths = screenplay_storage_paths(cache)
    recover_pending_transaction(cache)
    discovered, episodes = load_progress(
        cache,
        current_source_manifest,
        payload.get("expectedSourceManifest"),
        payload.get("expectedWorldOverviewFingerprint"),
    )
    assert_no_downstream_artifacts(root, cache)
    pending_path = paths.pending_records
    value = read_json(pending_path, "待确认记录")
    if not isinstance(value, list):
        fail("待确认记录.json 顶层必须是数组")
    _assert_revision(value, payload.get("expectedDecisionRevision"))
    pending = deepcopy(value)
    operation = clean_text(payload.get("operation"))

    if operation == "finalize":
        active = _active_pending_items(pending)
        if not active:
            fail("没有可正式应用的待确认决定")
        unresolved = [
            item
            for item in active
            if clean_text(item.get("status")) != "resolved"
        ]
        if unresolved:
            fail(f"仍有 {len(unresolved)} 项待确认，不能正式应用决定集")
        values, result = apply_staged_decisions(
            cache,
            load_assets(cache),
            pending,
            discovered,
            episodes,
        )
    else:
        pending_id = clean_text(payload.get("pendingId"))
        item = _find_pending_item(pending, pending_id)
        _clear_draft_decision(item)
        if operation == "save":
            decision = clean_text(payload.get("decision"))
            item["decision"] = decision
            item["resolution"] = clean_text(payload.get("resolution"))
            item["status"] = "resolved"
            item["resolvedAt"] = now_text()
            if decision in {"merge", "new_form"}:
                target_asset_id = clean_text(payload.get("targetAssetId"))
                target_pending_id = clean_text(payload.get("targetPendingId"))
                if target_asset_id:
                    item["targetAssetId"] = target_asset_id
                if target_pending_id:
                    item["targetPendingId"] = target_pending_id
            requires_final_asset = (
                decision in {"independent", "new_form"}
                or decision == "merge" and bool(clean_text(payload.get("targetAssetId")))
            )
            if requires_final_asset:
                item["finalAsset"] = deepcopy(payload["finalAsset"])
        _validate_draft_set(cache, pending, discovered, episodes)
        active = _active_pending_items(pending)
        unresolved_count = sum(
            1 for entry in active if clean_text(entry.get("status")) != "resolved"
        )
        values = {pending_path: pending}
        result = {
            "finalized": False,
            "operation": operation,
            "pendingId": pending_id,
            "remaining": unresolved_count,
            "readyToFinalize": bool(active) and unresolved_count == 0,
        }

    if refresh_source_manifest is not None:
        latest_manifest = refresh_source_manifest()
        load_progress(
            cache,
            latest_manifest,
            payload.get("expectedSourceManifest"),
            payload.get("expectedWorldOverviewFingerprint"),
        )
    latest_pending = read_json(pending_path, "待确认记录")
    _assert_revision(latest_pending, payload.get("expectedDecisionRevision"))
    transaction_kind = (
        "pending_asset_finalize" if operation == "finalize" else "pending_asset_draft"
    )
    transactional_commit_json(cache, transaction_kind, values)
    committed_pending = values[pending_path]
    return {
        **result,
        "operation": operation,
        "decisionRevision": pending_revision(committed_pending),
    }
