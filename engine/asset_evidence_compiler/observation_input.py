"""Deterministic compiler-to-Observation input projection.

The screenplay compiler owns syntax and provenance.  This module exposes that
work to the Agent as a compact, total semantic view and derives the subjects
that must never depend on model recall (scene locations and explicit speakers).
The model still owns open-world semantic extraction such as objects, relations,
aliases and visual facts.
"""

from __future__ import annotations

from collections import OrderedDict
import re
from typing import Any


OBSERVATION_INPUT_VIEW_VERSION = 2

_BLOCK_CODES = {
    "scene_heading": "h",
    "action": "a",
    "stage_direction": "s",
    "dialogue": "d",
    "voice_dialogue": "v",
    "bracket_annotation": "b",
    "scene_cast": "c",
    "episode_preamble": "p",
    "episode_end": "e",
}
_VISIBILITY_CODES = {
    "direct_visual": "d",
    "direct_visual_candidate": "q",
    "scene_visual": "d",
    "audio_only": "a",
    "onscreen_media": "m",
    "mixed": "x",
    "structural": "s",
    "conditional": "c",
    "mixed_or_unknown": "u",
    "declared_not_visible": "n",
    "structural_not_appearance": "n",
}
_DELIVERY_CODES = {
    "in_scene": "i",
    "off_screen": "o",
    "voice_over": "v",
    "phone": "p",
    "broadcast": "b",
    "recorded_media": "r",
    "system_voice": "s",
}
_TAG_CODES = {
    "performance_action": "p",
    "object_interaction": "o",
    "appearance_state": "f",
    "camera_direction": "c",
    "screen_media": "m",
    "audio_direction": "a",
    "transition_temporal": "t",
    "production_note": "n",
    "bracket_annotation": "b",
}
_CATEGORY_CODES = {
    "character": "c",
    "creature": "r",
    "extra": "e",
    "scene": "s",
    "prop": "p",
    "unknown": "u",
}
_SMALL_GROUP_COUNTS = {"二": 2, "两": 2, "2": 2, "三": 3, "3": 3}
_INSTANCE_SUFFIXES = ("甲", "乙", "丙")


def _packet_value(packet: object, name: str, default: Any = None) -> Any:
    if isinstance(packet, dict):
        return packet.get(name, default)
    return getattr(packet, name, default)


def _block_metadata(packet: object) -> list[dict[str, Any]]:
    rows = _packet_value(packet, "block_metadata", [])
    return [dict(row) for row in rows] if isinstance(rows, (list, tuple)) else []


def _scene_metadata(packet: object) -> list[dict[str, Any]]:
    explicit = _packet_value(packet, "scene_metadata", [])
    if isinstance(explicit, (list, tuple)) and explicit:
        return [dict(row) for row in explicit]

    scene_ids = list(_packet_value(packet, "scene_ids", []))
    hints = _packet_value(packet, "structure_hints", [])
    heading_by_scene: dict[str, dict[str, Any]] = {}
    blocks = _block_metadata(packet)
    for hint in hints if isinstance(hints, (list, tuple)) else []:
        if hint.get("k") != "scene_heading":
            continue
        ordinal = int(hint["b"])
        if 1 <= ordinal <= len(blocks):
            heading_by_scene[blocks[ordinal - 1]["scene_id"]] = hint
    return [
        {
            "scene_id": scene_id,
            "ordinal": index,
            "heading": None,
            "heading_profile": heading_by_scene.get(scene_id, {}).get("profile"),
            "location": heading_by_scene.get(scene_id, {}).get("location"),
            "time": heading_by_scene.get(scene_id, {}).get("time"),
            "interior_exterior": heading_by_scene.get(scene_id, {}).get("space"),
            "declared_cast": heading_by_scene.get(scene_id, {}).get("cast", []),
        }
        for index, scene_id in enumerate(scene_ids, 1)
    ]


