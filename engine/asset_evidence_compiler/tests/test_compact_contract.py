from __future__ import annotations

import unittest

from engine.asset_evidence_compiler.compact_contract import compact_receipt, rehydrate_receipt
from engine.asset_evidence_compiler.observation_delta import rehydrate_delta_receipt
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


if __name__ == "__main__":
    unittest.main()
