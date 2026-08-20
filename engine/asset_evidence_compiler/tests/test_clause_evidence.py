from __future__ import annotations

import unittest

from engine.asset_evidence_compiler.clause_evidence import (
    compile_block_clause_evidence,
    compile_packet_semantics,
    split_clause_spans,
    split_clause_spans_with_diagnostics,
)


def _parts(text: str) -> list[str]:
    return [text[start:end] for start, end in split_clause_spans(text)]


class ClauseEvidenceTest(unittest.TestCase):
    def test_punctuation_cluster_is_one_boundary(self) -> None:
        text = "不能在这个世界杀疯了？！他停住脚步！！！！"
        self.assertEqual(
            _parts(text),
            ["不能在这个世界杀疯了？！", "他停住脚步！！！！"],
        )

    def test_balanced_quote_punctuation_does_not_split_inside_quote(self) -> None:
        text = "告示写着：“夜航局第七信使，叛逃，已确认死亡。”风卷起纸角。"
        self.assertEqual(
            _parts(text),
            ["告示写着：“夜航局第七信使，叛逃，已确认死亡。”", "风卷起纸角。"],
        )

    def test_quote_tail_delays_boundary_until_closing_quote(self) -> None:
        text = "他说：“走。”她转身。"
        self.assertEqual(_parts(text), ["他说：“走。”", "她转身。"])

    def test_spans_reconstruct_source_exactly(self) -> None:
        text = "第一句。  第二句？！\n第三句（括号里？仍在句内）。"
        spans = split_clause_spans(text)
        self.assertEqual("".join(text[start:end] for start, end in spans), text)
        self.assertTrue(all(end > start for start, end in spans))

    def test_whitespace_after_terminator_never_becomes_its_own_clause(self) -> None:
        text = "第一句。\n\n  第二句！\n"
        parts = _parts(text)
        self.assertEqual("".join(parts), text)
        self.assertTrue(all(value.strip() for value in parts))
        self.assertFalse(any(value.strip() in {"。", "！"} for value in parts))

    def test_unclosed_opener_is_fail_soft_and_diagnostic(self) -> None:
        text = "他说（没有闭合。她仍然转身。最后停下。"
        spans, diagnostics = split_clause_spans_with_diagnostics(text)
        self.assertEqual(
            [text[start:end] for start, end in spans],
            ["他说（没有闭合。", "她仍然转身。", "最后停下。"],
        )
        self.assertTrue(any(value.startswith("unbalanced_delimiter:") for value in diagnostics))

    def test_global_ids_and_argument_containment_are_stable(self) -> None:
        block = {
            "block_id": "EP003-S001-B0023",
            "block_type": "action",
            "source_text": "△张扬晃了晃手机。",
            "direction_text": "张扬晃了晃手机。",
            "semantic_source_start": 1,
            "semantic_source_end": len("△张扬晃了晃手机。"),
            "visibility_semantics": "direct_visual",
        }
        mentions = [{
            "candidateKey": "seed_s1_actor_1",
            "blockOrdinal": 1,
            "charStart": 1,
            "charEnd": 3,
            "typeHints": ["actor"],
        }]
        first = compile_packet_semantics([block], candidate_mentions=mentions)
        second = compile_packet_semantics([block], candidate_mentions=mentions)
        self.assertEqual(first, second)
        self.assertEqual(first["clauses"][0]["spanId"], "EP003-S001-B0023:C001")
        self.assertEqual(first["events"][0]["spanId"], "EP003-S001-B0023:C001:E001")
        argument = first["arguments"][0]
        self.assertEqual(argument["spanId"], "EP003-S001-B0023:C001:E001:G001")
        event = first["events"][0]
        self.assertLessEqual(event["sourceStart"], argument["sourceStart"])
        self.assertLessEqual(argument["sourceEnd"], event["sourceEnd"])

    def test_ambiguous_inferred_semantic_region_becomes_whole_block_unknown(self) -> None:
        source = "前缀沈砚站定。中段沈砚站定。"
        compiled = compile_block_clause_evidence(
            {
                "block_id": "EP001-S001-B0009",
                "block_type": "stage_direction",
                "source_text": source,
                "direction_text": "沈砚站定。",
                "visibility_semantics": "direct_visual",
                "delivery_mode": "off_screen",
            },
            block_ordinal=9,
        )
        self.assertEqual(compiled["semanticText"], source)
        self.assertEqual(len(compiled["clauses"]), 1)
        self.assertIn("ambiguous_semantic_source_range", compiled["diagnostics"])
        self.assertEqual(compiled["assertions"], [])
        self.assertTrue(all(event["visibility"] == "mixed_or_unknown" for event in compiled["events"]))
        self.assertTrue(all(event["delivery"] is None for event in compiled["events"]))

    def test_mixed_visual_and_voice_get_separate_local_events(self) -> None:
        text = "一名码头工人沿着栈道调整信号板。闻骁的声音从信号管里传来。"
        compiled = compile_block_clause_evidence(
            {
                "block_type": "action",
                "source_text": text,
                "direction_text": text,
                "visibility_semantics": "audio_only",
                "delivery_mode": None,
            },
            block_ordinal=3,
        )
        self.assertEqual(len(compiled["clauses"]), 2)
        self.assertIn("visual", compiled["events"][0]["modalities"])
        self.assertEqual(compiled["events"][1]["visibility"], "audio_only")
        self.assertIn("audio", compiled["events"][1]["modalities"])

    def test_two_previously_hidden_visual_actions_are_recovered(self) -> None:
        cases = [
            "男人合上怀表。楼上传来整齐的靴声。",
            "二楼传来玻璃碎裂声。白蔷薇扶着栏杆，朝楼梯下看了一眼。",
        ]
        for text in cases:
            with self.subTest(text=text):
                compiled = compile_block_clause_evidence(
                    {
                        "block_type": "action",
                        "source_text": text,
                        "direction_text": text,
                        "visibility_semantics": "audio_only",
                    },
                    block_ordinal=1,
                )
                modalities = {
                    modality
                    for event in compiled["events"]
                    for modality in event["modalities"]
                }
                self.assertIn("visual", modalities)
                self.assertIn("audio", modalities)


if __name__ == "__main__":
    unittest.main()
