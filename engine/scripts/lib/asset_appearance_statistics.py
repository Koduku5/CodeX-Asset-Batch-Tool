"""Pure appearance-event ledger and character-statistics rendering."""

from __future__ import annotations

import re
from collections import defaultdict
from copy import deepcopy
from typing import Iterable, Mapping

from asset_record_validation import ASSET_ID_PREFIXES, SUBJECT_CATEGORIES, valid_entity_id
from delivery_validation_support import clean_text


LEDGER_VERSION = 1
STATISTICS_VERSION = 2
STATISTICS_DEFINITIONS = {
    "entityId": "由固定脚本分配的剧情实体编号；同一实体的多个视觉形态共享该编号",
    "assetIds": "该角色实体对应的全部正式视觉形态资产编号",
    "assetId": "兼容旧读取器的主要角色视觉形态资产编号",
    "episodeCount": "角色实际说话、静默可见或画面可见的集数；纯提及不计入",
    "sceneCount": "实际出场的场景锚点数",
    "speakingSceneCount": "有台词的场景锚点数",
    "mentionedOnlySceneCount": "仅被提及、没有实际出场的场景锚点数",
}
_CONTRIBUTION_FIELDS = {
    "candidateId", "entityId", "pendingId", "episodeIds", "sceneIds",
    "speakingSceneIds", "mentionedOnlySceneIds",
}
_SCENE_RE = re.compile(r"^EP([0-9]{4,}):(.+)$")
_VISIBLE_PRESENCES = {"speaking", "silent", "visible"}
_PRESENCES = _VISIBLE_PRESENCES | {"mentioned_only"}


class AppearanceStatisticsError(ValueError):
    """Raised when an appearance ledger or one of its inputs is invalid."""


def _fail(message: str) -> None:
    raise AppearanceStatisticsError(message)


def _strings(value: object, label: str) -> list[str]:
    if not isinstance(value, list) or any(not clean_text(item) for item in value):
        _fail(f"{label} 必须是非空字符串数组")
    return sorted({clean_text(item) for item in value})


def _episodes(value: object, label: str) -> list[int]:
    if not isinstance(value, list) or any(type(item) is not int or item < 1 for item in value):
        _fail(f"{label} 必须是正整数数组")
    return sorted(set(value))


def validate_appearance_ledger(value: object) -> dict[str, object]:
    """Validate and deterministically normalize a JSON-serializable ledger."""
    if not isinstance(value, dict) or set(value) != {"version", "contributions"}:
        _fail("出场账本必须且只能包含 version、contributions")
    if value.get("version") != LEDGER_VERSION or not isinstance(value.get("contributions"), list):
        _fail("出场账本版本或 contributions 无效")
    normalized, candidate_ids, pending_ids = [], set(), set()
    for index, item in enumerate(value["contributions"], start=1):
        label = f"contributions[{index}]"
        if not isinstance(item, dict) or set(item) != _CONTRIBUTION_FIELDS:
            _fail(f"{label} 字段无效")
        candidate_id = clean_text(item.get("candidateId"))
        entity_id = clean_text(item.get("entityId"))
        pending_id = clean_text(item.get("pendingId"))
        if not candidate_id or candidate_id in candidate_ids:
            _fail(f"{label}.candidateId 缺失或重复")
        if bool(entity_id) == bool(pending_id):
            _fail(f"{label} 必须且只能归属 entityId 或 pendingId")
        if entity_id and not valid_entity_id(entity_id):
            _fail(f"{label}.entityId 无效")
        if pending_id in pending_ids:
            _fail(f"{label}.pendingId 重复")
        episode_ids = _episodes(item.get("episodeIds"), f"{label}.episodeIds")
        scene_ids = _strings(item.get("sceneIds"), f"{label}.sceneIds")
        speaking_ids = _strings(item.get("speakingSceneIds"), f"{label}.speakingSceneIds")
        mentioned_ids = _strings(item.get("mentionedOnlySceneIds"), f"{label}.mentionedOnlySceneIds")
        scene_episodes = set()
        for scene_id in (*scene_ids, *speaking_ids, *mentioned_ids):
            match = _SCENE_RE.fullmatch(scene_id)
            if not match or int(match.group(1)) < 1:
                _fail(f"{label} 包含无效场景锚点")
            if scene_id in scene_ids:
                scene_episodes.add(int(match.group(1)))
        if not set(speaking_ids).issubset(scene_ids):
            _fail(f"{label}.speakingSceneIds 必须是 sceneIds 的子集")
        if set(episode_ids) != scene_episodes:
            _fail(f"{label}.episodeIds 必须精确对应实际出场场景")
        mentioned_ids = sorted(set(mentioned_ids).difference(scene_ids))
        candidate_ids.add(candidate_id)
        if pending_id:
            pending_ids.add(pending_id)
        normalized.append({
            "candidateId": candidate_id,
            "entityId": entity_id or None,
            "pendingId": pending_id or None,
            "episodeIds": episode_ids,
            "sceneIds": scene_ids,
            "speakingSceneIds": speaking_ids,
            "mentionedOnlySceneIds": mentioned_ids,
        })
    return {"version": LEDGER_VERSION, "contributions": sorted(
        normalized, key=lambda item: item["candidateId"],
    )}


