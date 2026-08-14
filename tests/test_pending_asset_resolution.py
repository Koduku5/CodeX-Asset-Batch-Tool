import json
import hashlib
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
LIB_DIR = ROOT / "engine" / "scripts" / "lib"
PIPELINE_DIR = ROOT / "engine" / "scripts" / "pipeline"
for module_root in (LIB_DIR, PIPELINE_DIR):
    if str(module_root) not in sys.path:
        sys.path.insert(0, str(module_root))
import pending_asset_resolution as MODULE  # noqa: E402
import pending_asset_decisions as DECISION_MODULE  # noqa: E402
from pending_asset_contracts import canonical_sha256, pending_revision  # noqa: E402
import pipeline_protocol  # noqa: E402
import pipeline_transaction_protocol  # noqa: E402


def asset(name, episode, order, asset_id, aliases=None, setting=None):
    return {
        "assetId": asset_id,
        "assetName": name,
        "productionNotes": None,
        "scriptSetting": setting or f"{name}的剧本事实",
        "inferenceBasis": None,
        "aliases": list(aliases or []),
        "faction": "现代都市｜项目组",
        "firstRequiredEpisode": episode,
        "firstRequiredOrder": order,
    }


def without_id(record):
    return {key: value for key, value in record.items() if key != "assetId"}


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False) + "\n", encoding="utf-8")


