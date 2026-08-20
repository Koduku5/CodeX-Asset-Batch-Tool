"""Deterministic compiler-to-Observation input projection.

The compiler owns every fact which can be read from screenplay syntax without
semantic guesswork: scene setting, dialogue speakers, direct action mentions,
small explicit groups, explicit object/wardrobe candidates and the unambiguous
action relations between them.  The Agent receives that ledger as read-only
input.  It resolves identity/category/visual semantics and fills genuine
open-world gaps; it must not redo the mechanical first pass.
"""

from __future__ import annotations

import re
from typing import Any

from .clause_evidence import compile_block_clause_evidence, compile_packet_semantics
from .semantic_contract import CLAUSE_EVIDENCE_VERSION, OBSERVATION_INPUT_VIEW_VERSION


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
_CHINESE_COUNTS = {
    "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5,
    "六": 6, "七": 7, "八": 8, "九": 9, "十": 10,
}
_INSTANCE_SUFFIXES = ("甲", "乙", "丙")
_DIRECT_VISIBILITY = {"direct_visual", "direct_visual_candidate", "mixed", "mixed_or_unknown"}
_ACTION_ACTOR_RE = re.compile(
    r"(?:^|[，。；;])\s*(?P<actor>[\u4e00-\u9fffA-Za-z0-9·]{1,12}?)"
    r"(?:突然|猛地|缓缓|立刻|正)?"
    r"(?:从[\u4e00-\u9fffA-Za-z0-9·]{1,8})?"
    r"(?P<verb>推门而入|破门而入|走入|走进|走出|滑入|滑出|进入|离开|冲入|跑入|跑进|"
    r"现身|出现|站在|坐在|跪在|躲在|跟着|跟随|提着|拿着|握着|抓着|抱着|"
    r"背着|扛着|穿着|身穿|戴着|披着|换上|拿出|掏出|取出|拿起|捡起)"
)
_GROUP_RE = re.compile(
    r"(?P<count>[一二两三四五六七八九十\d]+)\s*(?:名|位|个)\s*"
    r"(?P<name>[\u4e00-\u9fffA-Za-z0-9·]{1,14}?)(?=推开|走入|走进|走出|走到|进入|"
    r"离开|冲入|跑入|跑进|跟着|跟随|站在|守在|出现|现身|分别|各自)"
)
_HOLDING_RE = re.compile(
    r"(?P<actor>[\u4e00-\u9fffA-Za-z0-9·]{1,12}?)(?:正|一直)?"
    r"(?P<verb>提着|拿着|握着|抓着|抱着|背着|扛着|拖回|拿起|捡起|取出|掏出|拿出)"
    r"(?P<object>[^，。；;！!？?]{1,18})"
)
_PUT_RE = re.compile(
    r"(?:把|将)(?P<object>[^，。；;！!？?]{1,18}?)"
    r"(?P<verb>塞进|放进|收进|递给|交给|塞给|抢走|放下|放到|摆在|拍在|挂在|系在)"
)
_WARDROBE_RE = re.compile(
    r"(?P<actor>[\u4e00-\u9fffA-Za-z0-9·]{1,12}?)(?:正|已)?"
    r"(?P<verb>穿着|身穿|戴着|披着|换上|穿上|戴上|披上)"
    r"(?P<object>[^，。；;！!？?]{1,18})"
)
_OBJECT_SUFFIX_RE = re.compile(
    r"(?:钥匙|船票|信袋|告示|斗篷|工装|护目镜|眼镜|靴|钟壳|记录册|怀表|表芯|"
    r"死亡证明|值勤记录|调度记录页|记录页|账页|账册|印泥|印章|胸花|胸针|徽章|"
    r"信号旗|信号板|请柬|通行证|长袍|制服|围巾|灯座|灯芯|碎片|栈道|木门|锈锁|"
    r"通风窗|窄梯|柜台|箱|盒|瓶|杯|碗|刀|剑|枪|书|册|纸|镜|面具|手套|外套|"
    r"披风|手机|屏幕|电脑|桌|椅|床|门|窗|梯|封角|铜钱|硬币|尸体|血迹)"
)
_ENTRY_VERBS = {"推门而入", "破门而入", "走入", "走进", "滑入", "滑出", "进入", "冲入", "跑入", "跑进", "现身", "出现"}
_EXIT_VERBS = {"走出", "离开"}
_HOLDING_VERBS = {"提着", "拿着", "握着", "抓着", "抱着", "背着", "扛着", "拖回", "拿起", "捡起", "取出", "掏出", "拿出"}
_CLOTHING_VERBS = {"穿着", "身穿", "戴着", "披着", "换上", "穿上", "戴上", "披上"}
_OBJECT_PREFIX_RE = re.compile(r"^(?:一|两|三|数|几)?(?:枚|把|只|件|套|张|本|个|台|部|柄|块|串|盏|面|支)?")
_OBJECT_STOP_RE = re.compile(
    r"(?:，|。|；|！|？|并|然后|后又|同时|转身|回头|看向|朝着|"
    r"停住|站住|顿住|停下|走入|走进|走出|跑入|跑进|离开|现身|出现).*$"
)
_INVALID_OBJECT_SURFACES = {"他", "她", "它", "自己", "手", "手中", "身后", "门", "门口", "原地"}
_NOUN_LEFT_BREAKS = frozenset("，。；;！!？?：:把将拿提递塞收取出换穿戴披叠拖扭推开关从到向看起了回进见着在用抬手嵌和与及是")
_AUDIO_SPEAKER_CONTEXT_RE = re.compile(
    r"(?:声音|话音|广播|录音|画外音).{0,18}(?:传来|传出|响起|传遍|播出|播放)|"
    r"(?:传来|传出|响起|传遍|播出|播放).{0,18}(?:声音|话音|广播|录音|画外音)"
)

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


