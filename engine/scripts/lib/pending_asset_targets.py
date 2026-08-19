"""Target validation and ordering for pending asset decisions."""

from __future__ import annotations

from asset_record_validation import SUBJECT_CATEGORIES
from delivery_validation_support import clean_text
from pending_asset_contracts import fail, find_asset


TARGETED_DECISIONS = {"merge", "new_form"}


def compatible_categories(left: str, right: str) -> bool:
    return left == right or left in SUBJECT_CATEGORIES and right in SUBJECT_CATEGORIES


def pending_id(item: dict[str, object]) -> str:
    value = clean_text(item.get("pendingId"))
    if not value:
        fail("待确认项缺少 pendingId")
    return value


def target_reference(item: dict[str, object]) -> tuple[str, str] | None:
    decision = clean_text(item.get("decision"))
    target_asset_id = clean_text(item.get("targetAssetId"))
    target_pending_id = clean_text(item.get("targetPendingId"))
    if decision in TARGETED_DECISIONS:
        if bool(target_asset_id) == bool(target_pending_id):
            fail(f"待确认项 {pending_id(item)} 的 {decision} 决定必须且只能引用一个目标")
        return (
            ("asset", target_asset_id)
            if target_asset_id
            else ("pending", target_pending_id)
        )
    if target_asset_id or target_pending_id:
        fail(f"待确认项 {pending_id(item)} 的 {decision} 决定不得引用目标")
    return None


def ordered_staged_decisions(
    pending: list[object], staged: list[dict[str, object]],
) -> tuple[list[dict[str, object]], dict[str, dict[str, object]]]:
    all_items: dict[str, dict[str, object]] = {}
    for value in pending:
        if not isinstance(value, dict) or not clean_text(value.get("pendingId")):
            continue
        item_id = pending_id(value)
        if item_id in all_items:
            fail(f"待确认记录包含重复 pendingId：{item_id}")
        all_items[item_id] = value
    staged_ids = {pending_id(item) for item in staged}
    state: dict[str, int] = {}
    ordered: list[dict[str, object]] = []

    def visit(item: dict[str, object]) -> None:
        item_id = pending_id(item)
        status = state.get(item_id, 0)
        if status == 1:
            fail(f"待确认目标依赖形成环：{item_id}")
        if status == 2:
            return
        state[item_id] = 1
        target = target_reference(item)
        if target and target[0] == "pending":
            target_id = target[1]
            if target_id == item_id:
                fail(f"待确认项不得指向自身：{item_id}")
            target_item = all_items.get(target_id)
            if not isinstance(target_item, dict):
                fail(f"targetPendingId 无法命中待确认项：{target_id}")
            if clean_text(target_item.get("status")) != "resolved" \
                    or clean_text(target_item.get("decision")) == "exclude":
                fail(f"targetPendingId 必须指向已暂存的非排除决定：{target_id}")
            if not clean_text(target_item.get("appliedAt")):
                if target_id not in staged_ids:
                    fail(f"targetPendingId 尚未进入可应用决定集：{target_id}")
                visit(target_item)
        state[item_id] = 2
        ordered.append(item)

    for item in staged:
        visit(item)
    return ordered, all_items


def resolve_target(
    item: dict[str, object],
    assets: dict[str, list[dict[str, object]]],
    pending_by_id: dict[str, dict[str, object]],
    resolved_pending: dict[str, dict[str, str]],
) -> tuple[str, dict[str, object], str, tuple[str, str]]:
    reference = target_reference(item)
    if reference is None:
        fail(f"待确认项 {pending_id(item)} 缺少目标")
    kind, value = reference
    if kind == "asset":
        category, record = find_asset(assets, value)
        return category, record, value, reference
    target_item = pending_by_id[value]
    target_resolution = resolved_pending.get(value)
    if target_resolution is not None:
        source_id = target_resolution["sourceAssetId"]
    else:
        source_id = clean_text(target_item.get("finalAssetId"))
        if not source_id:
            asset_ids = target_item.get("assetIds")
            source_id = clean_text(asset_ids[0]) \
                if isinstance(asset_ids, list) and len(asset_ids) == 1 else ""
    if not source_id:
        fail(f"targetPendingId 尚未形成可引用的资产：{value}")
    category, record = find_asset(assets, source_id)
    return category, record, source_id, reference


__all__ = [
    "compatible_categories",
    "ordered_staged_decisions",
    "pending_id",
    "resolve_target",
    "target_reference",
]
