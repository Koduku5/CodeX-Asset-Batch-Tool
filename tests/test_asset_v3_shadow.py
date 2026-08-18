from __future__ import annotations

import sys
import unittest
import uuid
import json
from pathlib import Path

LIB = Path(__file__).resolve().parents[1] / "engine" / "scripts" / "lib"
if str(LIB) not in sys.path:
    sys.path.insert(0, str(LIB))

from asset_v3_shadow import AssetV3ShadowError, V3ShadowStore, _confirmation_root


def episode(number: int, subject: str, name: str, block: str, hint: str = "unspecified"):
    return {
        "schemaVersion": 3, "episode": number, "sourceSha256": "a" * 64,
        "facts": [{"factId": "F1", "kind": "visual_state", "subjectId": subject, "predicate": "外观", "statement": "黑色长外套", "evidenceBlockIds": [block]}],
        "subjects": [{"subjectId": subject, "category": "characters", "nameClaims": [{"name": name, "role": "primary", "evidenceBlockIds": [block]}], "identityFactIds": [], "evidenceBlockIds": [block]}],
        "appearances": [{"appearanceId": "A1", "subjectId": subject, "presentationOrder": 1, "visualFactIds": ["F1"], "evidenceBlockIds": [block], "continuity": "unknown", "formHint": hint}],
        "exclusions": [], "coverage": {"processedBlockIds": [block], "unresolvedBlockIds": []},
    }