def _visibility(block: dict[str, Any]) -> str:
    explicit = block.get("visibility_semantics")
    if explicit:
        return str(explicit)
    block_type = block.get("block_type")
    if block_type == "action":
        return "direct_visual_candidate"
    if block_type == "dialogue":
        return (
            "direct_visual_candidate"
            if block.get("delivery_mode") in {None, "in_scene"}
            else "audio_only"
        )
    if block_type == "voice_dialogue":
        return "audio_only"
    if block_type == "scene_heading":
        return "scene_visual"
    if block_type == "scene_cast":
        return "declared_not_visible"
    if block_type in {"episode_preamble", "episode_end"}:
        return "structural_not_appearance"
    return "mixed_or_unknown"


def _explicit_small_group(
    name: str,
    scene_blocks: list[tuple[int, dict[str, Any]]],
) -> tuple[int, list[int]] | None:
    """Find a directly visible, explicit two/three-person mention.

    The compiler only expands a quantified noun phrase when the same scene
    also gives that actor phrase a stable speaker/cast surface.  This avoids
    inventing a noun boundary from arbitrary action prose while ensuring that
    visible bodies are not collapsed merely because they share one cue.
    """

    if not name:
        return None
    pattern = re.compile(
        rf"(?P<count>[二两三23])\s*(?:名|位|个)?"
        rf"[^，。！？；：\n]{{0,12}}?{re.escape(name)}"
    )
    matches: list[tuple[int, int]] = []
    for ordinal, block in scene_blocks:
        if block.get("block_type") not in {"action", "stage_direction"}:
            continue
        if _visibility(block) not in {
            "direct_visual", "direct_visual_candidate", "mixed", "mixed_or_unknown",
        }:
            continue
        text = str(block.get("raw_text") or block.get("source_text") or "")
        match = pattern.search(text)
        if match:
            matches.append((_SMALL_GROUP_COUNTS[match.group("count")], ordinal))
    if not matches:
        return None
    count = matches[0][0]
    return count, sorted({ordinal for value, ordinal in matches if value == count})


