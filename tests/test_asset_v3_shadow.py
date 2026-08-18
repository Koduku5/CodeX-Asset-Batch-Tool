from __future__ import annotations

import sys
import unittest
import uuid
from pathlib import Path

LIB = Path(__file__).resolve().parents[1] / "engine" / "scripts" / "lib"
if str(LIB) not in sys.path:
    sys.path.insert(0, str(LIB))

from asset_v3_shadow import AssetV3ShadowError, V3ShadowStore


def episode(number: int, subject: str, name: str, block: str, hint: str = "unspecified"):
    return {
        "schemaVersion": 3, "episode": number, "sourceSha256": "a" * 64,
        "facts": [{"factId": "F1", "kind": "visual_state", "subjectId": subject, "predicate": "外观", "statement": "黑色长外套", "evidenceBlockIds": [block]}],
        "subjects": [{"subjectId": subject, "category": "characters", "nameClaims": [{"name": name, "role": "primary", "evidenceBlockIds": [block]}], "identityFactIds": [], "evidenceBlockIds": [block]}],
        "appearances": [{"appearanceId": "A1", "subjectId": subject, "presentationOrder": 1, "visualFactIds": ["F1"], "evidenceBlockIds": [block], "continuity": "unknown", "formHint": hint}],
        "exclusions": [], "coverage": {"processedBlockIds": [block], "unresolvedBlockIds": []},
    }