def _count(value: str) -> int | None:
    value = value.strip()
    if value.isdigit():
        return int(value)
    return _CHINESE_COUNTS.get(value)


def _surface(value: str) -> str | None:
    """Keep a concrete noun phrase, without pretending to solve its identity."""

    value = _OBJECT_STOP_RE.sub("", value).strip().strip("：:、，。；;！!？? ")
    value = _OBJECT_PREFIX_RE.sub("", value).strip()
    value = re.sub(r"^(?:他|她|它|那件|这件|该件)", "", value).strip()
    if not value or len(value) > 18 or value in _INVALID_OBJECT_SURFACES:
        return None
    if any(token in value for token in ("地", "起来", "过去", "回来", "一下")):
        return None
    return value


def _actor_surface(value: str) -> str | None:
    """Reject grammatical/locative prefixes accidentally captured as actors."""

    raw = value.strip()
    if raw in {"他", "她", "它", "其", "有人"}:
        return None
    if raw[:1] in {"他", "她", "它"} and any(token in raw[1:] for token in "从向把将在到用朝跟和与"):
        return None
    if any(token in raw for token in ("从柜", "从门", "从箱", "从桌", "从怀", "从袖")):
        return None
    value = _surface(raw)
    if value in {"从柜中", "从门后", "从箱中", "从桌上", "从怀里", "从袖中"}:
        return None
    return value


def _candidate_span(text: str, value: str) -> tuple[int, int] | None:
    start = text.find(value)
    return None if start < 0 else (start, start + len(value))


def _noun_candidates(text: str) -> list[str]:
    """Return direct-object noun phrases from explicit measure words/suffixes.

    Chinese has no whitespace noun boundaries, so this deliberately emits
    *candidates*, never an ontology or production decision.  A measure word is
    high-confidence; suffix recovery covers unmeasured wardrobe/facility nouns
    in action prose.  Contained strings are removed in favour of the longest
    phrase from the same block.
    """

    values: list[str] = []
    for match in _OBJECT_SUFFIX_RE.finditer(text):
        limit = max(0, match.start() - 12)
        start = match.start()
        while start > limit and text[start - 1] not in _NOUN_LEFT_BREAKS:
            start -= 1
        value = _surface(text[start:match.end()])
        if value:
            values.append(value)
    retained: list[str] = []
    for value in sorted(set(values), key=lambda item: (-len(item), item)):
        if any(value in existing for existing in retained):
            continue
        retained.append(value)
    return retained


def _visible_action(block: dict[str, Any]) -> bool:
    return (
        block.get("block_type") in {"action", "stage_direction", "bracket_annotation"}
        and _visibility(block) in _DIRECT_VISIBILITY | {"onscreen_media"}
    )


def _speaker_is_audio_only(
    name: str,
    *,
    previous_block: dict[str, Any] | None,
) -> bool:
    """Interpret an adjacent explicit audio cue without changing parser output.

    Short-drama scripts often put ``某人的声音从设备里传来`` immediately
    before a normal ``某人：...`` dialogue line.  The parser preserves the
    dialogue structure; the Observation projection owns visibility semantics.
    """

    if not previous_block:
        return False
    text = str(
        previous_block.get("direction_text")
        or previous_block.get("source_text")
        or previous_block.get("raw_text")
        or ""
    )
    if not text or not _AUDIO_SPEAKER_CONTEXT_RE.search(text):
        return False
    return name in text or any(
        token in text for token in ("广播员", "播音员", "系统音", "电话那头")
    )