def build_deterministic_seeds(packet: object) -> list[dict[str, Any]]:
    """Return local subjects guaranteed by screenplay syntax.

    Seeds are packet-local and deliberately do not perform identity resolution.
    A cast declaration or nonvisual speaker creates an identity seed without an
    appearance; only a scene location or ordinary in-scene speaker creates a
    deterministic direct presence.
    """

    blocks = _block_metadata(packet)
    scenes = _scene_metadata(packet)
    if not blocks or not scenes:
        return []
    scene_index = {str(row["scene_id"]): index for index, row in enumerate(scenes, 1)}
    blocks_by_scene: dict[str, list[tuple[int, dict[str, Any]]]] = {
        scene_id: [] for scene_id in scene_index
    }
    for ordinal, block in enumerate(blocks, 1):
        scene_id = str(block.get("scene_id", ""))
        if scene_id in blocks_by_scene:
            blocks_by_scene[scene_id].append((ordinal, block))

    seeds: list[dict[str, Any]] = []
    for scene in scenes:
        scene_id = str(scene["scene_id"])
        index = scene_index[scene_id]
        scene_blocks = blocks_by_scene[scene_id]
        heading_ordinals = [
            ordinal for ordinal, block in scene_blocks
            if block.get("block_type") == "scene_heading"
        ]
        location = str(scene.get("location") or "").strip()
        if location and heading_ordinals:
            seeds.append({
                "key": f"seed_s{index}_place",
                "domain": "place",
                "name": location,
                "sourceCategory": "scene",
                "sceneId": scene_id,
                "sceneIndex": index,
                "presenceMode": "direct",
                "evidenceOrdinals": heading_ordinals[:1],
                "seedKind": "scene_location",
            })

        actors: OrderedDict[str, dict[str, Any]] = OrderedDict()

        def actor(name: str) -> dict[str, Any]:
            normalized = "".join(name.split()).casefold()
            if normalized not in actors:
                actors[normalized] = {
                    "name": name.strip(),
                    "direct": False,
                    "voice": False,
                    "cast": False,
                    "evidence": [],
                    "memberCount": 0,
                    "memberEvidence": [],
                }
            return actors[normalized]

        cast_ordinals = [
            ordinal for ordinal, block in scene_blocks
            if block.get("block_type") == "scene_cast"
        ]
        for name in scene.get("declared_cast") or []:
            value = str(name).strip()
            if not value or not cast_ordinals:
                continue
            row = actor(value)
            row["cast"] = True
            row["evidence"].extend(cast_ordinals)

        for ordinal, block in scene_blocks:
            name = str(block.get("speaker") or "").strip()
            if not name:
                continue
            row = actor(name)
            row["evidence"].append(ordinal)
            if block.get("delivery_mode") in {None, "in_scene"} \
                    and block.get("block_type") != "voice_dialogue":
                row["direct"] = True
            else:
                row["voice"] = True

        for row in actors.values():
            quantified = _explicit_small_group(row["name"], scene_blocks)
            if quantified is None:
                continue
            row["memberCount"], row["memberEvidence"] = quantified
            row["direct"] = True
            row["evidence"].extend(row["memberEvidence"])

        for actor_index, row in enumerate(actors.values(), 1):
            if row["direct"]:
                presence_mode = "direct"
                seed_kind = "in_scene_speaker"
            elif row["voice"]:
                presence_mode = "voice_only"
                seed_kind = "nonvisual_speaker"
            else:
                presence_mode = "mentioned"
                seed_kind = "declared_cast"
            group_key = f"seed_s{index}_actor_{actor_index}"
            seeds.append({
                "key": group_key,
                "domain": "actor",
                "name": row["name"],
                "sourceCategory": "extra" if row["memberCount"] else "unknown",
                "sceneId": scene_id,
                "sceneIndex": index,
                "presenceMode": presence_mode,
                "evidenceOrdinals": sorted(set(row["evidence"])),
                "seedKind": "visible_group" if row["memberCount"] else seed_kind,
            })
            for member_index in range(row["memberCount"]):
                seeds.append({
                    "key": f"{group_key}_member_{member_index + 1}",
                    "domain": "actor",
                    "name": f"{row['name']}{_INSTANCE_SUFFIXES[member_index]}",
                    "sourceCategory": "extra",
                    "sceneId": scene_id,
                    "sceneIndex": index,
                    "presenceMode": "direct",
                    "evidenceOrdinals": list(row["memberEvidence"]),
                    "seedKind": "visible_group_member",
                    "memberOfKey": group_key,
                    "memberIndex": member_index + 1,
                })
    return seeds


def build_observation_input_view(packet: object) -> dict[str, Any]:
    """Project every compiler block into a fixed-layout, compact Agent view."""

    blocks = _block_metadata(packet)
    block_ids = list(_packet_value(packet, "block_ids", []))
    if len(blocks) != len(block_ids):
        raise ValueError("Observation input needs complete block metadata")
    scenes = _scene_metadata(packet)
    scene_indexes = {str(row["scene_id"]): index for index, row in enumerate(scenes, 1)}
    heading_ordinals = {
        str(block["scene_id"]): ordinal
        for ordinal, block in enumerate(blocks, 1)
        if block.get("block_type") == "scene_heading"
    }

    speakers: list[str] = []
    speaker_indexes: dict[str, int] = {}
    cues: list[str] = []
    cue_indexes: dict[str, int] = {}

    def intern(value: str | None, values: list[str], indexes: dict[str, int]) -> int:
        text = str(value or "").strip()
        if not text:
            return 0
        if text not in indexes:
            values.append(text)
            indexes[text] = len(values)
        return indexes[text]

    block_rows: list[list[object]] = []
    for ordinal, block in enumerate(blocks, 1):
        scene_id = str(block.get("scene_id", ""))
        if scene_id not in scene_indexes:
            raise ValueError("Block references a scene outside its packet")
        tags = "".join(
            _TAG_CODES[tag]
            for tag in block.get("direction_tags") or []
            if tag in _TAG_CODES
        )
        block_rows.append([
            ordinal,
            scene_indexes[scene_id],
            _BLOCK_CODES.get(str(block.get("block_type")), "u"),
            _VISIBILITY_CODES.get(_visibility(block), "u"),
            intern(block.get("speaker"), speakers, speaker_indexes),
            _DELIVERY_CODES.get(str(block.get("delivery_mode") or ""), ""),
            tags,
            intern(block.get("performance_cue"), cues, cue_indexes),
            "f" if block.get("visual_change_candidate") else "",
        ])

    scene_rows = [
        [
            index,
            heading_ordinals.get(str(scene["scene_id"]), 0),
            scene.get("location"),
            scene.get("time"),
            scene.get("interior_exterior"),
        ]
        for index, scene in enumerate(scenes, 1)
    ]
    seed_rows = [
        [
            seed["key"],
            {"actor": "a", "object": "o", "place": "p"}[seed["domain"]],
            seed["name"],
            _CATEGORY_CODES[seed["sourceCategory"]],
            seed["sceneIndex"],
            {"direct": "d", "voice_only": "v", "mentioned": "m"}[seed["presenceMode"]],
            seed["evidenceOrdinals"],
        ]
        for seed in build_deterministic_seeds(packet)
    ]
    return {
        "inputViewVersion": OBSERVATION_INPUT_VIEW_VERSION,
        "p": _packet_value(packet, "packet_id"),
        "n": len(block_ids),
        "sc": scene_rows,
        "sp": speakers,
        "pc": cues,
        "b": block_rows,
        "z": seed_rows,
    }


