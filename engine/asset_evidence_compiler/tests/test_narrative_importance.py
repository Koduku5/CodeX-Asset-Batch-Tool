from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from engine.asset_evidence_compiler import narrative_importance as narrative
from engine.asset_evidence_compiler.stage_repository import stage_items
from engine.asset_evidence_compiler.tests import test_post_resolution_pipeline as fixtures


class NarrativeImportanceTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.store = fixtures.PostResolutionPipelineTest()._seed_entity_store(Path(self.temporary.name))
        narrative.initialize(self.store)
        self.store.connection.execute("INSERT INTO forms VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            ["form-run", "ENT-1", "FORM-1", "沈砚灰斗篷", "explicit", True, "[]", ["EP001-S001-B0001"], "v1"])
        self.store.connection.execute("INSERT INTO form_evidence_links VALUES (?, ?, ?)",
            ["form-run", "FORM-1", "EP001-P001:shen-visible"])
        self.packet = {"packet_id": "EP001-P001", "episode": 1,
                       "block_metadata": [{"block_id": "EP001-S001-B0001", "source_text": "沈砚脱下灰斗篷。"}]}

    def tearDown(self):
        self.store.close()
        self.temporary.cleanup()

    def ingest(self, text="沈砚脱下灰斗篷。", participants=None):
        wire = {"n": [{"summary": "沈砚现身", "participants": participants if participants is not None else [{"subject": "shen", "role": "现身"}],
                       "evidence": [{"block": 1, "text": text}]}]}
        narrative.ingest_events(self.store, wire, self.packet, {"subjects": [{"subjectKey": "shen"}]}, "a" * 64)
        return wire

    def receipt(self, payload, level="core"):
        return {"assessments": [{"formId": "FORM-1", "status": "assessed", "level": level,
            "reason": "现身揭露身份", "tags": ["身份／关系揭示"], "focus": "灰斗篷", "evidenceIds": ["EP001-S001-B0001"]}],
            "links": [], "requestedSceneIds": []}

    def commit_fixture(self, stage, item, receipt):
        narrative.validate_receipt(receipt, item["payload"]["businessPayload"])
        self.store.connection.execute("INSERT INTO agent_receipts (run_id,stage,item_id,input_sha256,payload_sha256,payload,commit_seq) VALUES (?, ?, ?, ?, ?, ?, ?)",
            ["run", stage, item["itemId"], item["inputSha256"], narrative._hash(receipt), json.dumps(receipt), self.store.next_commit_seq()])
        self.store.connection.execute("UPDATE stage_items SET status='COMMITTED' WHERE run_id='run' AND stage=? AND item_id=?", [stage, item["itemId"]])

    def test_source_and_subject_validation_and_no_asset_consequences(self):
        with self.assertRaisesRegex(ValueError, "verbatim"):
            self.ingest("他穿着金甲")
        with self.assertRaisesRegex(ValueError, "unknown subject"):
            self.ingest(participants=[{"subject": "invented", "role": "开门"}])
        wire = self.ingest(participants=[])
        wire["n"].append(wire["n"][0])
        with self.assertRaisesRegex(ValueError, "Duplicate"):
            narrative.ingest_events(self.store, wire, self.packet, {"subjects": []}, "a" * 64)
        narrative.prepare_items(self.store, "run", "entity-run", "form-run")
        item = stage_items(self.store, "run", "narrative")[0]
        self.assertNotIn(":", item["itemId"], "item IDs must be legal Windows receipt filenames")
        self.assertEqual(item["payload"]["businessPayload"]["events"][0]["entityIds"], [])

    def test_empty_event_coverage_remains_unassessed(self):
        narrative.prepare_items(self.store, "run", "entity-run", "form-run")
        narrative.materialize(self.store, "run")
        importance = narrative.importance_for_form(self.store, "run", "FORM-1")
        self.assertEqual(importance["status"], "unassessed")
        self.assertIsNone(importance["level"])

    def test_failed_page_retry_preserves_receipt_history(self):
        self.ingest()
        narrative.prepare_items(self.store, "run", "entity-run", "form-run")
        item = stage_items(self.store, "run", "narrative")[0]
        payload = item["payload"]["businessPayload"]
        self.commit_fixture("narrative", item, narrative.failed_receipt(payload, "network"))
        narrative.materialize(self.store, "run")
        self.assertEqual(narrative.importance_for_form(self.store, "run", "FORM-1")["status"], "failed")
        narrative.prepare_retry_items(self.store, "run")
        retry = stage_items(self.store, "run", "narrative_context")[0]
        self.commit_fixture("narrative_context", retry, self.receipt(payload))
        narrative.materialize(self.store, "run")
        self.assertEqual(narrative.importance_for_form(self.store, "run", "FORM-1")["level"], "core")
        self.assertEqual(self.store.connection.execute("SELECT count(*) FROM agent_receipts").fetchone()[0], 2)
        self.assertEqual(narrative.prepare_retry_items(self.store, "run"), [])

    def test_minor_receipt_is_persisted_as_a_grade(self):
        self.ingest()
        narrative.prepare_items(self.store, "run", "entity-run", "form-run")
        item = stage_items(self.store, "run", "narrative")[0]
        receipt = self.receipt(item["payload"]["businessPayload"], level="minor")
        receipt["assessments"][0].update(reason="只作短暂陪衬。", tags=[], focus="")
        self.commit_fixture("narrative", item, receipt)
        narrative.materialize(self.store, "run")
        importance = narrative.importance_for_form(self.store, "run", "FORM-1")
        self.assertEqual(importance["status"], "assessed")
        self.assertEqual(importance["level"], "minor")

    def test_invalid_form_and_one_sided_cause_are_rejected(self):
        self.ingest()
        narrative.prepare_items(self.store, "run", "entity-run", "form-run")
        payload = stage_items(self.store, "run", "narrative")[0]["payload"]["businessPayload"]
        receipt = self.receipt(payload)
        receipt["assessments"][0]["formId"] = "wrong"
        with self.assertRaisesRegex(ValueError, "form reference"):
            narrative.validate_receipt(receipt, payload)
        receipt = self.receipt(payload)
        receipt["links"] = [{"fromEventId": payload["events"][0]["eventId"], "toEventId": "invented", "type": "cause", "reason": "猜测", "evidenceIds": ["EP001-S001-B0001"]}]
        with self.assertRaisesRegex(ValueError, "link invalid"):
            narrative.validate_receipt(receipt, payload)


if __name__ == "__main__":
    unittest.main()