def build_deterministic_ledger(packet: object) -> dict[str, list[dict[str, Any]]]:
    """Compile explicit screenplay facts and resolvable mentions before Agent work.

    Every row stays packet-local and is backed by one or more block ordinals.
    The ledger intentionally favours false *candidates* over missed visible
    mentions.  It never asserts cross-scene identity, production eligibility or
    a visual-form split.
    """

    blocks = _block_metadata(packet)
    scenes = _scene_metadata(packet)
    if not blocks or not scenes:
        return {"seeds": [], "candidateMentions": [], "facts": [], "relations": []}
    scene_index = {str(row["scene_id"]): index for index, row in enumerate(scenes, 1)}
    blocks_by_scene: dict[str, list[tuple[int, dict[str, Any]]]] = {scene_id: [] for scene_id in scene_index}
    for ordinal, block in enumerate(blocks, 1):
        scene_id = str(block.get("scene_id", ""))
        if scene_id in blocks_by_scene:
            blocks_by_scene[scene_id].append((ordinal, block))

    seeds: list[dict[str, Any]] = []
    mentions: list[dict[str, Any]] = []
    local_facts: list[dict[str, Any]] = []
    local_relations: list[dict[str, Any]] = []
    by_identity: dict[tuple[str, str, str], dict[str, Any]] = {}

    def add_seed(
        *, scene_id: str, domain: str, name: str, category: str,
        presence: str, ordinal: int, kind: str, member_of: str | None = None,
        member_index: int | None = None,
    ) -> dict[str, Any]:
        normalized = "".join(name.split()).casefold()
        key = (scene_id, domain, normalized)
        row = by_identity.get(key)
        if row is None:
            index = scene_index[scene_id]
            ordinal_in_domain = 1 + sum(
                1 for value in seeds
                if value["sceneId"] == scene_id and value["domain"] == domain
            )
            row = {
                "key": f"seed_s{index}_{domain}_{ordinal_in_domain}",
                "domain": domain, "name": name, "sourceCategory": category,
                "sceneId": scene_id, "sceneIndex": index, "presenceMode": presence,
                "evidenceOrdinals": [], "seedKind": kind,
            }
            if member_of:
                row["memberOfKey"] = member_of
                row["memberIndex"] = member_index
            seeds.append(row)
            by_identity[key] = row
        row["evidenceOrdinals"].append(ordinal)
        if presence == "direct":
            if row["presenceMode"] != "direct":
                row["seedKind"] = kind
            row["presenceMode"] = "direct"
        elif presence == "voice_only" and row["presenceMode"] == "mentioned":
            row["seedKind"] = kind
            row["presenceMode"] = "voice_only"
        return row

    def note_mention(seed: dict[str, Any], ordinal: int, text: str, *, hints: list[str]) -> None:
        span = _candidate_span(text, seed["name"])
        mentions.append({
            "candidateKey": seed["key"], "blockOrdinal": ordinal,
            "charStart": None if span is None else span[0],
            "charEnd": None if span is None else span[1], "typeHints": hints,
        })

    # Structure-derived scene setting, cast and dialogue are exact source facts.
    for scene in scenes:
        scene_id = str(scene["scene_id"])
        scene_blocks = blocks_by_scene[scene_id]
        heading_ordinals = [ordinal for ordinal, block in scene_blocks if block.get("block_type") == "scene_heading"]
        location = str(scene.get("location") or "").strip()
        if location and heading_ordinals:
            place = add_seed(
                scene_id=scene_id, domain="place", name=location, category="scene",
                presence="direct", ordinal=heading_ordinals[0], kind="scene_location",
            )
            note_mention(place, heading_ordinals[0], str(blocks[heading_ordinals[0] - 1].get("source_text") or ""), hints=["scene", "location"])
        cast_ordinals = [ordinal for ordinal, block in scene_blocks if block.get("block_type") == "scene_cast"]
        for name in scene.get("declared_cast") or []:
            value = str(name).strip()
            if value and cast_ordinals:
                actor = add_seed(
                    scene_id=scene_id, domain="actor", name=value, category="unknown",
                    presence="mentioned", ordinal=cast_ordinals[0], kind="declared_cast",
                )
                note_mention(actor, cast_ordinals[0], str(blocks[cast_ordinals[0] - 1].get("source_text") or ""), hints=["actor", "declared_cast"])
        for scene_block_index, (ordinal, block) in enumerate(scene_blocks):
            name = str(block.get("speaker") or "").strip()
            if not name:
                continue
            previous_block = (
                scene_blocks[scene_block_index - 1][1]
                if scene_block_index > 0 else None
            )
            direct = (
                block.get("delivery_mode") in {None, "in_scene"}
                and block.get("block_type") != "voice_dialogue"
                and not _speaker_is_audio_only(
                    name,
                    previous_block=previous_block,
                )
            )
            actor = add_seed(
                scene_id=scene_id, domain="actor", name=name, category="unknown",
                presence="direct" if direct else "voice_only", ordinal=ordinal,
                kind="in_scene_speaker" if direct else "nonvisual_speaker",
            )
            note_mention(actor, ordinal, str(block.get("source_text") or ""), hints=["actor", "dialogue_speaker"])

    for ordinal, block in enumerate(blocks, 1):
        if not _visible_action(block):
            continue
        scene_id = str(block["scene_id"])
        text = str(block.get("direction_text") or block.get("source_text") or "")
        source_text = str(block.get("source_text") or text)
        # Known speakers/cast names occurring in visible action receive a local
        # appearance fact; no identity claim is made across scenes.
        action_actor: dict[str, Any] | None = None
        for seed in list(seeds):
            if seed["sceneId"] == scene_id and seed["domain"] == "actor" and seed["name"] in text:
                seed["evidenceOrdinals"].append(ordinal)
                seed["presenceMode"] = "direct"
                note_mention(seed, ordinal, source_text, hints=["actor", "action_subject"])
                action_actor = seed
                break
        group_match = _GROUP_RE.search(text)
        if group_match:
            count = _count(group_match.group("count"))
            name = _surface(group_match.group("name"))
            if count and name:
                # Prefer an explicitly declared/dialogue group surface ("巡灯员")
                # over the longer prose modifier ("夜航局巡灯员").  The modifier
                # stays in the evidence text; the local key stays stable.
                existing_groups = [
                    seed for seed in seeds
                    if seed["sceneId"] == scene_id and seed["domain"] == "actor"
                    and (name.endswith(seed["name"]) or seed["name"].endswith(name))
                ]
                group = max(existing_groups, key=lambda seed: len(seed["name"])) if existing_groups else add_seed(
                    scene_id=scene_id, domain="actor", name=name, category="extra",
                    presence="direct", ordinal=ordinal, kind="visible_group",
                )
                group["sourceCategory"] = "extra"
                group["presenceMode"] = "direct"
                if ordinal not in group["evidenceOrdinals"]:
                    group["evidenceOrdinals"].append(ordinal)
                note_mention(
                    group, ordinal, source_text,
                    hints=["actor", "group", "explicit_count"],
                )
                local_facts.append({
                    "kind": "script", "subjectKey": group["key"], "predicate": "explicit_count",
                    "statement": f"明确数量：{count}名{name}", "evidenceOrdinals": [ordinal],
                })
                # The fact ledger retains every explicitly counted visual body;
                # production may later collapse these into one crowd reference.
                if 2 <= count <= len(_INSTANCE_SUFFIXES):
                    for index in range(count):
                        member = add_seed(
                            scene_id=scene_id, domain="actor", name=f"{group['name']}{_INSTANCE_SUFFIXES[index]}",
                            category="extra", presence="direct", ordinal=ordinal,
                            kind="visible_group_member", member_of=group["key"], member_index=index + 1,
                        )
                        note_mention(
                            member, ordinal, source_text,
                            hints=["actor", "group_member", "explicit_count"],
                        )
                action_actor = group
        actor_match = _ACTION_ACTOR_RE.search(text)
        if action_actor is None and actor_match:
            name = _actor_surface(actor_match.group("actor"))
            if name:
                action_actor = add_seed(
                    scene_id=scene_id, domain="actor", name=name, category="unknown",
                    presence="direct", ordinal=ordinal, kind="explicit_action_actor",
                )
                note_mention(
                    action_actor, ordinal, source_text,
                    hints=["actor", "action_subject"],
                )
        if action_actor and actor_match:
            verb = actor_match.group("verb")
            if verb in _ENTRY_VERBS | _EXIT_VERBS:
                local_facts.append({
                    "kind": "script", "subjectKey": action_actor["key"],
                    "predicate": "enter" if verb in _ENTRY_VERBS else "leave",
                    "statement": f"{verb}：{text}", "evidenceOrdinals": [ordinal],
                })

        object_rows: list[tuple[str, str]] = []
        for match in _HOLDING_RE.finditer(text):
            value = _surface(match.group("object"))
            if value:
                object_rows.append((match.group("verb"), value))
        for match in _PUT_RE.finditer(text):
            value = _surface(match.group("object"))
            if value:
                object_rows.append((match.group("verb"), value))
        for match in _WARDROBE_RE.finditer(text):
            value = _surface(match.group("object"))
            if value:
                object_rows.append((match.group("verb"), value))
        # A visible noun need not participate in a verb relation ("灰斗篷被叠
        # 好", "墙边的告示", "两条栈道").  These are *resolvable mentions*,
        # not deterministic subjects: the Agent decides whether context makes
        # them a visible object, wardrobe, fixed facility or non-asset.  This
        # prevents weak lexical hits from silently becoming formal props.
        existing_values = {value for _, value in object_rows}
        for candidate_index, value in enumerate(_noun_candidates(text), 1):
            if value in existing_values:
                continue
            span = _candidate_span(source_text, value)
            mentions.append({
                "candidateKey": f"cand_s{scene_index[scene_id]}_b{ordinal}_noun_{candidate_index}",
                "blockOrdinal": ordinal,
                "charStart": None if span is None else span[0],
                "charEnd": None if span is None else span[1],
                "typeHints": ["object", "noun_span", "needs_context"],
            })
        for verb, value in object_rows:
            obj = add_seed(
                scene_id=scene_id, domain="object", name=value, category="prop",
                presence="direct", ordinal=ordinal,
                kind="wardrobe_candidate" if verb in _CLOTHING_VERBS else "explicit_object_candidate",
            )
            note_mention(
                obj, ordinal, source_text,
                hints=[
                    "wardrobe" if verb in _CLOTHING_VERBS else "object",
                    "explicit_action_object",
                ],
            )
            if action_actor:
                local_relations.append({
                    "sourceSubjectKey": action_actor["key"],
                    "predicate": "wears" if verb in _CLOTHING_VERBS else ("holding" if verb in _HOLDING_VERBS else "transfers_or_places"),
                    "targetSubjectKey": obj["key"], "statement": f"{verb}：{text}",
                    "evidenceOrdinals": [ordinal],
                })

    # Source facts are materialized locally, so an empty Agent receipt still
    # preserves deterministic scene, appearance, dialogue and count evidence.
    for seed in seeds:
        seed["evidenceOrdinals"] = sorted(set(seed["evidenceOrdinals"]))
        local_facts.append({
            "kind": "script", "subjectKey": seed["key"],
            "predicate": (
                "explicit_visual_mention" if seed["presenceMode"] == "direct"
                else "voice_mention" if seed["presenceMode"] == "voice_only"
                else "declared_or_mentioned"
            ),
            "statement": f"{seed['seedKind']}：{seed['name']}",
            "evidenceOrdinals": list(seed["evidenceOrdinals"]),
        })
    for row in mentions:
        row["typeHints"] = sorted(set(row["typeHints"]))
    return {"seeds": seeds, "candidateMentions": mentions, "facts": local_facts, "relations": local_relations}


