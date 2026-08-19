"""Deterministic pending-asset identity allocation and reference remapping."""

from __future__ import annotations

import hashlib

from asset_record_validation import (
    ASSET_ID_PREFIXES,
    CATEGORY_FILES,
    ENTITY_ID_RE,
    normalize,
    valid_entity_id,
)
from delivery_validation_support import clean_text
from pending_asset_contracts import fail


def _entity_sequence(value: object) -> int:
    text = clean_text(value)
    match = ENTITY_ID_RE.fullmatch(text)
    return int(match.group(1)) if match else 0


def ensure_entity_ids(assets: dict[str, list[dict[str, object]]]) -> None:
    """Migrate legacy formal assets without guessing that two forms are one entity."""
    maximum = 0
    for records in assets.values():
        for record in records:
            entity_id = clean_text(record.get("entityId"))
            if entity_id and not valid_entity_id(entity_id):
                fail(f"累计资产含无效 entityId：{entity_id}")
            maximum = max(maximum, _entity_sequence(entity_id))
    for records in assets.values():
        for record in records:
            if clean_text(record.get("entityId")):
                continue
            maximum += 1
            record["entityId"] = f"ENTITY-{maximum:06d}"


def next_entity_id(assets: dict[str, list[dict[str, object]]]) -> str:
    maximum = max(
        (
            _entity_sequence(record.get("entityId"))
            for records in assets.values()
            for record in records
        ),
        default=0,
    )
    return f"ENTITY-{maximum + 1:06d}"


def lineage_id(category: str, record: dict[str, object]) -> str:
    anchor = (
        f"{category}\n{record['firstRequiredEpisode']}\n"
        f"{record['firstRequiredOrder']}"
    )
    digest = hashlib.sha256(anchor.encode("utf-8")).hexdigest()[:20]
    return f"ASSET-{ASSET_ID_PREFIXES[category]}-{digest}"


def next_temporary_id(category: str, records: list[dict[str, object]], episode: int) -> str:
    maximum = 0
    for record in records:
        asset_id = clean_text(record.get("assetId"))
        parts = asset_id.split("-")
        if len(parts) >= 3 and parts[1].isdigit():
            maximum = max(maximum, int(parts[1]))
    return f"{ASSET_ID_PREFIXES[category]}-{maximum + 1:03d}-EP{episode}"


def compact_asset_ids(
    assets: dict[str, list[dict[str, object]]]
) -> tuple[dict[str, list[dict[str, object]]], dict[str, str], list[dict[str, object]]]:
    compacted: dict[str, list[dict[str, object]]] = {}
    mapping: dict[str, str] = {}
    entries: list[dict[str, object]] = []
    for category, records in assets.items():
        ordered = sorted(
            (dict(record) for record in records),
            key=lambda record: (
                int(record["firstRequiredEpisode"]),
                int(record["firstRequiredOrder"]),
                clean_text(record.get("assetName")),
            ),
        )
        for sequence, record in enumerate(ordered, start=1):
            old_id = clean_text(record.get("assetId"))
            new_id = (
                f"{ASSET_ID_PREFIXES[category]}-{sequence:03d}-"
                f"EP{record['firstRequiredEpisode']}"
            )
            if old_id in mapping and mapping[old_id] != new_id:
                fail(f"累计资产包含重复旧编号：{old_id}")
            mapping[old_id] = new_id
            record["assetId"] = new_id
            entries.append(
                {
                    "lineageId": lineage_id(category, record),
                    "entityId": clean_text(record.get("entityId")),
                    "category": category,
                    "assetName": clean_text(record.get("assetName")),
                    "firstRequiredEpisode": record["firstRequiredEpisode"],
                    "firstRequiredOrder": record["firstRequiredOrder"],
                    "oldAssetId": old_id,
                    "newAssetId": new_id,
                }
            )
        compacted[category] = ordered
    return compacted, mapping, entries


def remap_pending_references(record: dict[str, object], mapping: dict[str, str]) -> None:
    if isinstance(record.get("assetIds"), list):
        record["assetIds"] = [mapping.get(clean_text(value), clean_text(value)) for value in record["assetIds"]]
    target = clean_text(record.get("targetAssetId"))
    if target:
        record["targetAssetId"] = mapping.get(target, target)
    final_asset_id = clean_text(record.get("finalAssetId"))
    if final_asset_id:
        record["finalAssetId"] = mapping.get(final_asset_id, final_asset_id)
    draft = record.get("draftAsset")
    if isinstance(draft, dict):
        draft_id = clean_text(draft.get("assetId"))
        if draft_id:
            draft["assetId"] = mapping.get(draft_id, draft_id)
    conflicts = record.get("conflicts")
    if isinstance(conflicts, list):
        for conflict in conflicts:
            if isinstance(conflict, dict):
                old_id = clean_text(conflict.get("assetId"))
                if old_id:
                    conflict["assetId"] = mapping.get(old_id, old_id)
    comparisons = record.get("comparisons")
    if isinstance(comparisons, list):
        for comparison in comparisons:
            if isinstance(comparison, dict):
                old_id = clean_text(comparison.get("assetId"))
                if old_id:
                    comparison["assetId"] = mapping.get(old_id, old_id)


def ensure_asset_ids_unique(records: dict[str, list[dict[str, object]]]) -> None:
    owners: dict[str, str] = {}
    for group in records.values():
        for record in group:
            asset_id = clean_text(record.get("assetId"))
            name = clean_text(record.get("assetName"))
            prior = owners.get(asset_id)
            if not asset_id or prior is not None:
                fail(
                    f"assetId 无效或重复：{asset_id or '<empty>'}"
                    + (f" 同时分配给“{prior}”与“{name}”" if prior else "")
                )
            owners[asset_id] = name


def ensure_no_exact_identity_conflicts(
    records: dict[str, list[dict[str, object]]],
) -> None:
    grouped = (
        ("角色/生物/群演", [
            *records["characters"], *records["creatures"], *records["extras"],
        ]),
        ("场景", records["scenes"]),
        ("道具", records["props"]),
    )
    for label, group in grouped:
        owners: dict[str, str] = {}
        for record in group:
            name = clean_text(record.get("assetName"))
            token = normalize(name)
            if not token:
                continue
            prior = owners.get(token)
            if prior is not None:
                fail(
                    f"{label}规范名称冲突：“{name}”与“{prior}”使用相同 assetName。"
                    "请人工明确选择不同规范名称。"
                )
            owners[token] = name


def ensure_order_unique(records: dict[str, list[dict[str, object]]]) -> None:
    for category, group in records.items():
        owners: dict[tuple[int, int], str] = {}
        for record in group:
            name = clean_text(record.get("assetName"))
            key = (int(record["firstRequiredEpisode"]), int(record["firstRequiredOrder"]))
            prior = owners.get(key)
            if prior is not None:
                fail(
                    f"{CATEGORY_FILES[category]}：第{key[0]}集 firstRequiredOrder={key[1]} "
                    f"同时分配给“{prior}”与“{name}”"
                )
            owners[key] = name
