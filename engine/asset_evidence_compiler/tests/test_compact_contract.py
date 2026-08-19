from __future__ import annotations

import unittest

from engine.asset_evidence_compiler.compact_contract import compact_receipt, rehydrate_receipt
from engine.asset_evidence_compiler.observation_delta import rehydrate_delta_receipt
from engine.asset_evidence_compiler.observation_delta_v2 import rehydrate_delta_v2_receipt
from engine.asset_evidence_compiler.receipt_validation import validate_observation_receipt


class CompactContractTest(unittest.TestCase):
    def test_round_trip_restores_every_field_and_derives_coverage(self) -> None:
        packet = {
            "packet_id": "EP001-P001",
            "block_ids": ["EP001-S001-B0001", "EP001-S001-B0002"],
        }
        receipt = {
            "schemaVersion": 2,
            "observationMode": "evidence_observation",
            "packetId": "EP001-P001",
            "subjects": [{
                "subjectKey": "person", "aliases": [{
                    "text": "老周", "evidenceBlockIds": ["EP001-S001-B0001"],
                }], "evidenceBlockIds": ["EP001-S001-B0001", "EP001-S001-B0002"],
            }],
            "presences": [{
                "subjectKey": "person", "visualFacts": [{
                    "dimension": "coat", "statement": "穿灰斗篷",
                    "evidenceBlockIds": ["EP001-S001-B0002"],
                }], "evidenceBlockIds": ["EP001-S001-B0002"],
            }],
            "facts": [], "relations": [], "changeEvents": [], "exclusions": [],
            "coverage": [
                {"blockId": "EP001-S001-B0001", "status": "processed", "note": None},
                {"blockId": "EP001-S001-B0002", "status": "unresolved", "note": "指代不明"},
            ],
        }
        compact = compact_receipt(receipt, packet)
        self.assertNotIn("coverage", compact["payload"])
        self.assertEqual(compact["payload"]["subjects"][0]["evidenceBlockIds"] if "evidenceBlockIds" in compact["payload"]["subjects"][0] else None, None)
        self.assertEqual(compact["payload"]["subjects"][0]["blockOrdinals"], [1, 2])
        self.assertEqual(rehydrate_receipt(compact, packet), receipt)

    def test_rejects_unknown_block_ordinal(self) -> None:
        packet = {"packet_id": "EP001-P001", "block_ids": ["EP001-S001-B0001"]}
        compact = {
            "compactSchemaVersion": 1,
            "contract": "observation_compact_v1",
            "packetId": "EP001-P001",
            "coverageOverrides": [],
            "payload": {"schemaVersion": 2, "blockOrdinals": [2]},
        }
        with self.assertRaisesRegex(ValueError, "unknown block ordinals"):
            rehydrate_receipt(compact, packet)

    def test_delta_rehydration_supplies_parser_owned_fields(self) -> None:
        packet = {
            "packet_id": "EP001-P001", "scene_ids": ["EP001-S001"],
            "block_ids": ["EP001-S001-B0001", "EP001-S001-B0002"],
        }
        delta = {
            "compactSchemaVersion": 1, "contract": "observation_delta_v1",
            "packetId": "EP001-P001", "unresolvedBlockOrdinals": [],
            "observations": [{
                "subjectKey": "old_zhou", "domain": "actor", "preferredSurface": "老周",
                "sourceCategory": "character", "aliases": [], "identityAnchors": [],
                "mentionBlockOrdinals": [1],
                "appearances": [{"blockOrdinals": [1], "presenceMode": "direct", "visualFacts": [{
                    "dimension": "clothes", "statement": "穿灰斗篷", "blockOrdinals": [1]
                }]}],
            }],
            "facts": [{
                "factKey": "f1", "kind": "identity", "subjectKey": "old_zhou",
                "predicate": "name", "statement": "被称为老周", "blockOrdinals": [2],
            }],
            "relations": [], "changeEvents": [], "exclusions": [],
        }
        receipt = rehydrate_delta_receipt(delta, packet)
        self.assertEqual(receipt["coverage"][1]["blockId"], "EP001-S001-B0002")
        self.assertFalse(receipt["presences"][0]["requiresIndependentReference"])
        self.assertEqual(receipt["subjects"][0]["evidenceBlockIds"], [
            "EP001-S001-B0001", "EP001-S001-B0002"
        ])
        validate_observation_receipt(receipt, packet)

    def test_visible_numbered_group_members_remain_separate_instances(self) -> None:
        packet = {
            "packet_id": "EP003-P001", "scene_ids": ["EP003-S001"],
            "block_ids": ["EP003-S001-B0001", "EP003-S001-B0002"],
        }
        delta = {
            "compactSchemaVersion": 1, "contract": "observation_delta_v1",
            "packetId": "EP003-P001", "unresolvedBlockOrdinals": [],
            "observations": [
                {
                    "subjectKey": "lantern_keeper_system", "domain": "actor",
                    "preferredSurface": "夜航局巡灯员体系", "sourceCategory": "extra",
                    "aliases": [], "identityAnchors": [], "mentionBlockOrdinals": [1],
                    "appearances": [{"blockOrdinals": [1], "presenceMode": "direct", "visualFacts": []}],
                },
                {
                    "subjectKey": "lantern_keeper_1", "domain": "actor",
                    "preferredSurface": "巡灯员甲", "sourceCategory": "extra",
                    "aliases": [], "identityAnchors": [], "mentionBlockOrdinals": [],
                    "appearances": [{"blockOrdinals": [1], "presenceMode": "direct", "visualFacts": []}],
                },
                {
                    "subjectKey": "lantern_keeper_2", "domain": "actor",
                    "preferredSurface": "巡灯员乙", "sourceCategory": "extra",
                    "aliases": [], "identityAnchors": [], "mentionBlockOrdinals": [],
                    "appearances": [{"blockOrdinals": [2], "presenceMode": "direct", "visualFacts": []}],
                },
            ],
            "facts": [],
            "relations": [
                {
                    "relationKey": "member-1", "sourceSubjectKey": "lantern_keeper_1",
                    "predicate": "member_of", "targetSubjectKey": "lantern_keeper_system",
                    "statement": "巡灯员甲属于夜航局巡灯员体系。", "blockOrdinals": [1],
                },
                {
                    "relationKey": "member-2", "sourceSubjectKey": "lantern_keeper_2",
                    "predicate": "member_of", "targetSubjectKey": "lantern_keeper_system",
                    "statement": "巡灯员乙属于夜航局巡灯员体系。", "blockOrdinals": [2],
                },
            ],
            "changeEvents": [], "exclusions": [],
        }
        receipt = rehydrate_delta_receipt(delta, packet)
        validate_observation_receipt(receipt, packet)
        visible_members = {
            presence["subjectKey"]
            for presence in receipt["presences"]
            if presence["presenceMode"] == "direct"
        }
        self.assertEqual(visible_members, {
            "lantern_keeper_system", "lantern_keeper_1", "lantern_keeper_2",
        })
        self.assertEqual(
            {(relation["sourceSubjectKey"], relation["predicate"], relation["targetSubjectKey"])
             for relation in receipt["relations"]},
            {
                ("lantern_keeper_1", "member_of", "lantern_keeper_system"),
                ("lantern_keeper_2", "member_of", "lantern_keeper_system"),
            },
        )

    def test_indistinguishable_crowd_does_not_invent_members(self) -> None:
        packet = {
            "packet_id": "EP003-P001", "scene_ids": ["EP003-S001"],
            "block_ids": ["EP003-S001-B0001"],
        }
        delta = {
            "compactSchemaVersion": 1, "contract": "observation_delta_v1",
            "packetId": "EP003-P001", "unresolvedBlockOrdinals": [],
            "observations": [{
                "subjectKey": "passing_crowd", "domain": "actor", "preferredSurface": "路过的人群",
                "sourceCategory": "extra", "aliases": [], "identityAnchors": [],
                "mentionBlockOrdinals": [1],
                "appearances": [{"blockOrdinals": [1], "presenceMode": "direct", "visualFacts": []}],
            }],
            "facts": [], "relations": [], "changeEvents": [], "exclusions": [],
        }
        receipt = rehydrate_delta_receipt(delta, packet)
        validate_observation_receipt(receipt, packet)
        self.assertEqual([subject["subjectKey"] for subject in receipt["subjects"]], ["passing_crowd"])

    def test_wire_v2_rehydrates_semantic_atoms_from_script_evidence(self) -> None:
        packet = {
            "packet_id": "EP003-P001", "scene_ids": ["EP003-S001"],
            "block_ids": ["EP003-S001-B0001", "EP003-S001-B0002"],
            "text": (
                "[EP003-S001-B0001]巡灯员甲和巡灯员乙推门进入。\n"
                "[EP003-S001-B0002]巡灯员甲属于夜航局巡灯员。"
            ),
        }
        wire = {
            "v": 2, "k": "observation_delta_v2", "p": "EP003-P001", "h": [], "y": [], "u": [],
            "o": [
                {"k": "new_inspectors", "d": "actor", "n": "夜航局巡灯员", "c": "extra",
                 "a": [], "i": [], "m": [1], "p": [{"b": [1], "m": "direct", "q": []}]},
                {"k": "new_inspector_1", "d": "actor", "n": "巡灯员甲", "c": "extra",
                 "a": [], "i": [], "m": [1], "p": [{"b": [1], "m": "direct", "q": []}]},
                {"k": "new_inspector_2", "d": "actor", "n": "巡灯员乙", "c": "extra",
                 "a": [], "i": [], "m": [1], "p": [{"b": [1], "m": "direct", "q": []}]},
            ],
            "f": [{"k": "f1", "t": "identity", "s": "new_inspector_1", "p": "member_role", "b": [2]}],
            "r": [{"k": "r1", "s": "new_inspector_1", "p": "member_of", "t": "new_inspectors", "b": [2]}],
            "e": [], "x": [{"i": "未入画者", "b": [2]}],
        }
        receipt = rehydrate_delta_v2_receipt(wire, packet)
        validate_observation_receipt(receipt, packet)
        self.assertEqual(receipt["facts"][0]["statement"], "member_role：巡灯员甲属于夜航局巡灯员。")
        self.assertEqual(receipt["relations"][0]["statement"], "member_of：巡灯员甲属于夜航局巡灯员。")
        self.assertEqual(receipt["exclusions"][0]["reason"], "仅作为非视觉审计项；证据见原文。")


if __name__ == "__main__":
    unittest.main()
