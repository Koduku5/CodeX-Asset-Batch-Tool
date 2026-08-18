"""Deterministic structural parsing for frozen screenplay blocks.

This layer intentionally makes no identity or asset decisions.  It exposes
stable scene, dialogue, action and explicit handoff facts before any Agent
sees the screenplay.
"""

from __future__ import annotations

import re
from collections import defaultdict
from typing import Any


SCENE_RE = re.compile(r"^[【\[]\s*(.+?)\s*[】\]]$")
DIALOGUE_RE = re.compile(r"^\s*([^：:\s]{1,32})[：:]\s*(.+)$")
DIRECT_ADDRESS_RE = re.compile(r"^\s*([^，。！？、]{1,24})[，,!！]")
EMBEDDED_ADDRESS_RE = re.compile(r"(?:叫你|喊你|称你)([^，。！？、吗]{1,24})")
TIME_RE = re.compile(r"(?:清晨|早晨|上午|中午|下午|傍晚|夜|深夜|凌晨|日|晨|晚)$")
ACTION_VERB_RE = re.compile(r"(?P<actor>[^，。；：]{1,24}?)(?P<verb>递给|交给|塞给|交到|拿着|抱着|带着|收进|取出|放在|挂在|握着|抓住)(?P<item>[^，。；：]{1,48})")
ACTION_ACTOR_RE = re.compile(r"^\s*(?P<actor>一个[^，。；：]{0,12}(?:男人|女人)|男人|女人|他|她|它|[\u4e00-\u9fff]{2,5})(?:把|将|换|拿|抱|带|收|取|放|挂|握|抓|扫|走|抬|合)")
HELD_ITEM_RE = re.compile(r"^(?P<actor>一个[^，。；：]{0,12}(?:男人|女人)|男人|女人|他|她|它|[\u4e00-\u9fff]{2,5})把(?P<item>[^，。；：]{1,16}?)(?:绕|缠|收|递|交|放|挂|握|拿|塞)")


def _normal(value: str) -> str:
    return re.sub(r"\s+", "", value).replace("·", "")


def _item_key(value: str) -> str:
    return _normal(re.sub(r"(?:重新|再次|紧紧|慢慢|轻轻)$", "", value))


def _scene_fields(raw: str) -> tuple[str, str | None]:
    parts = [part.strip() for part in re.split(r"[，,]", raw) if part.strip()]
    if not parts:
        return raw, None
    location = parts[0].rstrip("。.")
    time = parts[-1] if len(parts) > 1 and TIME_RE.search(parts[-1]) else None
    return location, time