def _pending_key(value: dict[str, object]) -> tuple[object, ...]:
    return (
        clean_text(value.get("proposedCategory")), value.get("episode"),
        value.get("firstRequiredOrder"), clean_text(value.get("candidate")),
    )


def _candidate_events(candidate: dict[str, object]) -> dict[str, list[object]]:
    episode = candidate.get("episode")
    if type(episode) is not int or episode < 1 or not isinstance(candidate.get("mentions"), list):
        _fail(f"候选 {candidate.get('candidateId')} 的集数或 mentions 无效")
    scenes, speaking, mentioned = set(), set(), set()
    for mention in candidate["mentions"]:
        if not isinstance(mention, dict):
            _fail(f"候选 {candidate.get('candidateId')} 的 mention 无效")
        presence = clean_text(mention.get("presence"))
        anchor = clean_text(mention.get("sceneAnchorBlockId"))
        if presence not in _PRESENCES or not anchor:
            _fail(f"候选 {candidate.get('candidateId')} 的出场类型或场景锚点无效")
        scene_id = f"EP{episode:04d}:{anchor}"
        if presence in _VISIBLE_PRESENCES:
            scenes.add(scene_id)
            if presence == "speaking":
                speaking.add(scene_id)
        else:
            mentioned.add(scene_id)
    mentioned.difference_update(scenes)
    return {
        "episodeIds": [episode] if scenes else [],
        "sceneIds": sorted(scenes),
        "speakingSceneIds": sorted(speaking),
        "mentionedOnlySceneIds": sorted(mentioned),
    }


def build_initial_appearance_ledger(
    candidates: Iterable[dict[str, object]],
    candidate_to_entity: dict[str, str],
    uncertain: Iterable[str],
    pending_records: Iterable[dict[str, object]],
) -> dict[str, object]:
    """Capture every subject candidate without assigning or generating IDs."""
    records = list(candidates)
    if any(not isinstance(candidate, dict) for candidate in records):
        _fail("候选记录必须是对象")
    uncertain_ids = set(uncertain)
    all_candidate_ids = {
        clean_text(candidate.get("candidateId"))
        for candidate in records if isinstance(candidate, dict)
    }
    if not uncertain_ids.issubset(all_candidate_ids):
        _fail("uncertain 包含未知候选")
    pending_by_key: dict[tuple[object, ...], dict[str, object]] = {}
    pending_ids: set[str] = set()
    for pending in pending_records:
        if not isinstance(pending, dict):
            _fail("待确认记录必须是对象")
        if clean_text(pending.get("proposedCategory")) not in SUBJECT_CATEGORIES:
            continue
        key = _pending_key(pending)
        pending_id = clean_text(pending.get("pendingId"))
        if not pending_id or pending_id in pending_ids or key in pending_by_key:
            _fail("待确认记录缺少 pendingId 或无法唯一对应候选")
        pending_by_key[key] = pending
        pending_ids.add(pending_id)
    used_pending, contributions = set(), []
    for candidate in records:
        if clean_text(candidate.get("category")) not in SUBJECT_CATEGORIES:
            continue
        candidate_id = clean_text(candidate.get("candidateId"))
        if not candidate_id:
            _fail("主体候选缺少 candidateId")
        entity_id = clean_text(candidate_to_entity.get(candidate_id))
        pending_id = ""
        if candidate_id in uncertain_ids:
            if entity_id:
                _fail(f"不确定候选 {candidate_id} 不得预先归属实体")
            key = (
                clean_text(candidate.get("category")), candidate.get("episode"),
                candidate.get("firstRequiredOrder"), clean_text(candidate.get("proposedName")),
            )
            pending = pending_by_key.get(key)
            if pending is None:
                _fail(f"不确定候选 {candidate_id} 缺少稳定 pendingId 映射")
            pending_id = clean_text(pending.get("pendingId"))
            used_pending.add(pending_id)
        elif not valid_entity_id(entity_id):
            _fail(f"已解析主体候选 {candidate_id} 缺少有效 entityId")
        contributions.append({
            "candidateId": candidate_id, "entityId": entity_id or None,
            "pendingId": pending_id or None, **_candidate_events(candidate),
        })
    unused = {
        clean_text(item.get("pendingId")) for item in pending_by_key.values()
    } - used_pending
    if unused:
        _fail("存在无法对应主体候选的待确认记录")
    return validate_appearance_ledger({"version": LEDGER_VERSION, "contributions": contributions})


def assign_pending_contribution(
    ledger: object, pending_id: str, entity_id: str,
) -> dict[str, object]:
    """Return a copy with one pending contribution assigned to an existing entity."""
    return apply_pending_contribution_resolutions(
        ledger, {pending_id: entity_id}, (),
    )