def build_deterministic_seeds(packet: object) -> list[dict[str, Any]]:
    """Return the deterministic Seed subset for schema and rehydration code."""

    return build_deterministic_ledger(packet)["seeds"]


def build_observation_input_view(
    packet: object,
    *,
    semantic: dict[str, Any] | None = None,
    ledger: dict[str, list[dict[str, Any]]] | None = None,
) -> dict[str, Any]:
    """Project compiler structure plus the read-only Fact/Candidate IR.

    ``df`` contains deterministic facts and relations as ordinal-backed rows;
    ``cm`` is the noun/actor mention index. ``cl/ev/ar/sa`` add lossless clause
    scopes plus advisory local assertions; they do not replace Agent semantic
    adjudication.  The original screenplay remains in ``script`` for
    open-world supplementation and correction.
    """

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
    ledger = ledger or build_deterministic_ledger(packet)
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
        for seed in ledger["seeds"]
    ]
    mention_rows = [
        [
            row["candidateKey"], row["blockOrdinal"], row["charStart"], row["charEnd"],
            row["typeHints"],
        ]
        for row in ledger["candidateMentions"]
    ]
    fact_rows = [
        [
            row["kind"], row["subjectKey"], row["predicate"], row["statement"],
            row["evidenceOrdinals"],
        ]
        for row in ledger["facts"]
    ]
    relation_rows = [
        [
            row["sourceSubjectKey"], row["predicate"], row["targetSubjectKey"],
            row["statement"], row["evidenceOrdinals"],
        ]
        for row in ledger["relations"]
    ]
    clause_rows: list[list[object]] = []
    event_rows: list[list[object]] = []
    argument_rows: list[list[object]] = []
    assertion_rows: list[list[object]] = []
    semantic = semantic or compile_packet_semantics(
        blocks,
        candidate_mentions=ledger["candidateMentions"],
    )
    clause_indexes = {
        str(row["clauseId"]): index
        for index, row in enumerate(semantic["clauses"], 1)
    }
    event_indexes = {
        str(row["eventId"]): index
        for index, row in enumerate(semantic["events"], 1)
    }
    clause_rows = [
        [
            clause_indexes[str(row["clauseId"])], row["blockOrdinal"],
            row["semanticStart"], row["semanticEnd"],
            row["sourceStart"], row["sourceEnd"],
        ]
        for row in semantic["clauses"]
    ]
    # Visibility/delivery live only in `sa`; `ev` carries hierarchy and
    # non-duplicated parser tags so the prompt does not pay twice.
    event_rows = [
        [
            event_indexes[str(row["eventId"])],
            clause_indexes[str(row["clauseId"])],
            "".join(
                _TAG_CODES[tag]
                for tag in row.get("tags") or []
                if tag in _TAG_CODES
            ),
        ]
        for row in semantic["events"]
    ]
    argument_rows = [
        [
            row.get("candidateKey"),
            event_indexes[str(row["eventId"])],
            row["sourceStart"], row["sourceEnd"], row.get("role") or "",
        ]
        for row in semantic["arguments"]
    ]
    assertion_rows = [
        [
            event_indexes[str(row["eventId"])],
            row.get("subjectKey"),
            {"PARSER_RULE": "p", "LOCAL_RULE": "l"}.get(row["producer"], "u"),
            {"HARD": "h", "ADVISORY": "a"}.get(row["authority"], "u"),
            {"EVENT_MODALITY": "m", "DELIVERY": "d", "SUBJECT_PRESENCE": "p"}
            .get(row["predicate"], "u"),
            row["value"],
            {"SUPPORT": "s", "REFUTE": "r", "ABSTAIN": "a"}
            .get(row["stance"], "a"),
        ]
        for row in semantic["assertions"]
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
        "cm": mention_rows,
        "df": fact_rows,
        "dr": relation_rows,
        "cv": CLAUSE_EVIDENCE_VERSION,
        "cl": clause_rows,
        "ev": event_rows,
        "ar": argument_rows,
        "sa": assertion_rows,
    }