class PendingAssetResolutionTests(unittest.TestCase):
    def make_cache(self):
        temporary = tempfile.TemporaryDirectory()
        cache = Path(temporary.name) / "cache"
        analyses = cache / "单集分析"
        analyses.mkdir(parents=True)
        base_assets = {category: [] for category in MODULE.CATEGORY_FILES}
        zhao = asset("赵媛", 8, 1, "CHAR-001-EP8", ["赵总"])
        later = asset("林助理", 30, 2, "CHAR-002-EP30")
        base_assets["characters"] = [zhao, later]
        for episode, records in ((8, [zhao]), (30, [later])):
            (analyses / f"第{episode:03d}集.json").write_text(
                json.dumps(
                    {
                        "source": "test.docx",
                        "episode": episode,
                        "scriptAnalysis": [],
                        "assets": {
                            **{category: [] for category in MODULE.CATEGORY_FILES},
                            "characters": [dict(record) for record in records],
                        },
                        "exclusions": [],
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
        return temporary, cache, base_assets

    def pending(self, decision, final_asset=None, target=None, target_pending=None):
        value = {
            "pendingId": "PENDING-CHAR-0123456789abcdef",
            "episode": 30,
            "observedEpisodes": [30],
            "candidate": "《那时的我们》项目赵总",
            "proposedCategory": "characters",
            "firstRequiredEpisode": 30,
            "firstRequiredOrder": 1,
            "draftAsset": without_id(
                asset("《那时的我们》项目赵总", 30, 1, "CHAR-999-EP30", ["赵总"])
            ),
            "conflicts": [
                {
                    "category": "characters",
                    "assetId": "CHAR-001-EP8",
                    "assetName": "赵媛",
                    "sharedValue": "赵总",
                }
            ],
            "assetIds": [],
            "assetNames": [],
            "issue": "名称冲突",
            "impact": "需要人工确认",
            "status": "resolved",
            "decision": decision,
            "resolution": "人工已经核对",
            "resolvedAt": "2026-08-06T12:00:00+08:00",
        }
        if final_asset is not None:
            value["finalAsset"] = final_asset
        if target is not None:
            value["targetAssetId"] = target
        if target_pending is not None:
            value["targetPendingId"] = target_pending
        return value

    def make_decision_root(self, pending_items):
        temporary, cache, assets = self.make_cache()
        root = cache.parent
        registry = cache / "累计记录"
        for category, filename in MODULE.CATEGORY_FILES.items():
            write_json(registry / filename, assets[category])
        write_json(cache / "待确认记录.json", pending_items)
        self.write_appearance_ledger(cache, [
            self.appearance_contribution(
                f"CAND-PENDING-{index:04d}",
                pending_id=item["pendingId"],
                episode=int(item["firstRequiredEpisode"]),
                scene=f"PENDING-{index:04d}",
            )
            for index, item in enumerate(pending_items, start=1)
            if item.get("proposedCategory") in {"characters", "creatures", "extras"}
        ])
        source_manifest = [{
            "name": "测试剧本.txt",
            "size": 12,
            "sha256": hashlib.sha256(b"test-source").hexdigest(),
        }]
        write_json(cache / "阅读进度.json", {
            "status": "complete",
            "sourceManifest": source_manifest,
            "discoveredEpisodes": [8, 30],
            "completedEpisodes": [8, 30],
        })
        world = {"records": [{
            "item": "启明集团｜组织关系",
            "content": "启明集团采用明确的管理层级与项目责任制度，成员按职责协同。",
        }]}
        facts_fingerprint = canonical_sha256(world)
        write_json(registry / "世界观记录.json", world)
        receipt = {
            "factsFingerprint": facts_fingerprint,
            "totalRecords": 1,
            "pageSize": 40,
            "coveredOffsets": [0],
            "nextOffset": None,
            "complete": True,
        }
        write_json(cache / "世界观分页进度.json", receipt)
        overview = {
            "version": 2,
            "content": "启明集团以明确的管理层级和项目责任制度组织协作。",
            "factsFingerprint": facts_fingerprint,
            "coverageFingerprint": canonical_sha256(receipt),
            "finalizedAt": "2026-08-06T00:00:00Z",
        }
        write_json(cache / "世界观总览.json", overview)
        return temporary, root, cache, source_manifest, canonical_sha256(overview)

    def unresolved(self, pending_id="PENDING-CHAR-0123456789abcdef"):
        value = self.pending("exclude")
        value["pendingId"] = pending_id
        for field in ("decision", "resolution", "resolvedAt", "targetAssetId", "finalAsset"):
            value.pop(field, None)
        value["status"] = "pending"
        return value

    @staticmethod
    def write_appearance_ledger(cache, contributions):
        write_json(cache / "角色出场统计来源.json", {
            "version": 1,
            "contributions": contributions,
        })

    @staticmethod
    def appearance_contribution(
        candidate_id,
        *,
        entity_id=None,
        pending_id=None,
        episode=30,
        scene="SCENE-1",
        speaking=False,
    ):
        scene_id = f"EP{episode:04d}:{scene}"
        return {
            "candidateId": candidate_id,
            "entityId": entity_id,
            "pendingId": pending_id,
            "episodeIds": [episode],
            "sceneIds": [scene_id],
            "speakingSceneIds": [scene_id] if speaking else [],
            "mentionedOnlySceneIds": [],
        }

    @staticmethod
    def operation_payload(operation, source_manifest, overview_fingerprint, revision, **values):
        return {
            "operation": operation,
            "expectedSourceManifest": source_manifest,
            "expectedWorldOverviewFingerprint": overview_fingerprint,
            "expectedDecisionRevision": revision,
            **values,
        }

    def test_empty_generation_placeholders_do_not_block_id_compaction(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            cache = root / "cache"
            cache.mkdir()
            for relative, value in MODULE.EMPTY_DOWNSTREAM_PLACEHOLDERS.items():
                path = root / relative
                path.write_text(json.dumps(value), encoding="utf-8")
            MODULE.assert_no_downstream_artifacts(root)

    def test_nonempty_or_invalid_generation_state_still_blocks_id_compaction(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            cache = root / "cache"
            cache.mkdir()
            (cache / "出图队列.json").write_text('{"version":4,"items":[{"assetId":"CHAR-001"}]}', encoding="utf-8")
            (cache / "出图进度.json").write_text("{broken", encoding="utf-8")
            with self.assertRaisesRegex(MODULE.UserError, "禁止自动整理编号"):
                MODULE.assert_no_downstream_artifacts(root)

    def test_independent_decision_inserts_by_source_order_and_remaps_later_id(self):
        temporary, cache, assets = self.make_cache()
        self.addCleanup(temporary.cleanup)
        final = without_id(asset("赵总（《那时的我们》项目）", 30, 1, "CHAR-999-EP30"))
        pending = [self.pending("independent", final)]

        values, result = MODULE.apply_staged_decisions(
            cache, assets, pending, {8, 30}, [8, 30]
        )

        characters = values[cache / "累计记录" / MODULE.CATEGORY_FILES["characters"]]
        self.assertEqual(
            ["CHAR-001-EP8", "CHAR-002-EP30", "CHAR-003-EP30"],
            [record["assetId"] for record in characters],
        )
        self.assertEqual("赵总（《那时的我们》项目）", characters[1]["assetName"])
        episode_30 = values[cache / "单集分析" / "第030集.json"]
        self.assertEqual(
            ["CHAR-003-EP30", "CHAR-002-EP30"],
            [record["assetId"] for record in episode_30["assets"]["characters"]],
        )
        self.assertEqual(["CHAR-002-EP30"], pending[0]["assetIds"])
        self.assertEqual(1, result["renumberedCount"])

    def test_independent_decision_never_reuses_a_legacy_draft_anchor(self):
        temporary, cache, assets = self.make_cache()
        self.addCleanup(temporary.cleanup)
        final = without_id(
            asset("赵媛替身", 8, 2, "CHAR-999-EP8", [], "人工核定后的完整事实")
        )
        pending_item = self.pending("independent", final)
        pending_item["candidate"] = "赵媛替身"
        pending_item["firstRequiredEpisode"] = 8
        pending_item["firstRequiredOrder"] = 2
        pending_item["observedEpisodes"] = [30]
        pending_item["draftAsset"] = asset(
            "赵媛替身", 8, 2, "CHAR-001-EP8", [], "后续集补充事实"
        )
        pending = [pending_item]

        values, result = MODULE.apply_staged_decisions(
            cache, assets, pending, {8, 30}, [8, 30]
        )

        characters = values[cache / "累计记录" / MODULE.CATEGORY_FILES["characters"]]
        self.assertEqual(3, len(characters))
        self.assertEqual(
            ["CHAR-001-EP8", "CHAR-002-EP8", "CHAR-003-EP30"],
            [record["assetId"] for record in characters],
        )
        self.assertEqual("人工核定后的完整事实", characters[1]["scriptSetting"])
        self.assertNotEqual(characters[0]["entityId"], characters[1]["entityId"])
        self.assertEqual(["CHAR-002-EP8"], pending_item["assetIds"])
        self.assertEqual(1, result["renumberedCount"])

    def test_exclusion_keeps_existing_formal_ids_and_adds_trace_to_episode(self):
        temporary, cache, assets = self.make_cache()
        self.addCleanup(temporary.cleanup)
        pending = [self.pending("exclude")]

        values, result = MODULE.apply_staged_decisions(
            cache, assets, pending, {8, 30}, [8, 30]
        )

        characters = values[cache / "累计记录" / MODULE.CATEGORY_FILES["characters"]]
        self.assertEqual(
            ["CHAR-001-EP8", "CHAR-002-EP30"],
            [record["assetId"] for record in characters],
        )
        episode_30 = values[cache / "单集分析" / "第030集.json"]
        self.assertEqual("《那时的我们》项目赵总", episode_30["exclusions"][0]["item"])
        self.assertEqual(0, result["renumberedCount"])

    def test_merge_uses_target_lineage_and_human_final_record(self):
        temporary, cache, assets = self.make_cache()
        self.addCleanup(temporary.cleanup)
        target = without_id(
            asset("赵媛", 8, 1, "CHAR-001-EP8", ["赵总"], "人工合并后的完整事实")
        )
        pending = [self.pending("merge", target, "CHAR-001-EP8")]

        values, _ = MODULE.apply_staged_decisions(
            cache, assets, pending, {8, 30}, [8, 30]
        )

        characters = values[cache / "累计记录" / MODULE.CATEGORY_FILES["characters"]]
        self.assertEqual("人工合并后的完整事实", characters[0]["scriptSetting"])
        episode_30 = values[cache / "单集分析" / "第030集.json"]
        merged = next(
            record
            for record in episode_30["assets"]["characters"]
            if record["assetId"] == "CHAR-001-EP8"
        )
        self.assertEqual("人工合并后的完整事实", merged["scriptSetting"])
        self.assertEqual(["CHAR-001-EP8"], pending[0]["assetIds"])
        self.assertEqual(characters[0]["entityId"], pending[0]["entityId"])

    def test_new_form_reuses_entity_but_allocates_a_distinct_asset(self):
        temporary, cache, assets = self.make_cache()
        self.addCleanup(temporary.cleanup)
        final = without_id(
            asset("赵媛（晚宴形态）", 30, 1, "TEMP", ["赵媛", "赵总"])
        )
        pending = [self.pending("new_form", final, "CHAR-001-EP8")]

        values, _ = MODULE.apply_staged_decisions(
            cache, assets, pending, {8, 30}, [8, 30]
        )

        characters = values[cache / "累计记录" / MODULE.CATEGORY_FILES["characters"]]
        original = next(record for record in characters if record["assetName"] == "赵媛")
        new_form = next(record for record in characters if record["assetName"] == "赵媛（晚宴形态）")
        self.assertEqual(original["entityId"], new_form["entityId"])
        self.assertNotEqual(original["assetId"], new_form["assetId"])
        self.assertEqual(new_form["entityId"], pending[0]["entityId"])

    def test_new_character_form_preserves_prior_extra_appearances_in_statistics(self):
        temporary, cache, assets = self.make_cache()
        self.addCleanup(temporary.cleanup)
        prior = asset("神秘旅人", 8, 2, "EXTRA-001-EP8", ["旅人"])
        prior["entityId"] = "ENTITY-000100"
        assets["extras"].append(prior)
        final = without_id(asset("韩烈", 30, 1, "TEMP", ["疤脸男人"]))
        pending_item = self.pending("new_form", final, "EXTRA-001-EP8")
        self.write_appearance_ledger(cache, [
            self.appearance_contribution(
                "CAND-EP0008-EXTRA-001",
                entity_id="ENTITY-000100",
                episode=8,
                scene="ROAD",
            ),
            self.appearance_contribution(
                "CAND-EP0030-CHAR-001",
                pending_id=pending_item["pendingId"],
                episode=30,
                scene="REVEAL",
                speaking=True,
            ),
        ])

        values, _ = MODULE.apply_staged_decisions(
            cache, assets, [pending_item], {8, 30}, [8, 30]
        )

        source = values[cache / "角色出场统计来源.json"]
        self.assertTrue(all(item["pendingId"] is None for item in source["contributions"]))
        statistics = values[cache / "角色出场统计.json"]
        record = next(item for item in statistics["records"] if item["entityId"] == "ENTITY-000100")
        self.assertEqual(2, record["episodeCount"])
        self.assertEqual(2, record["sceneCount"])
        self.assertEqual(1, record["speakingSceneCount"])
        compacted_extra = next(
            item["assetId"]
            for item in values[
                cache / "累计记录" / MODULE.CATEGORY_FILES["extras"]
            ]
            if item["entityId"] == "ENTITY-000100"
        )
        self.assertEqual(
            {compacted_extra, pending_item["finalAssetId"]},
            set(record["assetIds"]),
        )

    def test_pending_chain_unions_exact_events_under_one_entity(self):
        temporary, cache, assets = self.make_cache()
        self.addCleanup(temporary.cleanup)
        root_id = "PENDING-CHAR-0000000000000041"
        child_id = "PENDING-CHAR-0000000000000042"
        root = self.pending(
            "independent", without_id(asset("韩烈", 30, 1, "TEMP", [])),
        )
        root["pendingId"] = root_id
        child = self.pending("merge", target_pending=root_id)
        child["pendingId"] = child_id
        child["candidate"] = "韩烈"
        child["draftAsset"].update({"assetName": "韩烈", "aliases": []})
        self.write_appearance_ledger(cache, [
            self.appearance_contribution(
                "CAND-EP0030-CHAR-041", pending_id=root_id, scene="REVEAL",
            ),
            self.appearance_contribution(
                "CAND-EP0030-CHAR-042", pending_id=child_id, scene="CHASE", speaking=True,
            ),
        ])

        values, _ = MODULE.apply_staged_decisions(
            cache, assets, [child, root], {8, 30}, [8, 30]
        )

        statistics = values[cache / "角色出场统计.json"]
        record = next(item for item in statistics["records"] if item["entityId"] == root["entityId"])
        self.assertEqual(1, record["episodeCount"])
        self.assertEqual(2, record["sceneCount"])
        self.assertEqual(1, record["speakingSceneCount"])
        self.assertEqual(root["assetIds"], record["assetIds"])

    def test_exclude_removes_exact_pending_appearance_contribution(self):
        temporary, cache, assets = self.make_cache()
        self.addCleanup(temporary.cleanup)
        pending_item = self.pending("exclude")
        self.write_appearance_ledger(cache, [
            self.appearance_contribution(
                "CAND-EP0030-CHAR-EXCLUDED",
                pending_id=pending_item["pendingId"],
            ),
        ])

        values, _ = MODULE.apply_staged_decisions(
            cache, assets, [pending_item], {8, 30}, [8, 30]
        )

        self.assertEqual([], values[cache / "角色出场统计来源.json"]["contributions"])

    def test_scene_or_prop_pending_does_not_require_a_subject_appearance_contribution(self):
        temporary, cache, assets = self.make_cache()
        self.addCleanup(temporary.cleanup)
        pending_item = self.pending("exclude")
        pending_item["proposedCategory"] = "props"
        self.write_appearance_ledger(cache, [])

        values, _ = MODULE.apply_staged_decisions(
            cache, assets, [pending_item], {8, 30}, [8, 30]
        )

        self.assertEqual([], values[cache / "角色出场统计来源.json"]["contributions"])

    def test_public_appearance_statistics_without_source_ledger_fails_closed(self):
        temporary, cache, assets = self.make_cache()
        self.addCleanup(temporary.cleanup)
        write_json(cache / "角色出场统计.json", {
            "version": 2,
            "definitions": {},
            "records": [],
        })

        with self.assertRaisesRegex(MODULE.UserError, "缺少角色出场统计来源"):
            MODULE.apply_staged_decisions(
                cache, assets, [self.pending("exclude")], {8, 30}, [8, 30]
            )

    def test_episode_upsert_with_asset_id_never_overwrites_a_same_name_form(self):
        existing = asset("同名形态", 30, 1, "CHAR-001-EP30", [])
        incoming = asset("同名形态", 30, 2, "CHAR-002-EP30", [])
        analysis = {
            "assets": {
                **{category: [] for category in MODULE.CATEGORY_FILES},
                "characters": [existing],
            }
        }

        MODULE.upsert_episode_asset(analysis, "characters", incoming)

        self.assertEqual(
            ["CHAR-001-EP30", "CHAR-002-EP30"],
            [record["assetId"] for record in analysis["assets"]["characters"]],
        )

    def test_pending_target_merge_closes_an_all_uncertain_pair_without_anchor(self):
        temporary, cache, assets = self.make_cache()
        self.addCleanup(temporary.cleanup)
        root_id = "PENDING-CHAR-0000000000000001"
        child_id = "PENDING-CHAR-0000000000000002"
        final = without_id(asset("韩烈", 30, 1, "TEMP", []))
        root = self.pending("independent", dict(final))
        root["pendingId"] = root_id
        root["candidate"] = "旅人"
        child = self.pending("merge", target_pending=root_id)
        child["pendingId"] = child_id
        child["candidate"] = "疤脸男人"
        child["draftAsset"].update({"assetName": "疤脸男人", "aliases": []})

        values, _ = MODULE.apply_staged_decisions(
            cache, assets, [child, root], {8, 30}, [8, 30]
        )

        characters = values[cache / "累计记录" / MODULE.CATEGORY_FILES["characters"]]
        han_lie = [record for record in characters if record["assetName"] == "韩烈"]
        self.assertEqual(1, len(han_lie))
        self.assertEqual(root["assetIds"], child["assetIds"])
        self.assertEqual(root["entityId"], child["entityId"])

    def test_multiple_pending_candidates_can_reuse_one_pending_visual_form(self):
        temporary, cache, assets = self.make_cache()
        self.addCleanup(temporary.cleanup)
        root_id = "PENDING-CHAR-0000000000000021"
        root = self.pending(
            "independent", without_id(asset("韩烈", 30, 1, "TEMP", [])),
        )
        root["pendingId"] = root_id
        children = []
        for suffix, candidate_name in (("22", "旅人"), ("23", "疤脸男人")):
            child = self.pending("merge", target_pending=root_id)
            child["pendingId"] = f"PENDING-CHAR-00000000000000{suffix}"
            child["candidate"] = candidate_name
            child["draftAsset"].update({"assetName": candidate_name, "aliases": []})
            children.append(child)

        values, _ = MODULE.apply_staged_decisions(
            cache, assets, [*children, root], {8, 30}, [8, 30]
        )

        characters = values[cache / "累计记录" / MODULE.CATEGORY_FILES["characters"]]
        self.assertEqual(1, len([record for record in characters if record["assetName"] == "韩烈"]))
        self.assertTrue(all(child["assetIds"] == root["assetIds"] for child in children))
        self.assertTrue(all(child["entityId"] == root["entityId"] for child in children))

    def test_pending_form_merge_preserves_all_draft_facts_independent_of_child_order(self):
        snapshots = []
        for reverse_children in (False, True):
            temporary, cache, assets = self.make_cache()
            self.addCleanup(temporary.cleanup)
            root_id = "PENDING-CHAR-0000000000000041"
            root = self.pending(
                "independent",
                without_id(asset("韩烈", 30, 3, "TEMP", ["旅人"], "A 事实")),
            )
            root["pendingId"] = root_id
            root["finalAsset"]["faction"] = "求生玩家｜旅人"
            root["draftAsset"]["scriptSetting"] = "A 事实"
            root["draftAsset"]["faction"] = "求生玩家｜旅人"
            children = []
            for suffix, name, fact, alias, faction, order in (
                ("42", "疤脸男人", "B 事实", "疤脸旅人", "冻土区｜幸存者", 2),
                ("43", "网吧玩家", "C 事实", "韩先生", "现代都市｜网吧顾客", 1),
            ):
                child = self.pending("merge", target_pending=root_id)
                child["pendingId"] = f"PENDING-CHAR-00000000000000{suffix}"
                child["candidate"] = name
                child["firstRequiredOrder"] = order
                child["draftAsset"].update({
                    "assetName": name,
                    "scriptSetting": fact,
                    "aliases": [alias],
                    "faction": faction,
                    "firstRequiredOrder": order,
                })
                children.append(child)
            ordered_children = list(reversed(children)) if reverse_children else children

            values, _ = MODULE.apply_staged_decisions(
                cache, assets, [*ordered_children, root], {8, 30}, [8, 30]
            )

            characters = values[cache / "累计记录" / MODULE.CATEGORY_FILES["characters"]]
            merged = next(record for record in characters if record["assetName"] == "韩烈")
            snapshots.append(merged)
            self.assertEqual({"A 事实", "B 事实", "C 事实"}, set(merged["scriptSetting"].split("；")))
            self.assertTrue({"旅人", "疤脸男人", "疤脸旅人", "网吧玩家", "韩先生"}.issubset(merged["aliases"]))
            self.assertEqual((30, 1), (merged["firstRequiredEpisode"], merged["firstRequiredOrder"]))
            for value in ("求生玩家", "冻土区", "现代都市", "旅人", "幸存者", "网吧顾客"):
                self.assertIn(value, merged["faction"])
        self.assertEqual(snapshots[0], snapshots[1])

    def test_pending_merge_target_record_is_owned_by_the_root(self):
        temporary, cache, assets = self.make_cache()
        self.addCleanup(temporary.cleanup)
        root_id = "PENDING-CHAR-0000000000000031"
        final = without_id(asset("韩烈", 30, 1, "TEMP", []))
        root = self.pending("independent", dict(final))
        root["pendingId"] = root_id
        child = self.pending("merge", dict(final), target_pending=root_id)
        child["pendingId"] = "PENDING-CHAR-0000000000000032"

        with self.assertRaisesRegex(MODULE.UserError, "不得覆盖目标最终记录"):
            MODULE.apply_staged_decisions(
                cache, assets, [root, child], {8, 30}, [8, 30]
            )

    def test_pending_target_new_form_inherits_entity_only(self):
        temporary, cache, assets = self.make_cache()
        self.addCleanup(temporary.cleanup)
        root_id = "PENDING-CHAR-0000000000000011"
        root = self.pending(
            "independent", without_id(asset("韩烈", 30, 1, "TEMP", [])),
        )
        root["pendingId"] = root_id
        child = self.pending(
            "new_form",
            without_id(asset("韩烈（负伤形态）", 30, 3, "TEMP", ["韩烈"])),
            target_pending=root_id,
        )
        child["pendingId"] = "PENDING-CHAR-0000000000000012"

        values, _ = MODULE.apply_staged_decisions(
            cache, assets, [child, root], {8, 30}, [8, 30]
        )

        characters = values[cache / "累计记录" / MODULE.CATEGORY_FILES["characters"]]
        forms = [record for record in characters if record["assetName"].startswith("韩烈")]
        self.assertEqual(2, len(forms))
        self.assertEqual(1, len({record["entityId"] for record in forms}))
        self.assertEqual(2, len({record["assetId"] for record in forms}))
        self.assertEqual(root["entityId"], child["entityId"])
        self.assertNotEqual(root["assetIds"], child["assetIds"])

    def test_new_form_can_use_a_different_subject_production_route(self):
        temporary, cache, assets = self.make_cache()
        self.addCleanup(temporary.cleanup)
        final = without_id(
            asset("赵媛（兽化形态）", 30, 1, "TEMP", ["赵媛"])
        )
        pending_item = self.pending("new_form", final, "CHAR-001-EP8")
        pending_item["proposedCategory"] = "creatures"

        values, _ = MODULE.apply_staged_decisions(
            cache, assets, [pending_item], {8, 30}, [8, 30]
        )

        characters = values[cache / "累计记录" / MODULE.CATEGORY_FILES["characters"]]
        creatures = values[cache / "累计记录" / MODULE.CATEGORY_FILES["creatures"]]
        original = next(record for record in characters if record["assetName"] == "赵媛")
        transformed = next(record for record in creatures if record["assetName"] == "赵媛（兽化形态）")
        self.assertEqual(original["entityId"], transformed["entityId"])
        self.assertTrue(transformed["assetId"].startswith("CREATURE-"))

    def test_pending_target_graph_rejects_unknown_self_cycle_and_incompatible_category(self):
        final = without_id(asset("韩烈", 30, 1, "TEMP", []))

        temporary, cache, assets = self.make_cache()
        self.addCleanup(temporary.cleanup)
        unknown = self.pending("merge", dict(final), target_pending="PENDING-CHAR-MISSING")
        with self.assertRaisesRegex(MODULE.UserError, "无法命中"):
            MODULE.apply_staged_decisions(cache, assets, [unknown], {8, 30}, [8, 30])

        temporary, cache, assets = self.make_cache()
        self.addCleanup(temporary.cleanup)
        self_target = self.pending("merge", dict(final))
        self_target["targetPendingId"] = self_target["pendingId"]
        with self.assertRaisesRegex(MODULE.UserError, "不得指向自身"):
            MODULE.apply_staged_decisions(cache, assets, [self_target], {8, 30}, [8, 30])

        temporary, cache, assets = self.make_cache()
        self.addCleanup(temporary.cleanup)
        left = self.pending("merge", dict(final), target_pending="PENDING-CHAR-CYCLE-B")
        left["pendingId"] = "PENDING-CHAR-CYCLE-A"
        right = self.pending("new_form", dict(final), target_pending=left["pendingId"])
        right["pendingId"] = "PENDING-CHAR-CYCLE-B"
        with self.assertRaisesRegex(MODULE.UserError, "形成环"):
            MODULE.apply_staged_decisions(cache, assets, [left, right], {8, 30}, [8, 30])

        temporary, cache, assets = self.make_cache()
        self.addCleanup(temporary.cleanup)
        root = self.pending("independent", dict(final))
        root["pendingId"] = "PENDING-CHAR-CATEGORY-ROOT"
        prop_final = without_id(asset("身份牌", 30, 3, "TEMP", []))
        prop_final.pop("faction")
        child = self.pending("new_form", prop_final, target_pending=root["pendingId"])
        child["pendingId"] = "PENDING-PROP-CATEGORY-CHILD"
        child["proposedCategory"] = "props"
        child["draftAsset"].pop("faction", None)
        with self.assertRaisesRegex(MODULE.UserError, "类别不兼容"):
            MODULE.apply_staged_decisions(cache, assets, [child, root], {8, 30}, [8, 30])

    def test_final_asset_cannot_supply_script_owned_ids(self):
        temporary, cache, assets = self.make_cache()
        self.addCleanup(temporary.cleanup)
        forged = without_id(asset("韩烈", 30, 1, "TEMP", []))
        forged["entityId"] = "ENTITY-999999"
        pending = [self.pending("independent", forged)]

        with self.assertRaisesRegex(MODULE.UserError, "entityId"):
            MODULE.apply_staged_decisions(cache, assets, pending, {8, 30}, [8, 30])

    def test_independent_decision_accepts_a_human_corrected_anchor(self):
        temporary, cache, assets = self.make_cache()
        self.addCleanup(temporary.cleanup)
        final = without_id(asset("赵总替身", 8, 2, "CHAR-999-EP8"))
        pending = [self.pending("independent", final)]

        values, _ = MODULE.apply_staged_decisions(
            cache, assets, pending, {8, 30}, [8, 30]
        )

        characters = values[cache / "累计记录" / MODULE.CATEGORY_FILES["characters"]]
        self.assertEqual(
            ["CHAR-001-EP8", "CHAR-002-EP8", "CHAR-003-EP30"],
            [record["assetId"] for record in characters],
        )
        self.assertEqual(["CHAR-002-EP8"], pending[0]["assetIds"])
        for episode in (8, 30):
            analysis = values[cache / "单集分析" / f"第{episode:03d}集.json"]
            self.assertIn(
                "CHAR-002-EP8",
                [record["assetId"] for record in analysis["assets"]["characters"]],
            )

    def test_merge_anchor_edit_renumbers_and_refreshes_every_episode_reference(self):
        temporary, cache, assets = self.make_cache()
        self.addCleanup(temporary.cleanup)
        target = without_id(
            asset("赵媛", 30, 1, "CHAR-001-EP30", ["赵总"], "核对剧本后的完整事实")
        )
        pending = [self.pending("merge", target, "CHAR-001-EP8")]

        values, _ = MODULE.apply_staged_decisions(
            cache, assets, pending, {8, 30}, [8, 30]
        )

        characters = values[cache / "累计记录" / MODULE.CATEGORY_FILES["characters"]]
        self.assertEqual(
            ["CHAR-001-EP30", "CHAR-002-EP30"],
            [record["assetId"] for record in characters],
        )
        for episode in (8, 30):
            analysis = values[cache / "单集分析" / f"第{episode:03d}集.json"]
            merged = next(
                record
                for record in analysis["assets"]["characters"]
                if record["assetId"] == "CHAR-001-EP30"
            )
            self.assertEqual(30, merged["firstRequiredEpisode"])
            self.assertEqual(1, merged["firstRequiredOrder"])
            self.assertEqual("核对剧本后的完整事实", merged["scriptSetting"])

    def test_three_pending_items_cannot_merge_into_the_same_target(self):
        temporary, cache, assets = self.make_cache()
        self.addCleanup(temporary.cleanup)
        final = without_id(
            asset("赵媛", 8, 1, "CHAR-001-EP8", ["赵总"], "人工核定后的统一事实")
        )
        pending = []
        for index in range(3):
            item = self.pending("merge", dict(final), "CHAR-001-EP8")
            item["pendingId"] = f"PENDING-CHAR-{index:016x}"
            item["candidate"] = f"冲突候选 {index + 1}"
            pending.append(item)

        with self.assertRaisesRegex(MODULE.UserError, "多个待确认项同时合并"):
            MODULE.apply_staged_decisions(
                cache, assets, pending, {8, 30}, [8, 30]
            )

    def test_saved_decision_can_be_revised_then_undone_without_formal_side_effects(self):
        item = self.unresolved()
        temporary, root, cache, manifest, overview_fingerprint = self.make_decision_root([item])
        self.addCleanup(temporary.cleanup)
        pending_path = cache / "待确认记录.json"
        initial_revision = pending_revision([item])

        saved = DECISION_MODULE.submit_decision(
            root,
            self.operation_payload(
                "save", manifest, overview_fingerprint, initial_revision,
                pendingId=item["pendingId"], decision="exclude", resolution="第一次人工排除",
            ),
            manifest,
        )
        self.assertFalse(saved["finalized"])
        first_saved = json.loads(pending_path.read_text(encoding="utf-8"))
        self.assertEqual("exclude", first_saved[0]["decision"])

        revised_record = without_id(asset("赵总（独立）", 30, 1, "TEMP"))
        revised = DECISION_MODULE.submit_decision(
            root,
            self.operation_payload(
                "save", manifest, overview_fingerprint, saved["decisionRevision"],
                pendingId=item["pendingId"], decision="independent",
                resolution="复核后改为独立建档", finalAsset=revised_record,
            ),
            manifest,
        )
        revised_pending = json.loads(pending_path.read_text(encoding="utf-8"))
        self.assertEqual("independent", revised_pending[0]["decision"])
        self.assertEqual("赵总（独立）", revised_pending[0]["finalAsset"]["assetName"])

        undone = DECISION_MODULE.submit_decision(
            root,
            self.operation_payload(
                "undo", manifest, overview_fingerprint, revised["decisionRevision"],
                pendingId=item["pendingId"],
            ),
            manifest,
        )
        restored = json.loads(pending_path.read_text(encoding="utf-8"))
        self.assertEqual("pending", restored[0]["status"])
        for field in (
            "decision", "resolution", "resolvedAt", "targetAssetId", "targetPendingId", "finalAsset",
        ):
            self.assertNotIn(field, restored[0])
        self.assertEqual(pending_revision(restored), undone["decisionRevision"])
        self.assertFalse((cache / "资产编号沿革.json").exists())

    def test_finalize_atomically_applies_the_complete_saved_decision_set(self):
        item = self.unresolved()
        temporary, root, cache, manifest, overview_fingerprint = self.make_decision_root([item])
        self.addCleanup(temporary.cleanup)
        final_record = without_id(asset("赵总（独立）", 30, 1, "TEMP"))
        saved = DECISION_MODULE.submit_decision(
            root,
            self.operation_payload(
                "save", manifest, overview_fingerprint, pending_revision([item]),
                pendingId=item["pendingId"], decision="independent",
                resolution="人工核定为独立资产", finalAsset=final_record,
            ),
            manifest,
        )

        finalized = DECISION_MODULE.submit_decision(
            root,
            self.operation_payload(
                "finalize", manifest, overview_fingerprint, saved["decisionRevision"],
            ),
            manifest,
        )

        self.assertTrue(finalized["finalized"])
        self.assertEqual(1, finalized["appliedCount"])
        committed_pending = json.loads((cache / "待确认记录.json").read_text(encoding="utf-8"))
        self.assertTrue(committed_pending[0]["appliedAt"])
        committed_assets = json.loads(
            (cache / "累计记录" / MODULE.CATEGORY_FILES["characters"]).read_text(encoding="utf-8")
        )
        self.assertIn("赵总（独立）", [record["assetName"] for record in committed_assets])
        committed_source = json.loads(
            (cache / "角色出场统计来源.json").read_text(encoding="utf-8")
        )
        committed_statistics = json.loads(
            (cache / "角色出场统计.json").read_text(encoding="utf-8")
        )
        self.assertIsNone(committed_source["contributions"][0]["pendingId"])
        self.assertEqual(1, max(
            record["episodeCount"] for record in committed_statistics["records"]
        ))
        self.assertEqual(pending_revision(committed_pending), finalized["decisionRevision"])

    def test_saved_pending_target_decisions_finalize_in_dependency_order(self):
        root_item = self.unresolved("PENDING-CHAR-00000000000000aa")
        child_item = self.unresolved("PENDING-CHAR-00000000000000bb")
        root_item["candidate"] = "韩烈"
        root_item["draftAsset"].update({"assetName": "韩烈", "aliases": []})
        child_item["candidate"] = "疤脸男人"
        child_item["draftAsset"].update({"assetName": "疤脸男人", "aliases": []})
        temporary, root, cache, manifest, overview_fingerprint = self.make_decision_root(
            [root_item, child_item]
        )
        self.addCleanup(temporary.cleanup)
        final_record = without_id(asset("韩烈", 30, 1, "TEMP", []))

        root_saved = DECISION_MODULE.submit_decision(
            root,
            self.operation_payload(
                "save", manifest, overview_fingerprint,
                pending_revision([root_item, child_item]),
                pendingId=root_item["pendingId"], decision="independent",
                resolution="作为身份根建档", finalAsset=final_record,
            ),
            manifest,
        )
        child_saved = DECISION_MODULE.submit_decision(
            root,
            self.operation_payload(
                "save", manifest, overview_fingerprint, root_saved["decisionRevision"],
                pendingId=child_item["pendingId"], decision="merge",
                resolution="复用身份根视觉形态", targetPendingId=root_item["pendingId"],
            ),
            manifest,
        )

        finalized = DECISION_MODULE.submit_decision(
            root,
            self.operation_payload(
                "finalize", manifest, overview_fingerprint, child_saved["decisionRevision"],
            ),
            manifest,
        )

        committed = json.loads((cache / "待确认记录.json").read_text(encoding="utf-8"))
        self.assertEqual(2, finalized["appliedCount"])
        self.assertEqual(committed[0]["assetIds"], committed[1]["assetIds"])
        self.assertEqual(committed[0]["entityId"], committed[1]["entityId"])

    def test_stale_decision_revision_is_rejected_before_revising_a_draft(self):
        item = self.unresolved()
        temporary, root, _cache, manifest, overview_fingerprint = self.make_decision_root([item])
        self.addCleanup(temporary.cleanup)
        initial_revision = pending_revision([item])
        DECISION_MODULE.submit_decision(
            root,
            self.operation_payload(
                "save", manifest, overview_fingerprint, initial_revision,
                pendingId=item["pendingId"], decision="exclude", resolution="人工排除",
            ),
            manifest,
        )
        with self.assertRaisesRegex(MODULE.UserError, "已经被其他操作修订"):
            DECISION_MODULE.submit_decision(
                root,
                self.operation_payload(
                    "undo", manifest, overview_fingerprint, initial_revision,
                    pendingId=item["pendingId"],
                ),
                manifest,
            )

    def test_stale_source_and_world_snapshots_are_rejected(self):
        item = self.unresolved()
        temporary, root, _cache, manifest, overview_fingerprint = self.make_decision_root([item])
        self.addCleanup(temporary.cleanup)
        revision = pending_revision([item])
        base = {
            "pendingId": item["pendingId"],
            "decision": "exclude",
            "resolution": "人工排除",
        }
        changed_manifest = [{**manifest[0], "sha256": "f" * 64}]
        with self.assertRaisesRegex(MODULE.UserError, "剧本来源已变化"):
            DECISION_MODULE.submit_decision(
                root,
                self.operation_payload(
                    "save", manifest, overview_fingerprint, revision, **base,
                ),
                changed_manifest,
            )
        with self.assertRaisesRegex(MODULE.UserError, "世界观总览已经过期"):
            DECISION_MODULE.submit_decision(
                root,
                self.operation_payload(
                    "save", manifest, "0" * 64, revision, **base,
                ),
                manifest,
            )

    def test_source_change_during_validation_is_rejected_before_commit(self):
        item = self.unresolved()
        temporary, root, cache, manifest, overview_fingerprint = self.make_decision_root([item])
        self.addCleanup(temporary.cleanup)
        revision = pending_revision([item])
        changed_manifest = [{**manifest[0], "sha256": "f" * 64}]
        with self.assertRaisesRegex(MODULE.UserError, "剧本来源已变化"):
            DECISION_MODULE.submit_decision(
                root,
                self.operation_payload(
                    "save", manifest, overview_fingerprint, revision,
                    pendingId=item["pendingId"], decision="exclude", resolution="人工排除",
                ),
                manifest,
                refresh_source_manifest=lambda: changed_manifest,
            )
        current = json.loads((cache / "待确认记录.json").read_text(encoding="utf-8"))
        self.assertEqual("pending", current[0]["status"])

    def test_multi_file_commit_rolls_every_target_back_after_injected_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "cache"
            cache.mkdir()
            first = cache / "first.json"
            second = cache / "second.json"
            first.write_text('{"value":"before-first"}\n', encoding="utf-8")
            second.write_text('{"value":"before-second"}\n', encoding="utf-8")
            original = pipeline_transaction_protocol._replace_bytes_atomic
            commit_count = 0

            def fail_second_commit(target, value, label):
                nonlocal commit_count
                if label == "commit":
                    commit_count += 1
                    if commit_count == 2:
                        raise OSError("injected commit failure")
                return original(target, value, label)

            with patch.object(
                pipeline_transaction_protocol,
                "_replace_bytes_atomic",
                fail_second_commit,
            ):
                with self.assertRaises(OSError):
                    pipeline_protocol.transactional_commit_json(
                        cache,
                        "fault_injection",
                        {first: {"value": "after-first"}, second: {"value": "after-second"}},
                    )

            self.assertEqual({"value": "before-first"}, json.loads(first.read_text(encoding="utf-8")))
            self.assertEqual({"value": "before-second"}, json.loads(second.read_text(encoding="utf-8")))
            self.assertFalse((cache / ".pipeline.transaction.json").exists())
            self.assertFalse((cache / ".pipeline-transactions").exists())


if __name__ == "__main__":
    unittest.main()
