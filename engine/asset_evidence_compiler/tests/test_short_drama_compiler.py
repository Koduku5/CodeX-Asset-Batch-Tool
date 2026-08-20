from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from docx import Document

from engine.asset_evidence_compiler.clause_evidence import compile_packet_semantics
from engine.asset_evidence_compiler.ingestion import _packet_blocks
from engine.asset_evidence_compiler.observation_delta_v3_prompt import (
    build_observation_delta_v3_prompt,
)
from engine.asset_evidence_compiler.observation_input import build_deterministic_ledger
from engine.asset_evidence_compiler.parse_cli import _episode_numbering
from engine.asset_evidence_compiler.screenplay_parser import (
    build_scene_packets,
    parse_screenplay,
)
from engine.asset_evidence_compiler.short_drama_grammar import (
    compile_bracket_annotation,
    compile_stage_direction,
    parse_dialogue,
    parse_scene_heading,
)


class ShortDramaCompilerTest(unittest.TestCase):
    def test_stage_direction_keeps_source_and_routes_direct_visual_facts(self) -> None:
        compiled = compile_stage_direction(
            "△林墨推开铁门，把沾血的钥匙塞进口袋，警惕地回头。"
        )
        self.assertIsNotNone(compiled)
        assert compiled is not None
        self.assertEqual(compiled["rawText"], "△林墨推开铁门，把沾血的钥匙塞进口袋，警惕地回头。")
        self.assertEqual(compiled["directionText"], "林墨推开铁门，把沾血的钥匙塞进口袋，警惕地回头。")
        self.assertEqual(compiled["visibilitySemantics"], "direct_visual")
        self.assertIn("performance_action", compiled["directionTags"])
        self.assertIn("object_interaction", compiled["directionTags"])
        self.assertIn("appearance_state", compiled["directionTags"])
        self.assertTrue(compiled["visualChangeCandidate"])
        self.assertEqual(compiled["formSplitDecision"], "unresolved")

    def test_audio_media_mixed_and_conditional_are_not_forced_direct(self) -> None:
        audio = compile_stage_direction("△门外传来女人的哭声。")
        media = compile_stage_direction("△手机屏幕弹出文字：任务失败。")
        mixed = compile_stage_direction("△手机屏幕亮起，门外同时响起脚步声。")
        conditional = compile_stage_direction("△如果预算允许，后期可增加大量丧尸。")
        self.assertEqual(audio["visibilitySemantics"], "audio_only")
        self.assertEqual(media["visibilitySemantics"], "onscreen_media")
        self.assertEqual(mixed["visibilitySemantics"], "mixed")
        self.assertEqual(conditional["visibilitySemantics"], "conditional")

    def test_triangle_off_screen_dialogue_preserves_speaker_without_visibility(self) -> None:
        compiled = compile_stage_direction("△老周（OS）：别开门！")
        self.assertEqual(compiled["visibilitySemantics"], "audio_only")
        self.assertEqual(compiled["embeddedDialogue"]["speaker"], "老周")
        self.assertEqual(compiled["embeddedDialogue"]["deliveryMode"], "off_screen")

    def test_speaker_cues_separate_identity_performance_and_bare_os(self) -> None:
        performed = parse_dialogue("林烟雨（目光锁定苏宇，轻笑）：谢谢你。")
        bare_os = parse_dialogue("带路男生os：心碎了。")
        screen_text = parse_dialogue("手机屏幕弹出文字：任务失败。")
        self.assertEqual(performed["speaker"], "林烟雨")
        self.assertEqual(performed["performanceCue"], "目光锁定苏宇，轻笑")
        self.assertEqual(performed["deliveryMode"], "in_scene")
        self.assertEqual(bare_os["speaker"], "带路男生")
        self.assertEqual(bare_os["deliveryMode"], "off_screen")
        self.assertIsNone(screen_text)

    def test_three_scene_heading_profiles_have_normalized_fields(self) -> None:
        numeric = parse_scene_heading("1-2 夜/外 C0372家门口")
        compact_numeric = parse_scene_heading("15-1日 外 庆大操场休息区")
        card = parse_scene_heading("场景：袁绍书房 - 内景 - 日", pending_scene_number=3)
        bracket = parse_scene_heading("【渡口，夜。】")
        bare_bracket = parse_scene_heading("【魏鹤钟表铺·地下修理间。】")
        weather_time = parse_scene_heading("【旧灯塔·机芯室，暴风夜。】")
        self.assertEqual(
            (numeric["declaredEpisode"], numeric["declaredScene"], numeric["location"], numeric["time"], numeric["interiorExterior"]),
            (1, 2, "C0372家门口", "夜", "exterior"),
        )
        self.assertEqual(
            (card["declaredScene"], card["location"], card["time"], card["interiorExterior"]),
            (3, "袁绍书房", "日", "interior"),
        )
        self.assertEqual(
            (compact_numeric["declaredScene"], compact_numeric["location"], compact_numeric["time"]),
            (1, "庆大操场休息区", "日"),
        )
        self.assertEqual((bracket["location"], bracket["time"]), ("渡口", "夜"))
        self.assertEqual(bare_bracket["location"], "魏鹤钟表铺·地下修理间")
        self.assertEqual((weather_time["location"], weather_time["time"]), ("旧灯塔·机芯室", "暴风夜"))
        self.assertIsNone(parse_scene_heading("【系统提示：任务失败】"))
        self.assertEqual(
            compile_bracket_annotation("【系统提示：任务失败】")["visibilitySemantics"],
            "onscreen_media",
        )
        self.assertEqual(
            compile_bracket_annotation("【插入闪回】")["visibilitySemantics"],
            "structural",
        )

    def test_docx_compiler_expands_logical_lines_and_emits_agent_hints(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "script.docx"
            document = Document()
            document.add_paragraph("剧本设定，不是第一集直接出场。")
            document.add_paragraph("第1集")
            document.add_paragraph("1：\n场景：仓库 - 内景 - 夜")
            document.add_paragraph("人物：林墨、老周")
            document.add_paragraph("△林墨把钥匙塞进口袋。")
            document.add_paragraph("△老周（OS）：别开门！")
            document.save(path)

            parsed = parse_screenplay(path)

        self.assertEqual(parsed.source_format, "docx")
        self.assertEqual(len(parsed.front_matter), 1)
        self.assertEqual(len(parsed.episodes), 1)
        scene = parsed.episodes[0].scenes[0]
        self.assertEqual(scene.heading_profile, "scene_card")
        self.assertEqual(scene.declared_scene, 1)
        self.assertEqual(scene.declared_cast, ("林墨", "老周"))
        # The physical paragraph containing the card number and heading becomes
        # two stable logical evidence blocks with the same paragraph provenance.
        self.assertEqual(scene.blocks[0].source_paragraph_index, scene.blocks[1].source_paragraph_index)
        self.assertEqual((scene.blocks[0].logical_line_index, scene.blocks[1].logical_line_index), (1, 2))
        self.assertEqual(scene.blocks[-2].block_type, "stage_direction")
        self.assertEqual(scene.blocks[-1].delivery_mode, "off_screen")

        packet = build_scene_packets(parsed)[0]
        hint_by_block = {row["b"]: row for row in packet.structure_hints}
        self.assertEqual(hint_by_block[3]["v"], "declared_not_visible")
        self.assertEqual(hint_by_block[4]["v"], "direct_visual")
        self.assertEqual(hint_by_block[5]["v"], "audio_only")
        ledger = build_deterministic_ledger(packet)
        semantic = compile_packet_semantics(
            packet.block_metadata,
            candidate_mentions=ledger["candidateMentions"],
        )
        self.assertIn('"h"', build_observation_delta_v3_prompt(
            packet, semantic=semantic, ledger=ledger,
        ))

        rows = _packet_blocks({
            "episode": packet.episode,
            "block_ids": list(packet.block_ids),
            "text": packet.text,
            "block_metadata": list(packet.block_metadata),
        })
        self.assertEqual(rows[-2]["raw_text"], "△林墨把钥匙塞进口袋。")
        self.assertEqual(rows[-1]["raw_text"], "△老周（OS）：别开门！")

        tampered_metadata = list(packet.block_metadata)
        tampered_metadata[-1] = {**tampered_metadata[-1], "source_text": "△被篡改的证据。"}
        with self.assertRaisesRegex(ValueError, "metadata text does not match"):
            _packet_blocks({
                "episode": packet.episode,
                "block_ids": list(packet.block_ids),
                "text": packet.text,
                "block_metadata": tampered_metadata,
            })

    def test_duplicate_and_missing_episode_numbers_are_auditably_renumbered(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            duplicate = Path(temporary) / "duplicate.md"
            duplicate.write_text(
                "第1集\n1-1 日/内 房间\n△甲走入。\n第1集\n1-1 夜/内 房间\n△乙走入。",
                encoding="utf-8",
            )
            duplicate_parsed = parse_screenplay(duplicate)

            gap = Path(temporary) / "gap.md"
            gap.write_text(
                "第1集\n1-1 日/内 房间\n△甲走入。\n第3集\n3-1 夜/内 房间\n△乙走入。",
                encoding="utf-8",
            )
            parsed = parse_screenplay(gap)
        self.assertEqual(
            [episode.episode for episode in duplicate_parsed.episodes],
            [1, 2],
        )
        self.assertEqual(
            [episode.declared_episode for episode in duplicate_parsed.episodes],
            [1, 1],
        )
        self.assertEqual(
            [episode.declared_occurrence for episode in duplicate_parsed.episodes],
            [1, 2],
        )
        self.assertEqual(
            [episode.renumbered for episode in duplicate_parsed.episodes],
            [False, True],
        )
        self.assertEqual(
            [episode.scenes[0].scene_id for episode in duplicate_parsed.episodes],
            ["EP001-S001", "EP002-S001"],
        )
        self.assertIn("duplicate_declared_episode", duplicate_parsed.episodes[1].numbering_reasons)
        self.assertIn("Duplicate declared episode numbers", duplicate_parsed.warnings[0])
        self.assertEqual(
            _episode_numbering(duplicate_parsed)[1],
            {
                "executionEpisode": 2,
                "declaredEpisode": 1,
                "declaredOccurrence": 2,
                "sourceHeadingParagraphIndex": 4,
                "sourceName": "duplicate.md",
                "title": "第1集",
                "renumbered": True,
                "reasons": [
                    "duplicate_declared_episode",
                    "source_order_sequence_normalization",
                ],
            },
        )

        self.assertEqual([episode.episode for episode in parsed.episodes], [1, 2])
        self.assertEqual([episode.declared_episode for episode in parsed.episodes], [1, 3])
        self.assertFalse(parsed.episodes[0].renumbered)
        self.assertTrue(parsed.episodes[1].renumbered)
        self.assertEqual(parsed.episodes[1].source_heading_paragraph_index, 4)
        self.assertIn("Missing declared episode numbers", parsed.warnings[0])

    def test_normal_episode_numbers_preserve_execution_identity(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary) / "normal.md"
            source.write_text(
                "第7集\n7-1 日/内 房间\n△甲走入。\n第8集\n8-1 夜/内 房间\n△乙走入。",
                encoding="utf-8",
            )
            parsed = parse_screenplay(source)

        self.assertEqual([episode.episode for episode in parsed.episodes], [7, 8])
        self.assertEqual([episode.declared_episode for episode in parsed.episodes], [7, 8])
        self.assertEqual([episode.renumbered for episode in parsed.episodes], [False, False])
        self.assertEqual(parsed.warnings, ())

    def test_episode_end_marker_is_not_mistaken_for_a_duplicate_start(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary) / "complete-markers.md"
            source.write_text(
                "第1集 开始\n1：\n场景：房间 - 内景 - 日\n△甲走入。\n"
                "第1集（完）\n第2集 继续\n1：\n场景：门外 - 外景 - 夜\n△乙走出。\n"
                "第2集（完）\n",
                encoding="utf-8",
            )
            parsed = parse_screenplay(source)
        self.assertEqual([episode.episode for episode in parsed.episodes], [1, 2])
        self.assertEqual([len(episode.scenes) for episode in parsed.episodes], [1, 1])


if __name__ == "__main__":
    unittest.main()