def complete_identity_as_same(store, member_ids):
    family = store.prepare_identity_inputs()["familyIds"][0]
    package = json.loads((store.paths.identity_inputs / f"{family}.json").read_text(encoding="utf-8"))
    store.write_identity_decision(family, {
        "familyId": family, "inputSha256": package["inputSha256"],
        "partitions": [{
            "partitionId": "P1", "memberSubjectIds": member_ids,
            "canonicalSubjectId": member_ids[0], "evidenceSubjectIds": member_ids,
        }],
        "cannotLinks": [], "relatedLinks": [], "unresolvedSubjectIds": [],
    })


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

    def test_confirmation_root_groups_repeated_cases_without_dropping_items(self):
        self.assertEqual("斗篷", _confirmation_root(["灰斗篷", "灰雨斗篷"]))
        self.assertEqual("死亡证明", _confirmation_root(["沈砚的死亡证明", "死亡证明"]))
        self.assertEqual("账册文书", _confirmation_root(["烧焦账页", "调度记录"]))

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
        resumed_identity = store.prepare_identity_inputs()
        self.assertEqual([], resumed_identity["familyIds"])
        self.assertEqual(1, resumed_identity["reusedFamilyCount"])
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
        resumed_visual = store.prepare_visual_inputs()
        self.assertEqual([], resumed_visual["agentEntityIds"])
        self.assertEqual(1, resumed_visual["reusedAgentEntityCount"])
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
        resumed = store.prepare_recall_audit()
        self.assertEqual([], resumed["auditIds"])
        self.assertEqual(1, resumed["reusedAuditCount"])
        self.assertEqual(1, store.apply_recall_audit()["familyCount"])
        family = store.prepare_identity_inputs()["familyIds"][0]
        identity_package = __import__("json").loads(
            (store.paths.identity_inputs / f"{family}.json").read_text(encoding="utf-8")
        )
        self.assertEqual({"EP0001:S1", "EP0030:S2"}, set(identity_package["allMemberSubjectIds"]))

    def test_recall_audit_only_packages_disconnected_families(self):
        store = V3ShadowStore(self.root, "no-false-recall")
        store.initialize([1, 2])
        store.ingest_episode(episode(1, "S1", "周炎", "EP0001-B00001"), {"EP0001-B00001"})
        store.ingest_episode(episode(2, "S2", "周炎", "EP0002-B00001"), {"EP0002-B00001"})
        sealed = store.seal()
        self.assertEqual(0, sealed["recallAuditCount"])
        self.assertEqual([], store.prepare_recall_audit()["auditIds"])

    def test_direct_address_then_action_creates_candidate_family_not_same_link(self):
        originals = self.root / "cache" / "screenplay" / "单集原文"
        originals.mkdir(parents=True)
        source = {
            "episode": 4,
            "blocks": [
                {"blockId": "EP0004-B00021", "text": "白蔷薇：七哥，左边！"},
                {"blockId": "EP0004-B00022", "text": "巡灯队长封住楼梯。男人拉着苏绮撞开窄门。"},
            ],
            "structure": {
                "units": [
                    {"blockId": "EP0004-B00021", "sceneId": "SC1", "kind": "dialogue", "text": "白蔷薇：七哥，左边！"},
                    {"blockId": "EP0004-B00022", "sceneId": "SC1", "kind": "action", "text": "巡灯队长封住楼梯。男人拉着苏绮撞开窄门。"},
                ],
                "interactions": [{
                    "type": "direct_address", "blockId": "EP0004-B00021",
                    "sceneId": "SC1", "actor": "白蔷薇", "target": "七哥",
                }],
            },
        }
        (originals / "第004集.json").write_text(json.dumps(source, ensure_ascii=False), encoding="utf-8")
        payload = episode(4, "MAN", "男人", "EP0004-B00022", "new")
        payload["facts"].append({
            "factId": "F2", "kind": "identity", "subjectId": "SEVEN",
            "predicate": "direct_address", "statement": "白蔷薇呼叫七哥",
            "evidenceBlockIds": ["EP0004-B00021"],
        })
        payload["subjects"].append({
            "subjectId": "SEVEN", "category": "characters",
            "nameClaims": [{"name": "七哥", "role": "primary", "evidenceBlockIds": ["EP0004-B00021"]}],
            "identityFactIds": ["F2"], "evidenceBlockIds": ["EP0004-B00021"],
        })
        payload["coverage"] = {"processedBlockIds": ["EP0004-B00021", "EP0004-B00022"], "unresolvedBlockIds": []}
        store = V3ShadowStore(self.root, "local-structural-route")
        store.initialize([4])
        store.ingest_episode(payload, {"EP0004-B00021", "EP0004-B00022"})
        sealed = store.seal()
        self.assertEqual(1, sealed["familyCount"])
        package_ids = store.prepare_recall_audit()["auditIds"]
        self.assertEqual([], package_ids)
        store.apply_recall_audit()
        family = store.prepare_identity_inputs()["familyIds"][0]
        package = json.loads((store.paths.identity_inputs / f"{family}.json").read_text(encoding="utf-8"))
        self.assertEqual(1, len(package["localCandidateLinks"]))

    def test_complete_outfit_change_forces_visual_agent_even_when_hint_is_same(self):
        store = V3ShadowStore(self.root, "outfit-change")
        store.initialize([1, 2])
        first = episode(1, "S1", "苏绮", "EP0001-B00001", "same")
        second = episode(2, "S2", "苏绮", "EP0002-B00001", "same")
        second["facts"][0]["statement"] = "深青礼服"
        store.ingest_episode(first, {"EP0001-B00001"})
        store.ingest_episode(second, {"EP0002-B00001"})
        store.seal()
        self.complete_recall_audit(store)
        complete_identity_as_same(store, ["EP0001:S1", "EP0002:S2"])
        store.materialize_entities()
        prepared = store.prepare_visual_inputs()
        self.assertEqual(1, prepared["agentEntityCount"])
        package = json.loads((store.paths.visual_inputs / "ENTITY-000001.json").read_text(encoding="utf-8"))
        self.assertTrue(package["strongOutfitChangeDetected"])

    def test_empty_continuous_appearance_must_inherit_known_form(self):
        store = V3ShadowStore(self.root, "visual-inheritance")
        store.initialize([1, 2])
        first = episode(1, "S1", "沈砚", "EP0001-B00001", "ambiguous")
        second = episode(2, "S2", "沈砚", "EP0002-B00001", "same")
        second["facts"] = []
        second["appearances"][0]["visualFactIds"] = []
        second["appearances"][0]["continuity"] = "continuous"
        store.ingest_episode(first, {"EP0001-B00001"})
        store.ingest_episode(second, {"EP0002-B00001"})
        store.seal()
        self.complete_recall_audit(store)
        complete_identity_as_same(store, ["EP0001:S1", "EP0002:S2"])
        store.materialize_entities()
        store.prepare_visual_inputs()
        package = json.loads((store.paths.visual_inputs / "ENTITY-000001.json").read_text(encoding="utf-8"))
        ids = package["appearanceIds"]
        with self.assertRaises(AssetV3ShadowError):
            store.write_visual_decision("ENTITY-000001", {
                "entityId": "ENTITY-000001", "inputSha256": package["inputSha256"],
                "forms": [
                    {"formId": "F1", "appearanceIds": [ids[0]], "canonicalAppearanceId": ids[0], "productionRoute": "characters", "evidenceAppearanceIds": [ids[0]]},
                    {"formId": "F2", "appearanceIds": [ids[1]], "canonicalAppearanceId": ids[1], "productionRoute": "characters", "evidenceAppearanceIds": [ids[1]]},
                ],
                "unresolvedAppearanceIds": [ids[1]],
            })

    def test_fixed_scene_structure_is_audited_but_not_projected_as_prop(self):
        payload = episode(1, "P1", "旧柜", "EP0001-B00001")
        payload["subjects"][0]["category"] = "props"
        payload["facts"][0]["statement"] = "旧柜位于地下卷宗室"
        store = V3ShadowStore(self.root, "prop-eligibility")
        store.initialize([1])
        store.ingest_episode(payload, {"EP0001-B00001"})
        store.seal()
        self.complete_recall_audit(store)
        store.prepare_identity_inputs()
        store.materialize_entities()
        store.prepare_visual_inputs()
        self.assertEqual(0, store.project()["assetCount"])
        projection = json.loads(store.paths.projection.read_text(encoding="utf-8"))
        self.assertEqual("旧柜", projection["assetEligibilityExclusions"][0]["item"])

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

    def test_compositional_historical_surname_is_preserved_as_derived_alias(self):
        payload = episode(6, "YE", "叶蘅", "EP0006-B00001")
        payload["facts"].extend([
            {
                "factId": "F2", "kind": "identity", "subjectId": "YE",
                "predicate": "current_surname_ye", "statement": "叶蘅明确表示自己现在姓叶。",
                "evidenceBlockIds": ["EP0006-B00001"],
            },
            {
                "factId": "F3", "kind": "identity", "subjectId": "YE",
                "predicate": "childhood_surname_shen", "statement": "叶蘅明确表示自己小时候姓沈。",
                "evidenceBlockIds": ["EP0006-B00001"],
            },
        ])
        payload["subjects"][0]["identityFactIds"] = ["F2", "F3"]
        store = V3ShadowStore(self.root, "derived-name")
        store.initialize([6])
        store.ingest_episode(payload, {"EP0006-B00001"})
        store.seal()
        self.complete_recall_audit(store)
        store.prepare_identity_inputs()
        store.materialize_entities()
        store.prepare_visual_inputs()
        store.project()
        projection = json.loads(store.paths.projection.read_text(encoding="utf-8"))
        self.assertIn("沈蘅", projection["assets"]["characters"][0]["aliases"])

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