def drop_pending_contribution(ledger: object, pending_id: str) -> dict[str, object]:
    """Return a copy without the excluded pending contribution."""
    return apply_pending_contribution_resolutions(ledger, {}, (pending_id,))


def apply_pending_contribution_resolutions(
    ledger: object,
    assignments: Mapping[str, str],
    excluded_pending_ids: Iterable[str],
) -> dict[str, object]:
    """Assign or discard a complete pending batch with two linear validations."""
    normalized = validate_appearance_ledger(ledger)
    if not isinstance(assignments, Mapping):
        _fail("pending 出场归属必须是 pendingId 到 entityId 的映射")
    normalized_assignments: dict[str, str] = {}
    for raw_pending_id, raw_entity_id in assignments.items():
        pending_id = clean_text(raw_pending_id)
        entity_id = clean_text(raw_entity_id)
        if not pending_id or not valid_entity_id(entity_id) or pending_id in normalized_assignments:
            _fail("pending 出场归属包含无效或重复的 pendingId/entityId")
        normalized_assignments[pending_id] = entity_id
    excluded = {clean_text(value) for value in excluded_pending_ids}
    if "" in excluded or excluded.intersection(normalized_assignments):
        _fail("pending 出场排除项无效或同时被分配实体")
    requested = set(normalized_assignments) | excluded
    matched, contributions = set(), []
    for item in normalized["contributions"]:
        pending_id = item["pendingId"]
        if pending_id in excluded:
            matched.add(pending_id)
            continue
        if pending_id in normalized_assignments:
            matched.add(pending_id)
            item["pendingId"] = None
            item["entityId"] = normalized_assignments[pending_id]
        contributions.append(item)
    missing = sorted(requested - matched)
    if missing:
        _fail(f"pendingId 无法唯一命中出场贡献：{missing[0]}")
    return validate_appearance_ledger({
        "version": LEDGER_VERSION,
        "contributions": contributions,
    })


def render_character_appearance_records(
    ledger: object, compacted_assets: dict[str, list[dict[str, object]]],
) -> list[dict[str, object]]:
    """Render v2-compatible records using current, possibly compacted asset IDs."""
    normalized = validate_appearance_ledger(ledger)
    entity_assets, character_assets, seen_assets = defaultdict(set), defaultdict(set), set()
    for category in SUBJECT_CATEGORIES:
        records = compacted_assets.get(category, [])
        if not isinstance(records, list):
            _fail(f"正式资产 {category} 必须是数组")
        for record in records:
            if not isinstance(record, dict):
                _fail(f"正式资产 {category} 包含无效记录")
            asset_id, entity_id = clean_text(record.get("assetId")), clean_text(record.get("entityId"))
            if (
                not asset_id.startswith(f"{ASSET_ID_PREFIXES[category]}-")
                or asset_id in seen_assets or not valid_entity_id(entity_id)
            ):
                _fail("正式主体资产的 assetId/entityId 缺失、无效或重复")
            seen_assets.add(asset_id)
            entity_assets[entity_id].add(asset_id)
            if category == "characters":
                character_assets[entity_id].add(asset_id)
    events = defaultdict(lambda: {
        "episodes": set(), "scenes": set(), "speaking": set(), "mentioned": set(),
    })
    for item in normalized["contributions"]:
        entity_id = item["entityId"]
        if not entity_id:
            continue
        events[entity_id]["episodes"].update(item["episodeIds"])
        events[entity_id]["scenes"].update(item["sceneIds"])
        events[entity_id]["speaking"].update(item["speakingSceneIds"])
        events[entity_id]["mentioned"].update(item["mentionedOnlySceneIds"])
    result = []
    for entity_id in sorted(character_assets):
        event = events[entity_id]
        result.append({
            "entityId": entity_id,
            "assetIds": sorted(entity_assets[entity_id]),
            "assetId": sorted(character_assets[entity_id])[0],
            "episodeCount": len(event["episodes"]),
            "sceneCount": len(event["scenes"]),
            "speakingSceneCount": len(event["speaking"]),
            "mentionedOnlySceneCount": len(event["mentioned"] - event["scenes"]),
            "episodeIds": sorted(event["episodes"]),
        })
    return result


def render_character_appearance_statistics(
    ledger: object, compacted_assets: dict[str, list[dict[str, object]]],
) -> dict[str, object]:
    """Render the complete public version-2 statistics document."""
    return {
        "version": STATISTICS_VERSION,
        "definitions": deepcopy(STATISTICS_DEFINITIONS),
        "records": render_character_appearance_records(ledger, compacted_assets),
    }


__all__ = [
    "AppearanceStatisticsError", "LEDGER_VERSION", "STATISTICS_DEFINITIONS",
    "STATISTICS_VERSION", "apply_pending_contribution_resolutions",
    "assign_pending_contribution",
    "build_initial_appearance_ledger", "drop_pending_contribution",
    "render_character_appearance_records", "render_character_appearance_statistics",
    "validate_appearance_ledger",
]
