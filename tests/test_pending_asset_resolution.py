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

    def pending(self, decision, final_asset=None, target=None):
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
        return value

    def make_decision_root(self, pending_items):
        temporary, cache, assets = self.make_cache()
        root = cache.parent
        registry = cache / "累计记录"
        for category, filename in MODULE.CATEGORY_FILES.items():
            write_json(registry / filename, assets[category])
        write_json(cache / "待确认记录.json", pending_items)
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

    def test_independent_decision_updates_its_existing_draft_anchor(self):
        temporary, cache, assets = self.make_cache()
        self.addCleanup(temporary.cleanup)
        final = without_id(
            asset("赵媛", 8, 1, "CHAR-001-EP8", [], "人工核定后的完整事实")
        )
        pending_item = self.pending("independent", final)
        pending_item["candidate"] = "赵媛"
        pending_item["firstRequiredEpisode"] = 8
        pending_item["firstRequiredOrder"] = 1
        pending_item["observedEpisodes"] = [30]
        pending_item["draftAsset"] = asset(
            "赵媛", 8, 1, "CHAR-001-EP8", ["赵总"], "后续集补充事实"
        )
        pending = [pending_item]

        values, result = MODULE.apply_staged_decisions(
            cache, assets, pending, {8, 30}, [8, 30]
        )

        characters = values[cache / "累计记录" / MODULE.CATEGORY_FILES["characters"]]
        self.assertEqual(2, len(characters))
        self.assertEqual(
            ["CHAR-001-EP8", "CHAR-002-EP30"],
            [record["assetId"] for record in characters],
        )
        self.assertEqual("人工核定后的完整事实", characters[0]["scriptSetting"])
        self.assertEqual(["CHAR-001-EP8"], pending_item["assetIds"])
        self.assertEqual(0, result["renumberedCount"])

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
        for field in ("decision", "resolution", "resolvedAt", "targetAssetId", "finalAsset"):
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
        self.assertEqual(pending_revision(committed_pending), finalized["decisionRevision"])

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
