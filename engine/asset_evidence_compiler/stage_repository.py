"""Persistence and transport projections for asset-engine stage items."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any, Iterable

from .cache_layout import AssetEnginePaths
from .schema_cache import schema_document
from .store import EvidenceStore


_SCHEMAS = {
    "exclusion": "exclusion-audit-receipt.schema.json",
    "identity": "adjudication-receipt.schema.json",
    "visual": "visual-form-receipt.schema.json",
    "production": "production-decision-receipt.schema.json",
}
_SDK_UNSUPPORTED_SCHEMA_KEYWORDS = {
    "minLength", "maxLength", "minItems", "maxItems",
    "minimum", "maximum", "uniqueItems",
}
_SDK_SCHEMA_KEYWORD_ALIASES = {"oneOf": "anyOf"}


def canonical_json(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def value_sha256(value: object) -> str:
    return hashlib.sha256(canonical_json(value).encode("utf-8")).hexdigest()


def read_stage_schema(stage: str) -> dict[str, Any]:
    return schema_document(_SCHEMAS[stage])


def sdk_output_schema(value: Any) -> Any:
    """Project the full local schema into the SDK-supported subset."""

    if isinstance(value, list):
        return [sdk_output_schema(item) for item in value]
    if not isinstance(value, dict):
        return value
    if "oneOf" in value and "anyOf" in value:
        raise ValueError("SDK schema projection cannot merge oneOf with anyOf")
    return {
        _SDK_SCHEMA_KEYWORD_ALIASES.get(key, key): sdk_output_schema(child)
        for key, child in value.items()
        if key not in _SDK_UNSUPPORTED_SCHEMA_KEYWORDS
    }


def stage_payload(
    stage: str,
    item_id: str,
    prompt: str,
    payload: dict[str, Any],
    *,
    output_schema: dict[str, Any] | None = None,
) -> dict[str, Any]:
    if stage == "observation" and output_schema is None:
        raise ValueError("Observation Wire V3 requires a packet-bound output schema")
    local_schema = output_schema if output_schema is not None else read_stage_schema(stage)
    return {
        "stage": stage,
        "itemId": item_id,
        "prompt": prompt,
        "outputSchema": local_schema,
        "sdkOutputSchema": sdk_output_schema(local_schema),
        "businessPayload": payload,
    }


def put_stage_item(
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
    model_input = stage_payload(
        stage, item_id, prompt, payload, output_schema=output_schema,
    )
    input_sha = value_sha256(model_input)
    existing = store.connection.execute(
        "SELECT input_sha256, status FROM stage_items "
        "WHERE run_id = ? AND stage = ? AND item_id = ?",
        [run_id, stage, item_id],
    ).fetchone()
    if existing and existing[0] != input_sha:
        existing_status = str(existing[1])
        if refresh_pending_input and existing_status == "COMMITTED":
            input_sha = str(existing[0])
        elif not refresh_pending_input or existing_status != "PENDING":
            raise ValueError(f"Stage item changed inside one run: {stage}/{item_id}")
        else:
            store.connection.execute(
                "UPDATE stage_items SET input_sha256 = ?, payload = ?, commit_seq = ? "
                "WHERE run_id = ? AND stage = ? AND item_id = ? AND status = 'PENDING'",
                [input_sha, canonical_json(model_input), store.next_commit_seq(),
                 run_id, stage, item_id],
            )
    status = str(existing[1]) if existing else ("PENDING" if needs_agent else "AUTO")
    if not existing:
        store.connection.execute(
            "INSERT INTO stage_items "
            "(run_id, stage, item_id, input_sha256, payload, status, commit_seq) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            [run_id, stage, item_id, input_sha, canonical_json(model_input), status,
             store.next_commit_seq()],
        )
    return {"itemId": item_id, "inputSha256": input_sha, "status": status}


def refresh_pending_sdk_schemas(
    store: EvidenceStore,
    run_id: str,
    stage: str,
) -> int:
    """Refresh transport-only schemas for unfinished items after SDK changes."""

    rows = store.connection.execute(
        "SELECT item_id, payload FROM stage_items "
        "WHERE run_id = ? AND stage = ? AND status = 'PENDING'",
        [run_id, stage],
    ).fetchall()
    updates = []
    for item_id, raw_payload in rows:
        payload = json.loads(raw_payload) if isinstance(raw_payload, str) else raw_payload
        if not isinstance(payload, dict) or not isinstance(payload.get("outputSchema"), dict):
            raise ValueError(f"Invalid pending stage payload: {stage}/{item_id}")
        projected = sdk_output_schema(payload["outputSchema"])
        if payload.get("sdkOutputSchema") == projected:
            continue
        payload["sdkOutputSchema"] = projected
        updates.append((item_id, value_sha256(payload), canonical_json(payload)))
    if not updates:
        return 0
    store.connection.execute("BEGIN TRANSACTION")
    try:
        for item_id, input_sha, payload in updates:
            store.connection.execute(
                "UPDATE stage_items SET input_sha256 = ?, payload = ?, commit_seq = ? "
                "WHERE run_id = ? AND stage = ? AND item_id = ? AND status = 'PENDING'",
                [input_sha, payload, store.next_commit_seq(), run_id, stage, item_id],
            )
        store.connection.execute("COMMIT")
    except Exception:
        store.connection.execute("ROLLBACK")
        raise
    return len(updates)


def stage_items(
    store: EvidenceStore,
    run_id: str,
    stage: str,
) -> list[dict[str, Any]]:
    rows = store.connection.execute(
        "SELECT item_id, input_sha256, payload, status FROM stage_items "
        "WHERE run_id = ? AND stage = ? ORDER BY item_id",
        [run_id, stage],
    ).fetchall()
    return [
        {
            "itemId": row[0],
            "inputSha256": row[1],
            "payload": json.loads(row[2]) if isinstance(row[2], str) else row[2],
            "status": row[3],
        }
        for row in rows
    ]


def cached_receipt_envelope(
    paths: AssetEnginePaths,
    *,
    run_id: str,
    stage: str,
    item: dict[str, Any],
    wrappers: Iterable[dict[str, Any]] | None = None,
) -> dict[str, Any] | None:
    """Return one exact input-bound durable receipt, or decline to guess."""

    directory = paths.receipts / stage
    if item.get("status") != "PENDING" or not directory.is_dir():
        return None
    candidates: dict[str, dict[str, Any]] = {}
    if wrappers is None:
        loaded_wrappers: list[dict[str, Any]] = []
        for path in sorted(directory.glob(f"{item['itemId']}.*.json")):
            try:
                wrapper = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            if isinstance(wrapper, dict):
                loaded_wrappers.append(wrapper)
        wrappers = loaded_wrappers
    for wrapper in wrappers:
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
            or payload_sha != value_sha256(receipt)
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


def stage_input_descriptors(
    items: Iterable[dict[str, Any]],
    *,
    paths: AssetEnginePaths | None = None,
    run_id: str | None = None,
    stage: str | None = None,
) -> list[dict[str, Any]]:
    item_rows = list(items)
    descriptors = []
    for item in item_rows:
        descriptor = {
            "itemId": item["itemId"],
            "inputSha256": item["inputSha256"],
            "status": item["status"],
        }
        if item["status"] == "PENDING":
            descriptor.update({
                "prompt": item["payload"]["prompt"],
                "outputSchema": item["payload"]["outputSchema"],
                "sdkOutputSchema": item["payload"]["sdkOutputSchema"],
            })
        descriptors.append(descriptor)
    if paths is None or run_id is None or stage is None:
        return descriptors
    by_id = {item["itemId"]: item for item in item_rows}
    wrappers_by_item: dict[str, list[dict[str, Any]]] = {}
    directory = paths.receipts / stage
    if directory.is_dir() and not directory.is_symlink():
        for receipt_path in sorted(directory.glob("*.json")):
            try:
                if (
                    receipt_path.is_symlink()
                    or not receipt_path.is_file()
                    or receipt_path.stat().st_size > 32 * 1024 * 1024
                ):
                    continue
                wrapper = json.loads(receipt_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            item_id = wrapper.get("itemId") if isinstance(wrapper, dict) else None
            if isinstance(item_id, str):
                wrappers_by_item.setdefault(item_id, []).append(wrapper)
    for descriptor in descriptors:
        cached = cached_receipt_envelope(
            paths,
            run_id=run_id,
            stage=stage,
            item=by_id[descriptor["itemId"]],
            wrappers=wrappers_by_item.get(descriptor["itemId"], []),
        )
        if cached is not None:
            descriptor["cachedReceipt"] = cached
    return descriptors


def stage_descriptors(items: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    """Return the transport-safe stage manifest, never prompts or source text."""

    return [
        {
            "itemId": item["itemId"],
            "inputSha256": item["inputSha256"],
            "status": item["status"],
        }
        for item in items
    ]


__all__ = [
    "cached_receipt_envelope",
    "canonical_json",
    "put_stage_item",
    "read_stage_schema",
    "sdk_output_schema",
    "stage_descriptors",
    "stage_input_descriptors",
    "stage_items",
    "stage_payload",
    "value_sha256",
]
