from __future__ import annotations

import unittest

from engine.asset_evidence_compiler.clause_evidence import compile_packet_semantics
from engine.asset_evidence_compiler.observation_receipt_builder import (
    build_observation_receipt,
)
from engine.asset_evidence_compiler.receipt_validation import (
    validate_observation_receipt,
)


class ObservationReceiptBuilderTest(unittest.TestCase):
    def test_builder_rehydrates_v3_atoms_from_script_evidence(self) -> None:
        packet = {
            "packet_id": "EP003-P001",
            "scene_ids": ["EP003-S001"],
            "block_ids": ["EP003-S001-B0001", "EP003-S001-B0002"],
            "text": (
                "[EP003-S001-B0001]巡灯员甲和巡灯员乙推门进入。\n"
                "[EP003-S001-B0002]巡灯员甲属于夜航局巡灯员。"
            ),
        }
        wire = {
            "v": 3,
            "k": "observation_delta_v3", "n": [],
            "p": "EP003-P001",
            "h": [],
            "y": [],
            "u": [],
            "o": [
                {
                    "k": "new_inspectors", "d": "actor", "n": "夜航局巡灯员",
                    "c": "extra", "a": [], "i": [], "m": [1],
                    "p": [{"e": [1], "m": "direct", "q": []}],
                },
                {
                    "k": "new_inspector_1", "d": "actor", "n": "巡灯员甲",
                    "c": "extra", "a": [], "i": [], "m": [1],
                    "p": [{"e": [1], "m": "direct", "q": []}],
                },
                {
                    "k": "new_inspector_2", "d": "actor", "n": "巡灯员乙",
                    "c": "extra", "a": [], "i": [], "m": [1],
                    "p": [{"e": [1], "m": "direct", "q": []}],
                },
            ],
            "f": [{
                "k": "f1", "t": "identity", "s": "new_inspector_1",
                "p": "member_role", "b": [2],
            }],
            "r": [{
                "k": "r1", "s": "new_inspector_1", "p": "member_of",
                "t": "new_inspectors", "b": [2],
            }],
            "e": [],
            "x": [{"i": "未入画者", "b": [2]}],
            "s": [],
        }
        semantic = compile_packet_semantics([
            {
                "block_id": block_id,
                "block_type": "action",
                "source_text": text,
                "direction_text": text,
                "visibility_semantics": "direct_visual",
            }
            for block_id, text in (
                ("EP003-S001-B0001", "巡灯员甲和巡灯员乙推门进入。"),
                ("EP003-S001-B0002", "巡灯员甲属于夜航局巡灯员。"),
            )
        ])
        receipt = build_observation_receipt(wire, packet, semantic=semantic)
        validate_observation_receipt(receipt, packet)
        self.assertEqual(
            receipt["facts"][0]["statement"],
            "member_role：巡灯员甲属于夜航局巡灯员。",
        )
        self.assertEqual(
            receipt["relations"][0]["statement"],
            "member_of：巡灯员甲属于夜航局巡灯员。",
        )
        self.assertEqual(
            receipt["exclusions"][0]["reason"],
            "仅作为非视觉审计项；证据见原文。",
        )


if __name__ == "__main__":
    unittest.main()