class AssetV3ShadowTests(unittest.TestCase):
    def setUp(self):
        self.root = Path.cwd() / ".local" / "asset-v3-test-runs" / f"{self._testMethodName}-{uuid.uuid4().hex}"
        self.root.mkdir(parents=True)

    def tearDown(self):
        # The sandbox may revoke deletion access to dynamically created test
        # directories between process boundaries. Runs use unique roots and
        # stay under ignored .local state, so teardown need not be destructive.
        pass

    def complete_recall_audit(self, store):
        prepared = store.prepare_recall_audit()
        for audit_id in prepared["auditIds"]:
            package = __import__("json").loads(
                (store.paths.recall_audit_inputs / f"{audit_id}.json").read_text(encoding="utf-8")
            )
            store.write_recall_audit_decision(audit_id, {
                "auditId": audit_id, "inputSha256": package["inputSha256"],
                "candidateFamilyGroups": [],
            })
        store.apply_recall_audit()

    def test_complete_partition_flow_stays_in_shadow(self):
        store = V3ShadowStore(self.root, "golden-run")
        store.initialize([1, 30])
        store.ingest_episode(episode(1, "S1", "老周", "EP0001-B00001", "ambiguous"), {"EP0001-B00001"})
        store.ingest_episode(episode(30, "S2", "周炎", "EP0030-B00001", "ambiguous"), {"EP0030-B00001"})
        sealed = store.seal()
        self.assertEqual(2, sealed["familyCount"])
        # No shared evidence means V3 makes no false must-link; both singleton
        # entities survive for the later recall audit rather than disappearing.
        self.complete_recall_audit(store)
        store.prepare_identity_inputs()
        store.materialize_entities()
        prepared = store.prepare_visual_inputs()
        self.assertEqual(2, prepared["autoEntityCount"])
        projected = store.project()
        self.assertTrue(projected["shadow"])
        self.assertFalse((self.root / "cache").exists())

    def test_identity_receipt_must_cover_entire_candidate_family(self):
        store = V3ShadowStore(self.root, "same-name")
        store.initialize([1, 2])
        store.ingest_episode(episode(1, "S1", "周炎", "EP0001-B00001"), {"EP0001-B00001"})
        store.ingest_episode(episode(2, "S2", "周炎", "EP0002-B00001"), {"EP0002-B00001"})
        store.seal()
        self.complete_recall_audit(store)
        descriptor = store.prepare_identity_inputs()["familyIds"][0]
        package = __import__("json").loads((store.paths.identity_inputs / f"{descriptor}.json").read_text(encoding="utf-8"))
        incomplete = {"familyId": descriptor, "inputSha256": package["inputSha256"], "partitions": [{"partitionId": "P1", "memberSubjectIds": ["EP0001:S1"], "canonicalSubjectId": "EP0001:S1", "evidenceSubjectIds": ["EP0001:S1"]}], "cannotLinks": [], "relatedLinks": [], "unresolvedSubjectIds": []}
        with self.assertRaises(AssetV3ShadowError):
            store.write_identity_decision(descriptor, incomplete)

    def test_full_identity_and_visual_partitions_project_separate_forms(self):
        store = V3ShadowStore(self.root, "full-flow")
        store.initialize([1, 2])
        store.ingest_episode(episode(1, "S1", "周炎", "EP0001-B00001", "ambiguous"), {"EP0001-B00001"})
        store.ingest_episode(episode(2, "S2", "周炎", "EP0002-B00001", "new"), {"EP0002-B00001"})
        store.seal()
        self.complete_recall_audit(store)
        family = store.prepare_identity_inputs()["familyIds"][0]
        identity_package = __import__("json").loads((store.paths.identity_inputs / f"{family}.json").read_text(encoding="utf-8"))
        store.write_identity_decision(family, {
            "familyId": family, "inputSha256": identity_package["inputSha256"],
            "partitions": [{"partitionId": "P1", "memberSubjectIds": ["EP0001:S1", "EP0002:S2"], "canonicalSubjectId": "EP0001:S1", "evidenceSubjectIds": ["EP0001:S1", "EP0002:S2"]}],
            "cannotLinks": [], "relatedLinks": [], "unresolvedSubjectIds": [],
        })
        store.materialize_entities()
        self.assertEqual(1, store.prepare_visual_inputs()["agentEntityCount"])
        visual_package = __import__("json").loads((store.paths.visual_inputs / "ENTITY-000001.json").read_text(encoding="utf-8"))
        ids = visual_package["appearanceIds"]
        store.write_visual_decision("ENTITY-000001", {
            "entityId": "ENTITY-000001", "inputSha256": visual_package["inputSha256"],
            "forms": [
                {"formId": "FORM-BASE", "appearanceIds": [ids[0]], "canonicalAppearanceId": ids[0], "productionRoute": "characters", "evidenceAppearanceIds": [ids[0]]},
                {"formId": "FORM-ARMOR", "appearanceIds": [ids[1]], "canonicalAppearanceId": ids[1], "productionRoute": "characters", "evidenceAppearanceIds": [ids[1]]},
            ], "unresolvedAppearanceIds": [],
        })
        store.project()
        projection = __import__("json").loads(store.paths.projection.read_text(encoding="utf-8"))
        characters = projection["assets"]["characters"]
        self.assertEqual(2, len(characters))
        self.assertEqual({"ENTITY-000001"}, {item["entityId"] for item in characters})
        self.assertTrue(all(item["scriptSetting"] == "黑色长外套" for item in characters))
        self.assertTrue(all(item["productionNotes"] is None for item in characters))

    def test_recall_audit_routes_different_names_into_one_identity_family(self):
        store = V3ShadowStore(self.root, "alias-bridge")
        store.initialize([1, 30])
        store.ingest_episode(episode(1, "S1", "老周", "EP0001-B00001"), {"EP0001-B00001"})
        store.ingest_episode(episode(30, "S2", "铁血侠", "EP0030-B00001"), {"EP0030-B00001"})
        store.seal()
        prepared = store.prepare_recall_audit()
        self.assertEqual(1, len(prepared["auditIds"]))
        audit_id = prepared["auditIds"][0]
        package = __import__("json").loads(
            (store.paths.recall_audit_inputs / f"{audit_id}.json").read_text(encoding="utf-8")
        )
        store.write_recall_audit_decision(audit_id, {
            "auditId": audit_id, "inputSha256": package["inputSha256"],
            "candidateFamilyGroups": [{"familyIds": package["familyIds"], "reason": "称谓和身份事实存在连续指向"}],
        })
        self.assertEqual(1, store.apply_recall_audit()["familyCount"])
        family = store.prepare_identity_inputs()["familyIds"][0]
        identity_package = __import__("json").loads(
            (store.paths.identity_inputs / f"{family}.json").read_text(encoding="utf-8")
        )
        self.assertEqual({"EP0001:S1", "EP0030:S2"}, set(identity_package["allMemberSubjectIds"]))

    def test_seal_rejects_missing_episode(self):
        store = V3ShadowStore(self.root, "missing")
        store.initialize([1, 2])
        store.ingest_episode(episode(1, "S1", "周炎", "EP0001-B00001"), {"EP0001-B00001"})
        with self.assertRaises(AssetV3ShadowError):
            store.seal()

    def test_identity_only_subject_is_retained_but_not_projected_as_asset(self):
        store = V3ShadowStore(self.root, "identity-only")
        payload = episode(1, "S1", "沈先生", "EP0001-B00001")
        payload["facts"] = [{
            "factId": "F1", "kind": "identity", "subjectId": "S1",
            "predicate": "被提及", "statement": "档案中提到沈先生",
            "evidenceBlockIds": ["EP0001-B00001"],
        }]
        payload["appearances"] = []
        store.initialize([1])
        store.ingest_episode(payload, {"EP0001-B00001"})
        store.seal()
        self.complete_recall_audit(store)
        store.prepare_identity_inputs()
        store.materialize_entities()
        prepared = store.prepare_visual_inputs()
        self.assertEqual(0, prepared["agentEntityCount"])
        self.assertEqual(0, prepared["autoEntityCount"])
        projected = store.project()
        self.assertEqual(0, projected["assetCount"])

    def test_rollback_restores_a_run_local_checkpoint(self):
        store = V3ShadowStore(self.root, "rollback")
        store.initialize([1, 2])
        first = store.ingest_episode(
            episode(1, "S1", "周炎", "EP0001-B00001"), {"EP0001-B00001"},
        )
        store.ingest_episode(
            episode(2, "S2", "老周", "EP0002-B00001"), {"EP0002-B00001"},
        )

        restored = store.rollback(first["checkpointId"])

        self.assertEqual(first["checkpointId"], restored["rolledBackTo"])
        self.assertTrue((store.paths.rollback_backups / restored["rollbackBackupId"] / "snapshot" / "episodes" / "EP0002.json").exists())
        self.assertEqual([1], store.status()["completedEpisodes"])
        checkpoints = store.list_checkpoints()
        self.assertEqual(first["checkpointId"], checkpoints["activeCheckpointId"])
        self.assertFalse((self.root / "cache").exists())


if __name__ == "__main__":
    unittest.main()
