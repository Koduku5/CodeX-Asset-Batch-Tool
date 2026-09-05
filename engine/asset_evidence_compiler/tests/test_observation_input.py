from __future__ import annotations

import tempfile
import unittest
from copy import deepcopy
from pathlib import Path

from jsonschema import Draft202012Validator, ValidationError

from engine.asset_evidence_compiler.clause_evidence import compile_packet_semantics
from engine.asset_evidence_compiler.observation_delta_v3 import observation_delta_v3_schema
from engine.asset_evidence_compiler.observation_receipt_builder import build_observation_receipt
from engine.asset_evidence_compiler.observation_delta_v3_prompt import (
    build_observation_delta_v3_prompt,
)
from engine.asset_evidence_compiler.observation_input import (
    _noun_candidates,
    build_deterministic_ledger,
    build_deterministic_seeds,
    build_observation_input_view,
)
from engine.asset_evidence_compiler.receipt_validation import (
    validate_observation_receipt,
)
from engine.asset_evidence_compiler.screenplay_parser import (
    build_scene_packets,
    parse_screenplay,
)
from engine.asset_evidence_compiler.short_drama_grammar import compile_action_line


def _empty_wire(packet_id: str) -> dict:
    return {
        "v": 3,
        "k": "observation_delta_v3", "n": [],
        "p": packet_id,
        "h": [],
        "y": [],
        "o": [],
        "f": [],
        "r": [],
        "e": [],
        "x": [],
        "u": [],
        "s": [],
    }


def _test_semantics(packet: dict) -> dict:
    metadata = packet.get("block_metadata")
    if not metadata:
        metadata = [
            {
                "block_id": block_id,
                "block_type": "action",
                "source_text": line.split("]", 1)[-1],
                "direction_text": line.split("]", 1)[-1],
                "visibility_semantics": "direct_visual",
            }
            for block_id, line in zip(
                packet["block_ids"], str(packet["text"]).splitlines(), strict=True,
            )
        ]
    return compile_packet_semantics(metadata)


def _v3_fixture(wire: dict, semantic: dict) -> dict:
    """Upgrade historical block-scoped test atoms to the sole V3 contract."""

    value = deepcopy(wire)
    value["v"] = 3
    value["k"] = "observation_delta_v3"
    value.setdefault("s", [])
    events_by_block: dict[int, list[int]] = {}
    for event_ordinal, event in enumerate(semantic["events"], 1):
        events_by_block.setdefault(int(event["blockOrdinal"]), []).append(event_ordinal)
    for owner in [*(value.get("h") or []), *(value.get("o") or [])]:
        for appearance in owner.get("p") or []:
            if "b" in appearance:
                appearance["e"] = [
                    event
                    for block in appearance.pop("b")
                    for event in events_by_block[int(block)]
                ]
            for cue in appearance.get("q") or []:
                if "b" in cue:
                    cue["e"] = [
                        event
                        for block in cue.pop("b")
                        for event in events_by_block[int(block)]
                    ]
    return value


def _block_ordinal_fixture_schema(packet: dict) -> dict:
    semantic = _test_semantics(packet)
    schema = deepcopy(observation_delta_v3_schema(packet, semantic))
    block_refs = {
        "type": "array", "minItems": 1,
        "items": {"type": "integer", "enum": list(range(1, len(packet["block_ids"]) + 1))},
        "uniqueItems": True,
    }
    for definition in (schema["$defs"]["appearance"], schema["$defs"]["cue"]):
        definition["required"] = [
            "b" if value == "e" else value for value in definition["required"]
        ]
        definition["properties"]["b"] = block_refs
        definition["properties"].pop("e", None)
    return schema


def _build_block_ordinal_fixture(wire: dict, packet: dict) -> dict:
    semantic = _test_semantics(packet)
    return build_observation_receipt(
        _v3_fixture(wire, semantic), packet, semantic=semantic,
    )


def _event_ordinal(semantic: dict, text: str) -> int:
    blocks = {
        int(row["blockOrdinal"]): str(row["sourceText"])
        for row in semantic["blocks"]
    }
    for ordinal, event in enumerate(semantic["events"], 1):
        source = blocks[int(event["blockOrdinal"])]
        if text in source[int(event["sourceStart"]):int(event["sourceEnd"])]:
            return ordinal
    raise AssertionError(f"event text not found: {text}")