def validate_appearance_evidence(
    packet: object,
    *,
    subject_key: str | None = None,
    subject_domain: str,
    presence_mode: str,
    ordinals: list[int],
) -> str:
    """Validate scene locality and compiler visibility for one appearance."""

    block_ids = list(_packet_value(packet, "block_ids", []))
    if not ordinals or any(value < 1 or value > len(block_ids) for value in ordinals):
        raise ValueError("appearance contains an invalid block ordinal")
    scene_ids = {block_ids[value - 1].rsplit("-B", 1)[0] for value in ordinals}
    if len(scene_ids) != 1:
        raise ValueError("appearance evidence cannot cross scene boundaries")
    scene_id = next(iter(scene_ids))

    blocks = _block_metadata(packet)
    if len(blocks) != len(block_ids):
        return scene_id
    evidence = [blocks[value - 1] for value in ordinals]

    def supports_direct(block: dict[str, Any]) -> bool:
        visibility = _visibility(block)
        if visibility in {"direct_visual", "direct_visual_candidate", "mixed", "mixed_or_unknown"}:
            return True
        if block.get("block_type") == "dialogue" and block.get("delivery_mode") in {None, "in_scene"}:
            return subject_domain == "actor"
        if block.get("block_type") == "scene_heading":
            return subject_domain == "place"
        # Media/audio classify the dominant event in the block, not every
        # physical noun.  A visible phone, screen, notice, speaker or other
        # carrier may still be a direct object while its content is
        # clear-media/audio-only.  Actor/place appearances remain forbidden.
        if (
            subject_domain == "object"
            and block.get("block_type") in {"action", "stage_direction"}
            and visibility in {"onscreen_media", "audio_only"}
        ):
            return True
        return False

    def supports_media(block: dict[str, Any]) -> bool:
        return _visibility(block) in {"onscreen_media", "mixed", "mixed_or_unknown"}

    compatible = (
        any(supports_direct(block) for block in evidence)
        if presence_mode == "direct"
        else any(supports_media(block) for block in evidence)
    )
    if not compatible:
        context = [
            f"{value}:{evidence[position].get('block_type')}:{_visibility(evidence[position])}"
            for position, value in enumerate(ordinals)
        ]
        label = f" for {subject_key}" if subject_key else ""
        raise ValueError(
            f"{presence_mode} appearance{label} at {context} is incompatible "
            "with compiler visibility"
        )
    return scene_id


__all__ = [
    "OBSERVATION_INPUT_VIEW_VERSION",
    "build_deterministic_seeds",
    "build_observation_input_view",
    "validate_appearance_evidence",
]
