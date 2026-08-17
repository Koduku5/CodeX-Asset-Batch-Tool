"""Deterministically fold pending candidate facts into one owned visual form."""

from __future__ import annotations

import re

from asset_coreference_contracts import UNSPECIFIED_VISUAL_SETTING
from asset_record_validation import FACTION_CATEGORIES
from pending_asset_contracts import fail
from sync_episode_analysis import clean_text


def _key(value: object) -> str:
    return re.sub(r"\s+", "", clean_text(value)).casefold()


def _unique_sorted(values: list[object]) -> list[str]:
    selected: dict[str, str] = {}
    for value in values:
        text = clean_text(value)
        key = _key(text)
        if key and (key not in selected or text < selected[key]):
            selected[key] = text
    return [selected[key] for key in sorted(selected)]


def _merge_script_settings(left: object, right: object) -> str:
    clauses: list[object] = []
    for value in (left, right):
        clauses.extend(part for part in clean_text(value).split("；") if clean_text(part))
    concrete = [
        clause for clause in clauses
        if clean_text(clause) != UNSPECIFIED_VISUAL_SETTING
    ]
    merged = "；".join(_unique_sorted(concrete))
    if not merged and any(clean_text(clause) == UNSPECIFIED_VISUAL_SETTING for clause in clauses):
        merged = UNSPECIFIED_VISUAL_SETTING
    if not merged:
        fail("pending 形态合并后 scriptSetting 不得为空")
    return merged


def _merge_aliases(target: dict[str, object], draft: dict[str, object]) -> list[str]:
    values: list[object] = []
    for record in (target, draft):
        aliases = record.get("aliases")
        if not isinstance(aliases, list):
            fail("pending 形态的 aliases 必须是数组")
        values.extend(aliases)
    values.append(draft.get("assetName"))
    name_key = _key(target.get("assetName"))
    return [value for value in _unique_sorted(values) if _key(value) != name_key]


def _faction_parts(value: object) -> tuple[list[str], list[str]]:
    text = clean_text(value)
    if text.count("｜") != 1:
        fail("pending 形态的 faction 必须且只能包含一个全角｜")
    left, right = text.split("｜")
    return left.split("、"), right.split("、")


def _merge_factions(left: object, right: object) -> str:
    left_group, left_role = _faction_parts(left)
    right_group, right_role = _faction_parts(right)
    groups = "、".join(_unique_sorted([*left_group, *right_group]))
    roles = "、".join(_unique_sorted([*left_role, *right_role]))
    return f"{groups}｜{roles}"


def merge_pending_draft_facts(
    target: dict[str, object], draft: object, category: str,
) -> None:
    """Merge only script-owned facts; the root keeps its name, visual fields and IDs."""
    if not isinstance(draft, dict):
        fail("pending 形态复用缺少脚本候选记录")
    target["scriptSetting"] = _merge_script_settings(
        target.get("scriptSetting"), draft.get("scriptSetting"),
    )
    target["aliases"] = _merge_aliases(target, draft)
    if category in FACTION_CATEGORIES:
        target["faction"] = _merge_factions(target.get("faction"), draft.get("faction"))
    anchors = [
        (record.get("firstRequiredEpisode"), record.get("firstRequiredOrder"))
        for record in (target, draft)
        if type(record.get("firstRequiredEpisode")) is int
        and type(record.get("firstRequiredOrder")) is int
    ]
    if len(anchors) != 2 or any(episode < 1 or order < 1 for episode, order in anchors):
        fail("pending 形态的首次需求顺序无效")
    target["firstRequiredEpisode"], target["firstRequiredOrder"] = min(anchors)


__all__ = ["merge_pending_draft_facts"]