class ObservationInputTest(unittest.TestCase):
    def _packet(self):
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary) / "script.md"
            source.write_text(
                "第1集\n"
                "1-1 夜/外 仓库门口\n"
                "人物：林墨、未出场者\n"
                "林墨：门已经开了。\n"
                "老周（OS）：别进去！\n"
                "林墨把沾血的钥匙塞进口袋。\n"
                "手机屏幕显示通缉令。\n"
                "1-2 日/内 仓库\n"
                "魏鹤：你来晚了。\n"
                "门外传来脚步声。\n",
                encoding="utf-8",
            )
            document = parse_screenplay(source)
        return build_scene_packets(document)[0]

    def test_ordinary_action_uses_the_stage_routing_vocabulary(self) -> None:
        direct = compile_action_line("林墨把钥匙塞进口袋。")
        audio = compile_action_line("门外传来脚步声。")
        media = compile_action_line("手机屏幕显示通缉令。")
        self.assertEqual(direct["visibilitySemantics"], "direct_visual")
        self.assertIn("object_interaction", direct["directionTags"])
        self.assertEqual(audio["visibilitySemantics"], "audio_only")
        self.assertEqual(media["visibilitySemantics"], "onscreen_media")

    def test_named_documents_and_marks_are_deterministic_noun_candidates(self) -> None:
        values = _noun_candidates(
            "她从柜中取出两份卷宗。一份是沈砚的死亡证明，"
            "另一份是黑潮火灾当晚的值勤记录。"
        )
        self.assertIn("沈砚的死亡证明", values)
        self.assertIn("黑潮火灾当晚的值勤记录", values)
        marks = _noun_candidates(
            "叶蘅翻开黑潮账页，将残缺印泥与死亡证明上的鸦形印章并在一起。"
        )
        self.assertIn("黑潮账页", marks)
        self.assertIn("残缺印泥", marks)
        self.assertIn("死亡证明上的鸦形印章", marks)

    def test_autonomous_guard_sliding_into_view_is_an_actor_seed(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary) / "guard.md"
            source.write_text(
                "第1集\n【旧灯塔·机芯室，夜。】\n"
                "灯塔自动守卫从墙中滑出，金属臂锁住通道。\n",
                encoding="utf-8",
            )
            packet = build_scene_packets(parse_screenplay(source))[0]
        seeds = build_deterministic_seeds(packet)
        guard = next(row for row in seeds if row["name"] == "灯塔自动守卫")
        self.assertEqual(guard["domain"], "actor")
        self.assertEqual(guard["presenceMode"], "direct")

    def test_action_candidate_offsets_are_always_source_relative(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary) / "offset.md"
            source.write_text(
                "第1集\n【码头，夜。】\n人物：沈砚\n△片刻后，沈砚推开铁门。\n",
                encoding="utf-8",
            )
            packet = build_scene_packets(parse_screenplay(source))[0]
        ledger = build_deterministic_ledger(packet)
        mention = next(
            row for row in ledger["candidateMentions"]
            if "action_subject" in row["typeHints"]
        )
        block = packet.block_metadata[mention["blockOrdinal"] - 1]
        self.assertEqual(
            block["source_text"][mention["charStart"]:mention["charEnd"]],
            "沈砚",
        )

    def test_view_covers_every_block_and_indexes_scene_and_speaker(self) -> None:
        packet = self._packet()
        view = build_observation_input_view(packet)
        self.assertEqual(view["inputViewVersion"], 6)
        self.assertEqual(len(view["b"]), len(packet.block_ids))
        self.assertEqual({row[0] for row in view["b"]}, set(range(1, len(packet.block_ids) + 1)))
        self.assertEqual(len(view["sc"]), 2)
        self.assertEqual({row[1] for row in view["b"]}, {1, 2})
        self.assertEqual(set(view["sp"]), {"林墨", "老周", "魏鹤"})
        speaker_rows = [row for row in view["b"] if row[4]]
        self.assertEqual(len(speaker_rows), 3)
        self.assertEqual(len(view["z"]), len(build_deterministic_seeds(packet)))
        self.assertTrue(view["cm"])
        self.assertTrue(view["df"])
        self.assertIn("cl", view)
        self.assertEqual(view["cv"], 2)
        self.assertGreaterEqual(len(view["cl"]), len(packet.block_ids))
        self.assertEqual(len(view["cl"]), len(view["ev"]))
        self.assertTrue(view["sa"])

        ledger = build_deterministic_ledger(packet)
        semantic = compile_packet_semantics(
            packet.block_metadata,
            candidate_mentions=ledger["candidateMentions"],
        )
        prompt = build_observation_delta_v3_prompt(
            packet, semantic=semantic, ledger=ledger,
        )
        self.assertIn('"inputViewVersion":6', prompt)
        self.assertIn('"z":', prompt)
        self.assertIn('"df":', prompt)
        self.assertIn('"cl":', prompt)
        self.assertIn("Block 内 Clause/Event/Argument/Assertion", prompt)
        self.assertIn("`o.p[*].e`", prompt)
        self.assertNotIn("EP001-S001-B0001", prompt)

    def test_action_fact_ledger_is_materialized_without_an_agent_receipt(self) -> None:
        packet = self._packet()
        ledger = build_deterministic_ledger(packet)
        object_seed = next(row for row in ledger["seeds"] if row["name"] == "沾血的钥匙")
        actor_seed = next(row for row in ledger["seeds"] if row["name"] == "林墨")
        self.assertEqual(object_seed["domain"], "object")
        self.assertEqual(object_seed["presenceMode"], "direct")
        self.assertTrue(any(
            row["sourceSubjectKey"] == actor_seed["key"]
            and row["targetSubjectKey"] == object_seed["key"]
            and row["predicate"] == "transfers_or_places"
            for row in ledger["relations"]
        ))
        packet_dict = {
            "packet_id": packet.packet_id, "episode": packet.episode,
            "scene_ids": list(packet.scene_ids), "block_ids": list(packet.block_ids),
            "text": packet.text, "structure_hints": list(packet.structure_hints),
            "block_metadata": list(packet.block_metadata), "scene_metadata": list(packet.scene_metadata),
        }
        receipt = _build_block_ordinal_fixture(_empty_wire(packet.packet_id), packet_dict)
        self.assertIn(object_seed["key"], {row["subjectKey"] for row in receipt["subjects"]})
        self.assertTrue(any(
            row["predicate"] == "transfers_or_places"
            for row in receipt["relations"]
        ))
        self.assertTrue(any(
            row["kind"] == "script" and row["subjectKey"] == object_seed["key"]
            for row in receipt["facts"]
        ))

    def test_weak_noun_span_is_read_only_candidate_not_auto_prop(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary) / "noun-span.md"
            source.write_text(
                "第1集\n1-1 夜/外 渡口\n△一阵风卷起墙边的夜航局通缉告示。\n",
                encoding="utf-8",
            )
            packet = build_scene_packets(parse_screenplay(source))[0]
        ledger = build_deterministic_ledger(packet)
        self.assertTrue(any(
            row["candidateKey"].startswith("cand_")
            for row in ledger["candidateMentions"]
        ))
        self.assertNotIn("夜航局通缉告示", [
            row["name"] for row in ledger["seeds"] if row["domain"] == "object"
        ])
        packet_dict = {
            "packet_id": packet.packet_id, "episode": packet.episode,
            "scene_ids": list(packet.scene_ids), "block_ids": list(packet.block_ids),
            "text": packet.text, "structure_hints": list(packet.structure_hints),
            "block_metadata": list(packet.block_metadata), "scene_metadata": list(packet.scene_metadata),
        }
        receipt = _build_block_ordinal_fixture(_empty_wire(packet.packet_id), packet_dict)
        self.assertNotIn("夜航局通缉告示", [
            row["preferredSurface"] for row in receipt["subjects"]
        ])

    def test_seeds_keep_visible_speakers_and_nonvisual_mentions_distinct(self) -> None:
        packet = self._packet()
        seeds = build_deterministic_seeds(packet)
        modes = {(row["name"], row["sceneIndex"]): row["presenceMode"] for row in seeds}
        self.assertEqual(modes[("仓库门口", 1)], "direct")
        self.assertEqual(modes[("林墨", 1)], "direct")
        self.assertEqual(modes[("老周", 1)], "voice_only")
        self.assertEqual(modes[("未出场者", 1)], "mentioned")
        self.assertEqual(modes[("仓库", 2)], "direct")
        self.assertEqual(modes[("魏鹤", 2)], "direct")

        packet_dict = {
            "packet_id": packet.packet_id,
            "episode": packet.episode,
            "scene_ids": list(packet.scene_ids),
            "block_ids": list(packet.block_ids),
            "text": packet.text,
            "structure_hints": list(packet.structure_hints),
            "block_metadata": list(packet.block_metadata),
            "scene_metadata": list(packet.scene_metadata),
        }
        wire = _empty_wire(packet.packet_id)
        old_zhou = next(row for row in seeds if row["name"] == "老周")
        wire["f"] = [{
            "k": "f1", "t": "identity", "s": old_zhou["key"],
            "p": "warns", "b": old_zhou["evidenceOrdinals"],
        }]
        receipt = _build_block_ordinal_fixture(wire, packet_dict)
        validate_observation_receipt(receipt, packet_dict)
        subjects = {row["preferredSurface"]: row for row in receipt["subjects"]}
        self.assertIn("老周", subjects)
        visible = {
            next(row["preferredSurface"] for row in receipt["subjects"]
                 if row["subjectKey"] == presence["subjectKey"])
            for presence in receipt["presences"]
        }
        self.assertIn("林墨", visible)
        self.assertIn("魏鹤", visible)
        self.assertNotIn("老周", visible)
        self.assertNotIn("未出场者", visible)

    def test_explicit_two_and_three_person_groups_keep_visible_instances(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary) / "groups.md"
            source.write_text(
                "第1集\n"
                "1-1 夜/内 后台\n"
                "两名夜航局巡灯员推开后台门。\n"
                "巡灯员：所有人留在原地。\n"
                "1-2 日/外 城门\n"
                "三名城门守卫走到路障前。\n"
                "守卫：停下。\n",
                encoding="utf-8",
            )
            packet = build_scene_packets(parse_screenplay(source))[0]
        seeds = build_deterministic_seeds(packet)
        by_name = {row["name"]: row for row in seeds}
        self.assertEqual(
            {"巡灯员", "巡灯员甲", "巡灯员乙"} - set(by_name),
            set(),
        )
        self.assertEqual(
            {"守卫", "守卫甲", "守卫乙", "守卫丙"} - set(by_name),
            set(),
        )
        self.assertEqual(by_name["巡灯员甲"]["memberOfKey"], by_name["巡灯员"]["key"])
        self.assertEqual(by_name["守卫丙"]["memberOfKey"], by_name["守卫"]["key"])
        self.assertTrue(all(
            by_name[name]["presenceMode"] == "direct"
            for name in ("巡灯员甲", "巡灯员乙", "守卫甲", "守卫乙", "守卫丙")
        ))

        packet_dict = {
            "packet_id": packet.packet_id,
            "episode": packet.episode,
            "scene_ids": list(packet.scene_ids),
            "block_ids": list(packet.block_ids),
            "text": packet.text,
            "structure_hints": list(packet.structure_hints),
            "block_metadata": list(packet.block_metadata),
            "scene_metadata": list(packet.scene_metadata),
        }
        receipt = _build_block_ordinal_fixture(_empty_wire(packet.packet_id), packet_dict)
        validate_observation_receipt(receipt, packet_dict)
        member_relations = [
            row for row in receipt["relations"] if row["predicate"] == "member_of"
        ]
        self.assertEqual(len(member_relations), 5)
        self.assertEqual(
            {row["preferredSurface"] for row in receipt["subjects"]}
            & {"巡灯员甲", "巡灯员乙", "守卫甲", "守卫乙", "守卫丙"},
            {"巡灯员甲", "巡灯员乙", "守卫甲", "守卫乙", "守卫丙"},
        )

    def test_unquantified_crowd_does_not_invent_member_instances(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary) / "crowd.md"
            source.write_text(
                "第1集\n"
                "1-1 日/外 广场\n"
                "一队群众从广场经过。\n"
                "群众：快走。\n",
                encoding="utf-8",
            )
            packet = build_scene_packets(parse_screenplay(source))[0]
        actor_names = [
            row["name"] for row in build_deterministic_seeds(packet)
            if row["domain"] == "actor"
        ]
        self.assertEqual(actor_names, ["群众"])

    def test_single_count_and_locative_prefix_do_not_invent_actor_instances(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary) / "actor-boundaries.md"
            source.write_text(
                "第1集\n"
                "1-1 日/内 卷宗室\n"
                "一名陌生男人走入卷宗室。\n"
                "她从柜中取出两份卷宗。\n",
                encoding="utf-8",
            )
            packet = build_scene_packets(parse_screenplay(source))[0]
        actor_names = {
            row["name"] for row in build_deterministic_seeds(packet)
            if row["domain"] == "actor"
        }
        self.assertIn("陌生男人", actor_names)
        self.assertNotIn("陌生男人甲", actor_names)
        self.assertNotIn("从柜中", actor_names)

    def test_adjacent_explicit_broadcast_cue_keeps_speaker_voice_only(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary) / "broadcast.md"
            source.write_text(
                "第1集\n"
                "1-1 日/外 码头\n"
                "城民广播员的声音传遍雾港。\n"
                "城民广播员：调度命令现予公开。\n"
                "林墨走进码头。\n"
                "林墨：我听见了。\n",
                encoding="utf-8",
            )
            packet = build_scene_packets(parse_screenplay(source))[0]
        modes = {
            row["name"]: row["presenceMode"]
            for row in build_deterministic_seeds(packet)
            if row["domain"] == "actor"
        }
        self.assertEqual(modes["城民广播员"], "voice_only")
        self.assertEqual(modes["林墨"], "direct")

    def test_explicit_object_candidate_stops_before_following_predicate(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary) / "object-boundary.md"
            source.write_text(
                "第1集\n"
                "1-1 日/内 钟表铺\n"
                "学徒阿砾抱着一摞钟壳停住脚步。\n",
                encoding="utf-8",
            )
            packet = build_scene_packets(parse_screenplay(source))[0]
        names = {
            row["name"] for row in build_deterministic_seeds(packet)
            if row["domain"] == "object"
        }
        self.assertIn("摞钟壳", names)
        self.assertNotIn("摞钟壳停住脚步", names)

    def test_seed_overlay_merges_instead_of_creating_a_second_subject(self) -> None:
        packet = self._packet()
        packet_dict = {
            "packet_id": packet.packet_id,
            "episode": packet.episode,
            "scene_ids": list(packet.scene_ids),
            "block_ids": list(packet.block_ids),
            "text": packet.text,
            "structure_hints": list(packet.structure_hints),
            "block_metadata": list(packet.block_metadata),
            "scene_metadata": list(packet.scene_metadata),
        }
        seed = next(row for row in build_deterministic_seeds(packet) if row["name"] == "林墨")
        wire = _empty_wire(packet.packet_id)
        wire["h"] = [{
            "k": seed["key"],
            "a": [{"t": "小林", "b": seed["evidenceOrdinals"]}],
            "i": [], "m": seed["evidenceOrdinals"], "p": [],
        }]
        wire["y"] = [{
            "k": seed["key"], "c": "character", "b": seed["evidenceOrdinals"],
        }]
        receipt = _build_block_ordinal_fixture(wire, packet_dict)
        matching = [row for row in receipt["subjects"] if row["preferredSurface"] == "林墨"]
        self.assertEqual(len(matching), 1)
        self.assertEqual(matching[0]["sourceCategory"], "character")
        self.assertEqual(matching[0]["aliases"][0]["text"], "小林")

    def test_duplicate_seed_enhancement_atoms_merge_without_a_repair_call(self) -> None:
        packet = self._packet()
        packet_dict = {
            "packet_id": packet.packet_id,
            "episode": packet.episode,
            "scene_ids": list(packet.scene_ids),
            "block_ids": list(packet.block_ids),
            "text": packet.text,
            "structure_hints": list(packet.structure_hints),
            "block_metadata": list(packet.block_metadata),
            "scene_metadata": list(packet.scene_metadata),
        }
        seed = next(row for row in build_deterministic_seeds(packet) if row["name"] == "林墨")
        ordinal = seed["evidenceOrdinals"][0]
        wire = _empty_wire(packet.packet_id)
        wire["h"] = [
            {
                "k": seed["key"], "a": [{"t": "小林", "b": [ordinal]}],
                "i": [], "m": [ordinal], "p": [],
            },
            {
                "k": seed["key"], "a": [],
                "i": [{"q": "门已经开了", "b": [ordinal]}],
                "m": [ordinal], "p": [],
            },
        ]
        receipt = _build_block_ordinal_fixture(wire, packet_dict)
        subject = next(row for row in receipt["subjects"] if row["subjectKey"] == seed["key"])
        self.assertEqual([row["text"] for row in subject["aliases"]], ["小林"])
        self.assertEqual([row["text"] for row in subject["identityAnchors"]], ["门已经开了"])

    def test_seed_fields_have_no_agent_write_surface(self) -> None:
        packet = self._packet()
        packet_dict = {
            "packet_id": packet.packet_id,
            "episode": packet.episode,
            "scene_ids": list(packet.scene_ids),
            "block_ids": list(packet.block_ids),
            "text": packet.text,
            "structure_hints": list(packet.structure_hints),
            "block_metadata": list(packet.block_metadata),
            "scene_metadata": list(packet.scene_metadata),
        }
        seed = next(row for row in build_deterministic_seeds(packet) if row["name"] == "林墨")
        illegal = _empty_wire(packet.packet_id)
        illegal["o"] = [{
            "k": seed["key"], "d": "actor", "n": "林墨", "c": "extra",
            "a": [], "i": [], "m": seed["evidenceOrdinals"], "p": [],
        }]
        with self.assertRaises(ValidationError):
            Draft202012Validator(_block_ordinal_fixture_schema(packet_dict)).validate(illegal)
        with self.assertRaisesRegex(ValueError, "reserved seed key"):
            _build_block_ordinal_fixture(illegal, packet_dict)

    def test_new_subject_cannot_duplicate_a_deterministic_candidate(self) -> None:
        packet = self._packet()
        packet_dict = {
            "packet_id": packet.packet_id, "episode": packet.episode,
            "scene_ids": list(packet.scene_ids), "block_ids": list(packet.block_ids),
            "text": packet.text, "structure_hints": list(packet.structure_hints),
            "block_metadata": list(packet.block_metadata), "scene_metadata": list(packet.scene_metadata),
        }
        lin_mo = next(row for row in build_deterministic_seeds(packet) if row["name"] == "林墨")
        duplicate = _empty_wire(packet.packet_id)
        duplicate["o"] = [{
            "k": "new_lin_mo", "d": "actor", "n": "林墨", "c": "character",
            "a": [], "i": [], "m": lin_mo["evidenceOrdinals"], "p": [],
        }]
        with self.assertRaisesRegex(ValueError, "duplicates deterministic seed"):
            _build_block_ordinal_fixture(duplicate, packet_dict)

    def test_visual_cue_dimension_controls_form_relevance_and_is_rehydrated(self) -> None:
        packet = self._packet()
        packet_dict = {
            "packet_id": packet.packet_id,
            "episode": packet.episode,
            "scene_ids": list(packet.scene_ids),
            "block_ids": list(packet.block_ids),
            "text": packet.text,
            "structure_hints": list(packet.structure_hints),
            "block_metadata": list(packet.block_metadata),
            "scene_metadata": list(packet.scene_metadata),
        }
        lin_mo = next(
            row for row in build_deterministic_seeds(packet) if row["name"] == "林墨"
        )
        wire = _empty_wire(packet.packet_id)
        wire["h"] = [{
            "k": lin_mo["key"], "a": [], "i": [],
            "m": lin_mo["evidenceOrdinals"],
            "p": [{
                "b": lin_mo["evidenceOrdinals"], "m": "direct",
                "q": [{
                    "d": "wardrobe", "q": "沾血的外套",
                    "b": lin_mo["evidenceOrdinals"],
                }],
            }],
        }]
        Draft202012Validator(_block_ordinal_fixture_schema(packet_dict)).validate(wire)
        receipt = _build_block_ordinal_fixture(wire, packet_dict)
        validate_observation_receipt(receipt, packet_dict)
        presence = next(row for row in receipt["presences"] if row["visualFacts"])
        self.assertEqual(
            presence["visualFacts"],
            [{
                "dimension": "wardrobe", "formRelevant": True,
                "statement": "沾血的外套",
                "evidenceBlockIds": [
                    packet.block_ids[ordinal - 1]
                    for ordinal in lin_mo["evidenceOrdinals"]
                ],
            }],
        )
        contextual = deepcopy(wire)
        contextual["h"][0]["p"][0]["q"][0]["d"] = "interaction"
        contextual_receipt = _build_block_ordinal_fixture(contextual, packet_dict)
        validate_observation_receipt(contextual_receipt, packet_dict)
        contextual_presence = next(
            row for row in contextual_receipt["presences"] if row["visualFacts"]
        )
        self.assertFalse(contextual_presence["visualFacts"][0]["formRelevant"])
        invalid = deepcopy(wire)
        invalid["h"][0]["p"][0]["q"][0]["d"] = "made_up_dimension"
        with self.assertRaises(ValidationError):
            Draft202012Validator(_block_ordinal_fixture_schema(packet_dict)).validate(invalid)

    def test_shared_event_salutation_is_audited_but_not_accepted_as_stable_alias(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary) / "salutation.md"
            source.write_text(
                "第1集\n"
                "1-1 夜/内 舞会主厅\n"
                "钟面夫人转向男人。\n"
                "钟面夫人：鸦先生，您迟到了。\n"
                "男人：我不叫这个。\n"
                "钟面夫人：戴黑面具的人，今晚都可以叫这个。\n",
                encoding="utf-8",
            )
            packet = build_scene_packets(parse_screenplay(source))[0]
        packet_dict = {
            "packet_id": packet.packet_id,
            "episode": packet.episode,
            "scene_ids": list(packet.scene_ids),
            "block_ids": list(packet.block_ids),
            "text": packet.text,
            "structure_hints": list(packet.structure_hints),
            "block_metadata": list(packet.block_metadata),
            "scene_metadata": list(packet.scene_metadata),
        }
        man_seed = next(
            row for row in build_deterministic_seeds(packet) if row["name"] == "男人"
        )
        alias_evidence = [
            index for index, row in enumerate(packet.block_metadata, 1)
            if "鸦先生" in row["raw_text"]
        ]
        wire = _empty_wire(packet.packet_id)
        wire["h"] = [{
            "k": man_seed["key"],
            "a": [{"t": "鸦先生", "b": alias_evidence}],
            "i": [], "m": man_seed["evidenceOrdinals"], "p": [],
        }]
        receipt = _build_block_ordinal_fixture(wire, packet_dict)
        man = next(row for row in receipt["subjects"] if row["subjectKey"] == man_seed["key"])
        self.assertEqual(man["aliases"], [])
        self.assertEqual(receipt["exclusions"][0]["item"], "别名：鸦先生")

    def test_leading_vocative_is_not_attached_to_the_dialogue_speaker(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary) / "vocative.md"
            source.write_text(
                "第1集\n"
                "1-1 夜/内 档案室\n"
                "周小满站在桌前。\n"
                "沈砚推门而入。\n"
                "周小满：灰雀！最后一页找到了！\n",
                encoding="utf-8",
            )
            packet = build_scene_packets(parse_screenplay(source))[0]
        packet_dict = {
            "packet_id": packet.packet_id,
            "episode": packet.episode,
            "scene_ids": list(packet.scene_ids),
            "block_ids": list(packet.block_ids),
            "text": packet.text,
            "structure_hints": list(packet.structure_hints),
            "block_metadata": list(packet.block_metadata),
            "scene_metadata": list(packet.scene_metadata),
        }
        seeds = build_deterministic_seeds(packet)
        zhou = next(row for row in seeds if row["name"] == "周小满")
        shen = next(row for row in seeds if row["name"] == "沈砚")
        alias_ordinal = next(
            index for index, row in enumerate(packet.block_metadata, 1)
            if "灰雀" in row["raw_text"]
        )
        wire = _empty_wire(packet.packet_id)
        wire["h"] = [
            {
                "k": zhou["key"], "a": [{"t": "灰雀", "b": [alias_ordinal]}],
                "i": [], "m": zhou["evidenceOrdinals"], "p": [],
            },
            {
                "k": shen["key"], "a": [{"t": "灰雀", "b": [alias_ordinal]}],
                "i": [], "m": shen["evidenceOrdinals"], "p": [],
            },
        ]
        receipt = _build_block_ordinal_fixture(wire, packet_dict)
        by_key = {row["subjectKey"]: row for row in receipt["subjects"]}
        self.assertEqual(by_key[zhou["key"]]["aliases"], [])
        self.assertEqual(by_key[shen["key"]]["aliases"][0]["text"], "灰雀")
        self.assertIn("句首的呼语", receipt["exclusions"][0]["reason"])

    def test_spoken_object_name_is_not_attached_as_the_speakers_alias(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary) / "object-name.md"
            source.write_text(
                "第1集\n"
                "1-1 夜/内 修理间\n"
                "苏绮站在桌前。\n"
                "苏绮：零点镜片。\n",
                encoding="utf-8",
            )
            packet = build_scene_packets(parse_screenplay(source))[0]
        packet_dict = {
            "packet_id": packet.packet_id,
            "episode": packet.episode,
            "scene_ids": list(packet.scene_ids),
            "block_ids": list(packet.block_ids),
            "text": packet.text,
            "structure_hints": list(packet.structure_hints),
            "block_metadata": list(packet.block_metadata),
            "scene_metadata": list(packet.scene_metadata),
        }
        su_qi = next(row for row in build_deterministic_seeds(packet) if row["name"] == "苏绮")
        dialogue = next(
            index for index, row in enumerate(packet.block_metadata, 1)
            if "零点镜片" in row["raw_text"]
        )
        wire = _empty_wire(packet.packet_id)
        wire["h"] = [{
            "k": su_qi["key"],
            "a": [{"t": "零点镜片", "b": [dialogue]}],
            "i": [], "m": su_qi["evidenceOrdinals"], "p": [],
        }]
        wire["o"] = [{
            "k": "new_zero_point_lens", "d": "object", "c": "prop",
            "n": "零点镜片", "a": [], "i": [], "m": [dialogue], "p": [],
        }]
        receipt = _build_block_ordinal_fixture(wire, packet_dict)
        subject = next(row for row in receipt["subjects"] if row["subjectKey"] == su_qi["key"])
        self.assertEqual(subject["aliases"], [])
        self.assertIn("非人物主体名", receipt["exclusions"][0]["reason"])

    def test_unique_in_scene_surname_honorific_is_resolved_locally(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary) / "honorific.md"
            source.write_text(
                "第1集\n"
                "1-1 夜/内 档案室\n"
                "沈砚：我已经到了。\n"
                "苏绮：沈先生，账册要开始广播了。\n",
                encoding="utf-8",
            )
            packet = build_scene_packets(parse_screenplay(source))[0]
        packet_dict = {
            "packet_id": packet.packet_id, "episode": packet.episode,
            "scene_ids": list(packet.scene_ids), "block_ids": list(packet.block_ids),
            "text": packet.text, "structure_hints": list(packet.structure_hints),
            "block_metadata": list(packet.block_metadata), "scene_metadata": list(packet.scene_metadata),
        }
        receipt = _build_block_ordinal_fixture(_empty_wire(packet.packet_id), packet_dict)
        validate_observation_receipt(receipt, packet_dict)
        shen = next(row for row in receipt["subjects"] if row["preferredSurface"] == "沈砚")
        su = next(row for row in receipt["subjects"] if row["preferredSurface"] == "苏绮")
        self.assertEqual([row["text"] for row in shen["aliases"]], ["沈先生"])
        self.assertEqual(su["aliases"], [])
        self.assertTrue(shen["aliases"][0]["evidenceBlockIds"])

    def test_ambiguous_surname_honorific_is_not_force_linked(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary) / "ambiguous-honorific.md"
            source.write_text(
                "第1集\n"
                "1-1 夜/内 档案室\n"
                "沈砚：我已经到了。\n"
                "沈舟：我也到了。\n"
                "苏绮：沈先生，请看这里。\n",
                encoding="utf-8",
            )
            packet = build_scene_packets(parse_screenplay(source))[0]
        packet_dict = {
            "packet_id": packet.packet_id, "episode": packet.episode,
            "scene_ids": list(packet.scene_ids), "block_ids": list(packet.block_ids),
            "text": packet.text, "structure_hints": list(packet.structure_hints),
            "block_metadata": list(packet.block_metadata), "scene_metadata": list(packet.scene_metadata),
        }
        receipt = _build_block_ordinal_fixture(_empty_wire(packet.packet_id), packet_dict)
        by_surface = {row["preferredSurface"]: row for row in receipt["subjects"]}
        self.assertEqual(by_surface["沈砚"]["aliases"], [])
        self.assertEqual(by_surface["沈舟"]["aliases"], [])
        self.assertEqual(by_surface["苏绮"]["aliases"], [])

    def test_local_engine_owns_fact_relation_and_event_record_keys(self) -> None:
        packet = self._packet()
        packet_dict = {
            "packet_id": packet.packet_id,
            "episode": packet.episode,
            "scene_ids": list(packet.scene_ids),
            "block_ids": list(packet.block_ids),
            "text": packet.text,
            "structure_hints": list(packet.structure_hints),
            "block_metadata": list(packet.block_metadata),
            "scene_metadata": list(packet.scene_metadata),
        }
        seeds = build_deterministic_seeds(packet)
        actor = next(row for row in seeds if row["domain"] == "actor")
        place = next(row for row in seeds if row["domain"] == "place")
        wire = _empty_wire(packet.packet_id)
        wire["f"] = [
            {"t": "identity", "s": actor["key"], "p": "matching_fields", "b": actor["evidenceOrdinals"]},
            {"t": "identity", "s": actor["key"], "p": "matching_fields", "b": actor["evidenceOrdinals"]},
        ]
        wire["r"] = [
            {"s": actor["key"], "p": "spatial", "t": place["key"], "b": actor["evidenceOrdinals"]},
            {"s": actor["key"], "p": "spatial", "t": place["key"], "b": actor["evidenceOrdinals"]},
        ]
        wire["e"] = [
            {"s": actor["key"], "c": "minor_transient", "b": actor["evidenceOrdinals"]},
            {"s": actor["key"], "c": "minor_transient", "b": actor["evidenceOrdinals"]},
        ]
        Draft202012Validator(_block_ordinal_fixture_schema(packet_dict)).validate(wire)
        receipt = _build_block_ordinal_fixture(wire, packet_dict)
        self.assertEqual([row["factKey"] for row in receipt["facts"]][-2:], ["wire:fact:1", "wire:fact:2"])
        self.assertEqual(
            [row["relationKey"] for row in receipt["relations"]][-2:],
            ["wire:relation:1", "wire:relation:2"],
        )
        self.assertEqual([row["eventKey"] for row in receipt["changeEvents"]], ["wire:event:1", "wire:event:2"])
        invalid = deepcopy(wire)
        invalid["f"][0]["k"] = "matching_fields"
        with self.assertRaises(ValidationError):
            Draft202012Validator(_block_ordinal_fixture_schema(packet_dict)).validate(invalid)

    def test_structured_schema_rejects_literal_subject_names_and_values(self) -> None:
        packet = self._packet()
        packet_dict = {
            "packet_id": packet.packet_id,
            "episode": packet.episode,
            "scene_ids": list(packet.scene_ids),
            "block_ids": list(packet.block_ids),
            "text": packet.text,
            "structure_hints": list(packet.structure_hints),
            "block_metadata": list(packet.block_metadata),
            "scene_metadata": list(packet.scene_metadata),
        }
        schema = _block_ordinal_fixture_schema(packet_dict)
        invalid = _empty_wire(packet.packet_id)
        invalid["f"] = [{"t": "identity", "s": "夜航局第七信使", "p": "former_role", "b": [1]}]
        with self.assertRaises(ValidationError):
            Draft202012Validator(schema).validate(invalid)

        valid = _empty_wire(packet.packet_id)
        valid["f"] = [{"t": "world", "s": None, "p": "recorded_status", "b": [1]}]
        Draft202012Validator(schema).validate(valid)

    def test_cross_scene_new_subject_appearance_is_split_and_audio_only_is_excluded(self) -> None:
        packet = self._packet()
        packet_dict = {
            "packet_id": packet.packet_id,
            "episode": packet.episode,
            "scene_ids": list(packet.scene_ids),
            "block_ids": list(packet.block_ids),
            "text": packet.text,
            "structure_hints": list(packet.structure_hints),
            "block_metadata": list(packet.block_metadata),
            "scene_metadata": list(packet.scene_metadata),
        }
        actions = [
            index for index, row in enumerate(packet.block_metadata, 1)
            if row["block_type"] == "action"
        ]
        first_scene_action = next(
            value for value in actions
            if packet.block_metadata[value - 1]["scene_id"] == packet.scene_ids[0]
            and packet.block_metadata[value - 1]["visibility_semantics"] == "direct_visual"
        )
        second_scene_audio = next(
            value for value in actions
            if packet.block_metadata[value - 1]["scene_id"] == packet.scene_ids[1]
            and packet.block_metadata[value - 1]["visibility_semantics"] == "audio_only"
        )

        second_scene_visual = next(
            value for value, metadata in enumerate(packet.block_metadata, 1)
            if metadata["scene_id"] == packet.scene_ids[1]
            and metadata["visibility_semantics"] in {"direct_visual", "direct_visual_candidate"}
        )
        cross_scene = _empty_wire(packet.packet_id)
        cross_scene["o"] = [{
            "k": "new_key", "d": "object", "n": "钥匙", "c": "prop",
            "a": [], "i": [], "m": [first_scene_action],
            "p": [{
                "b": [first_scene_action, second_scene_visual], "m": "direct",
                "q": [{
                    "d": "material", "q": "黄铜",
                    "b": [first_scene_action, second_scene_visual],
                }],
            }],
        }]
        receipt = _build_block_ordinal_fixture(cross_scene, packet_dict)
        presences = [
            row for row in receipt["presences"] if row["subjectKey"] == "new_key"
        ]
        self.assertEqual([row["sceneId"] for row in presences], list(packet.scene_ids))
        self.assertEqual(
            [row["visualFacts"][0]["evidenceBlockIds"] for row in presences],
            [[packet.block_ids[first_scene_action - 1]], [packet.block_ids[second_scene_visual - 1]]],
        )

        semantic = _test_semantics(packet_dict)
        audio_only = _empty_wire(packet.packet_id)
        audio_only["o"] = [{
            "k": "new_steps", "d": "actor", "n": "脚步声来源", "c": "unknown",
            "a": [], "i": [], "m": [second_scene_audio],
            "p": [],
        }]
        audio_only["s"] = [{
            "g": "new_steps", "e": _event_ordinal(semantic, "脚步声"),
            "p": "presence", "v": "voice_only", "a": "support",
        }]
        receipt = _build_block_ordinal_fixture(audio_only, packet_dict)
        self.assertFalse(any(
            row["subjectKey"] == "new_steps" for row in receipt["presences"]
        ))

    def test_mixed_action_and_voice_block_keeps_only_the_explicit_visual_actor(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary) / "mixed-action-and-voice.md"
            source.write_text(
                "第1集\n"
                "【晨雾码头·栈道，晨。】\n"
                "一名码头工人沿着栈道调整信号板。闻骁的声音从信号管里传来。\n",
                encoding="utf-8",
            )
            packet = build_scene_packets(parse_screenplay(source))[0]
        packet_dict = {
            "packet_id": packet.packet_id,
            "episode": packet.episode,
            "scene_ids": list(packet.scene_ids),
            "block_ids": list(packet.block_ids),
            "text": packet.text,
            "structure_hints": list(packet.structure_hints),
            "block_metadata": list(packet.block_metadata),
            "scene_metadata": list(packet.scene_metadata),
        }
        action_ordinal = next(
            index for index, row in enumerate(packet.block_metadata, 1)
            if row["block_type"] == "action" and "码头工人" in row["source_text"]
        )
        self.assertEqual(
            packet.block_metadata[action_ordinal - 1]["visibility_semantics"],
            "audio_only",
        )

        semantic = _test_semantics(packet_dict)
        worker_event = _event_ordinal(semantic, "码头工人")
        voice_event = _event_ordinal(semantic, "闻骁")
        wire = _empty_wire(packet.packet_id)
        wire["o"] = [
            {
                "k": "new_dock_worker", "d": "actor", "n": "码头工人", "c": "extra",
                "a": [], "i": [{"b": [action_ordinal], "q": "码头工人"}],
                "m": [action_ordinal],
                "p": [{
                    "e": [worker_event], "m": "direct",
                    "q": [{
                        "e": [worker_event], "d": "interaction",
                        "q": "沿着栈道调整信号板",
                    }],
                }],
            },
            {
                "k": "new_wen_xiao", "d": "actor", "n": "闻骁", "c": "character",
                "a": [], "i": [{"b": [action_ordinal], "q": "闻骁"}],
                "m": [action_ordinal],
                "p": [],
            },
        ]
        wire["s"] = [{
            "g": "new_wen_xiao", "e": voice_event,
            "p": "presence", "v": "voice_only", "a": "support",
        }]
        Draft202012Validator(observation_delta_v3_schema(packet_dict, semantic)).validate(wire)
        receipt = build_observation_receipt(wire, packet_dict, semantic=semantic)
        validate_observation_receipt(receipt, packet_dict)

        visible_subjects = {row["subjectKey"] for row in receipt["presences"]}
        self.assertIn("new_dock_worker", visible_subjects)
        self.assertNotIn("new_wen_xiao", visible_subjects)
        self.assertNotIn(
            "视觉出现：new_dock_worker",
            {row["item"] for row in receipt["exclusions"]},
        )

    def test_visible_media_and_audio_carriers_remain_direct_objects(self) -> None:
        packet = self._packet()
        packet_dict = {
            "packet_id": packet.packet_id,
            "episode": packet.episode,
            "scene_ids": list(packet.scene_ids),
            "block_ids": list(packet.block_ids),
            "text": packet.text,
            "structure_hints": list(packet.structure_hints),
            "block_metadata": list(packet.block_metadata),
            "scene_metadata": list(packet.scene_metadata),
        }
        media_action = next(
            index for index, row in enumerate(packet.block_metadata, 1)
            if row["block_type"] == "action"
            and row["visibility_semantics"] == "onscreen_media"
        )
        audio_action = next(
            index for index, row in enumerate(packet.block_metadata, 1)
            if row["block_type"] == "action"
            and row["visibility_semantics"] == "audio_only"
        )
        carrier = _empty_wire(packet.packet_id)
        carrier["o"] = [
            {
                "k": "new_phone", "d": "object", "n": "手机", "c": "prop",
                "a": [], "i": [], "m": [media_action],
                "p": [{"b": [media_action], "m": "direct", "q": []}],
            },
            {
                "k": "new_door", "d": "object", "n": "门", "c": "prop",
                "a": [], "i": [], "m": [audio_action],
                "p": [{"b": [audio_action], "m": "direct", "q": []}],
            },
        ]
        receipt = _build_block_ordinal_fixture(carrier, packet_dict)
        validate_observation_receipt(receipt, packet_dict)
        self.assertEqual(
            {subject["preferredSurface"] for subject in receipt["subjects"]} & {"手机", "门"},
            {"手机", "门"},
        )

        semantic = _test_semantics(packet_dict)
        media_actor = _empty_wire(packet.packet_id)
        media_actor["o"] = [{
            "k": "new_poster_person", "d": "actor", "n": "通缉令上的人", "c": "character",
            "a": [], "i": [], "m": [media_action],
            "p": [],
        }]
        media_actor["s"] = [{
            "g": "new_poster_person", "e": _event_ordinal(semantic, "通缉令"),
            "p": "presence", "v": "mention_only", "a": "support",
        }]
        receipt = _build_block_ordinal_fixture(media_actor, packet_dict)
        self.assertFalse(any(
            row["subjectKey"] == "new_poster_person" for row in receipt["presences"]
        ))


if __name__ == "__main__":
    unittest.main()