def parse_episode_structure(episode: int, blocks: list[dict[str, Any]]) -> dict[str, Any]:
    scenes: list[dict[str, Any]] = []
    units: list[dict[str, Any]] = []
    interactions: list[dict[str, Any]] = []
    possessions: list[dict[str, Any]] = []
    current_scene: dict[str, Any] | None = None
    preamble: list[dict[str, Any]] = []
    for index, block in enumerate(blocks, start=1):
        block_id, text = block["blockId"], block["text"]
        scene_match = SCENE_RE.match(text.strip())
        if scene_match:
            scene_number = len(scenes) + 1
            location, time = _scene_fields(scene_match.group(1))
            current_scene = {
                "sceneId": f"EP{episode:04d}-SC{scene_number:03d}", "ordinal": scene_number,
                "headingBlockId": block_id, "heading": scene_match.group(1),
                "location": location, "locationKey": _normal(location),
                "locationRootKey": _normal(location.split("·", 1)[0]), "time": time,
                "previousSceneId": scenes[-1]["sceneId"] if scenes else None, "blockIds": [block_id],
            }
            scenes.append(current_scene)
            for prior in preamble:
                current_scene["blockIds"].append(prior["blockId"])
                units.append({"unitId": f"{prior['blockId']}-U01", "blockId": prior["blockId"], "sceneId": current_scene["sceneId"], "kind": "preamble", "speaker": None, "text": prior["text"]})
            preamble.clear()
            units.append({"unitId": f"{block_id}-U01", "blockId": block_id, "sceneId": current_scene["sceneId"], "kind": "scene_heading", "speaker": None, "text": text})
            continue
        if current_scene is None:
            preamble.append(block)
            continue
        current_scene["blockIds"].append(block_id)
        dialogue_match = DIALOGUE_RE.match(text)
        kind, speaker = ("dialogue", dialogue_match.group(1).strip()) if dialogue_match else ("action", None)
        action_actor = None if speaker else (ACTION_ACTOR_RE.match(text).group("actor") if ACTION_ACTOR_RE.match(text) else None)
        units.append({"unitId": f"{block_id}-U01", "blockId": block_id, "sceneId": current_scene["sceneId"], "kind": kind, "speaker": speaker, "actionActor": action_actor, "text": text})
        if speaker:
            interactions.append({"interactionId": f"{block_id}-I01", "sceneId": current_scene["sceneId"], "blockId": block_id, "type": "speaks", "actor": speaker, "target": None})
            address = DIRECT_ADDRESS_RE.match(dialogue_match.group(2))
            if address is None:
                address = EMBEDDED_ADDRESS_RE.search(dialogue_match.group(2))
            if address:
                interactions.append({"interactionId": f"{block_id}-I02", "sceneId": current_scene["sceneId"], "blockId": block_id, "type": "direct_address", "actor": speaker, "target": address.group(1).strip()})
        elif action_actor:
            interactions.append({"interactionId": f"{block_id}-I01", "sceneId": current_scene["sceneId"], "blockId": block_id, "type": "acts", "actor": action_actor, "target": None})
        held = HELD_ITEM_RE.match(text)
        if held:
            held_item = held.group("item")
            possessions.append({"eventId": f"{block_id}-P99", "sceneId": current_scene["sceneId"], "blockId": block_id, "actor": held.group("actor"), "verb": "holds_or_uses", "itemText": held_item, "itemKey": _item_key(held_item), "recipient": None})
        for event_number, match in enumerate(ACTION_VERB_RE.finditer(text), start=1):
            verb, item = match.group("verb"), match.group("item").strip()
            event: dict[str, Any] = {"eventId": f"{block_id}-P{event_number:02d}", "sceneId": current_scene["sceneId"], "blockId": block_id, "actor": match.group("actor").strip(), "verb": verb, "itemText": item, "recipient": None}
            if verb in {"递给", "交给", "塞给", "交到"}:
                recipient = re.match(r"([^，。；：]{1,24})", item)
                event["recipient"] = recipient.group(1).strip() if recipient else None
            event["itemKey"] = _item_key(item)
            possessions.append(event)
    if current_scene is None:
        current_scene = {"sceneId": f"EP{episode:04d}-SC001", "ordinal": 1, "headingBlockId": None, "heading": None, "location": None, "locationKey": None, "locationRootKey": None, "time": None, "previousSceneId": None, "blockIds": []}
        scenes.append(current_scene)
        for prior in preamble:
            current_scene["blockIds"].append(prior["blockId"])
            units.append({"unitId": f"{prior['blockId']}-U01", "blockId": prior["blockId"], "sceneId": current_scene["sceneId"], "kind": "action", "speaker": None, "text": prior["text"]})
    return {"version": 1, "scenes": scenes, "units": units, "interactions": interactions, "possessionEvents": possessions, "sceneLinks": [], "objectLinks": []}


def link_episode_structures(episodes: dict[int, dict[str, Any]]) -> None:
    """Add deterministic scene handoffs when prior text explicitly names a later location."""
    all_scenes = [(number, scene) for number, doc in sorted(episodes.items()) for scene in doc["structure"]["scenes"] if scene["locationRootKey"]]
    for target_episode, target in all_scenes:
        key = target["locationRootKey"]
        for source_episode, source_doc in sorted(episodes.items()):
            if source_episode > target_episode or target_episode - source_episode > 1:
                continue
            for unit in source_doc["structure"]["units"]:
                if source_episode == target_episode and unit["sceneId"] == target["sceneId"]:
                    continue
                if key and key in _normal(unit["text"]):
                    target_units = [
                        item for item in episodes[target_episode]["structure"]["units"]
                        if item["sceneId"] == target["sceneId"]
                    ]
                    speaker = unit.get("speaker")
                    routes = []
                    if isinstance(speaker, str) and speaker:
                        for target_unit in target_units:
                            target_text = target_unit["text"].lstrip()
                            if target_unit.get("speaker") == speaker or target_text.startswith(speaker):
                                routes.append({"subjectText": speaker, "sourceBlockId": unit["blockId"], "targetBlockId": target_unit["blockId"]})
                    source_doc["structure"]["sceneLinks"].append({"linkId": f"{unit['blockId']}--{target['sceneId']}", "type": "explicit_location_handoff", "sourceBlockId": unit["blockId"], "sourceSceneId": unit["sceneId"], "targetSceneId": target["sceneId"], "targetEpisode": target_episode, "location": target["location"], "candidateSubjectRoutes": routes})
    possessions = [(episode, event) for episode, doc in sorted(episodes.items()) for event in doc["structure"]["possessionEvents"] if event.get("itemKey") and event.get("actor")]
    for index, (source_episode, source) in enumerate(possessions):
        for target_episode, target in possessions[index + 1:]:
            if source["itemKey"] != target["itemKey"] or source["actor"] != target["actor"]:
                continue
            episodes[source_episode]["structure"]["objectLinks"].append({"linkId": f"{source['blockId']}--{target['blockId']}", "type": "stable_object_continuity", "itemKey": source["itemKey"], "sourceBlockId": source["blockId"], "targetBlockId": target["blockId"], "targetEpisode": target_episode, "candidateSubjectRoute": {"subjectText": source["actor"], "sourceBlockId": source["blockId"], "targetBlockId": target["blockId"]}})