def validate_appearance_evidence(
    packet: object,
    *,
    subject_key: str | None = None,
    subject_surface: str | None = None,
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

    def has_explicit_actor_action(block: dict[str, Any]) -> bool:
        """Recover a visible actor clause hidden by block-level audio routing.

        ``visibility_semantics`` describes the dominant event of a whole source
        block.  A trailing voice cue can therefore classify a multi-sentence
        action block as ``audio_only`` even when an earlier sentence contains a
        concrete actor action.  This fallback stays subject-specific and
        clause-local so a nearby ``X's voice is heard`` clause cannot become a
        visual appearance.
        """

        if subject_domain != "actor" or not subject_surface:
            return False
        if block.get("block_type") not in {"action", "stage_direction"}:
            return False
        surface = re.sub(r"\s+", "", subject_surface)
        if not surface:
            return False
        compiled = compile_block_clause_evidence(block, block_ordinal=1)
        semantic = str(compiled["semanticText"])
        for event in compiled["events"]:
            clause = semantic[int(event["semanticStart"]):int(event["semanticEnd"])]
            compact = re.sub(r"\s+", "", clause)
            if surface not in compact or _AUDIO_SPEAKER_CONTEXT_RE.search(compact):
                continue
            if event["visibility"] in {
                "direct_visual", "direct_visual_candidate", "mixed",
                "mixed_or_unknown",
            }:
                return True
        return False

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
        if visibility == "audio_only" and has_explicit_actor_action(block):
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
    "build_deterministic_ledger",
    "build_deterministic_seeds",
    "build_observation_input_view",
    "validate_appearance_evidence",
]
