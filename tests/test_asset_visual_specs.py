from __future__ import annotations

import hashlib
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock


REPO_ROOT = Path(__file__).resolve().parents[1]
SCRIPT = REPO_ROOT / "engine" / "scripts" / "pipeline" / "asset_visual_specs.py"
PAGE_WORLD_SCRIPT = REPO_ROOT / "engine" / "scripts" / "pipeline" / "page_world_records.py"
FINALIZE_WORLD_SCRIPT = REPO_ROOT / "engine" / "scripts" / "pipeline" / "finalize_world_overview.py"
VALIDATE_ASSETS_SCRIPT = REPO_ROOT / "engine" / "scripts" / "pipeline" / "validate_asset_records.py"
BUILD_WORKBOOK_SCRIPT = REPO_ROOT / "engine" / "scripts" / "pipeline" / "build_workbook.mjs"
WORKBOOK_TEMPLATE = REPO_ROOT / "engine" / "assets" / "Excel模板" / "剧本资产制表模板.xlsx"
LIB_DIR = REPO_ROOT / "engine" / "scripts" / "lib"
PIPELINE_DIR = SCRIPT.parent
for module_dir in (LIB_DIR, PIPELINE_DIR):
    if str(module_dir) not in sys.path:
        sys.path.insert(0, str(module_dir))

import asset_visual_spec_staging as staging_module  # noqa: E402
import asset_visual_specs as visual_module  # noqa: E402


def canonical_sha256(value: object) -> str:
    return hashlib.sha256(
        json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()


def write_json(path: Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


class AssetVisualSpecsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory(prefix="ka-visual-specs-")
        self.root = Path(self.temp.name)
        source = self.root / "剧本" / "测试剧本.txt"
        source.parent.mkdir(parents=True)
        source.write_text("测试剧本正文", encoding="utf-8")
        source_bytes = source.read_bytes()
        source_manifest = [{
            "name": source.name,
            "size": len(source_bytes),
            "sha256": hashlib.sha256(source_bytes).hexdigest(),
        }]
        write_json(self.root / "cache" / "阅读进度.json", {
            "status": "complete",
            "sourceManifest": source_manifest,
            "discoveredEpisodes": [1],
            "completedEpisodes": [1],
            "currentEpisode": None,
        })
        world = {"records": [{
            "item": "青云宗｜服饰材料",
            "content": "青云宗常年位于寒冷山地，成员服装以厚织物、皮革与金属扣件构成。",
        }]}
        facts_fingerprint = canonical_sha256(world)
        write_json(self.root / "cache" / "累计记录" / "世界观记录.json", world)
        pagination = {
            "factsFingerprint": facts_fingerprint,
            "totalRecords": 1,
            "pageSize": 40,
            "coveredOffsets": [0],
            "nextOffset": None,
            "complete": True,
        }
        write_json(self.root / "cache" / "世界观分页进度.json", pagination)
        write_json(self.root / "cache" / "世界观总览.json", {
            "version": 2,
            "content": "青云宗位于寒冷山地，物资与工艺体系以厚织物、皮革和耐用金属连接件为主。",
            "factsFingerprint": facts_fingerprint,
            "coverageFingerprint": canonical_sha256(pagination),
            "finalizedAt": "2026-08-06T00:00:00Z",
        })
        write_json(self.root / "cache" / "待确认记录.json", [])
        write_json(self.root / "cache" / "累计记录" / "角色记录.json", [{
            "assetId": "CHAR-008-EP1",
            "assetName": "李掌门",
            "productionNotes": None,
            "faction": "青云宗｜掌门（宗门领袖）",
            "scriptSetting": "李掌门是青云宗掌门，长期在寒冷山地活动。其余信息剧本未标明。",
            "inferenceBasis": None,
            "aliases": ["掌门"],
            "firstRequiredEpisode": 1,
            "firstRequiredOrder": 1,
        }])
        for filename in ("生物记录.json", "群演记录.json", "场景记录.json", "道具记录.json"):
            write_json(self.root / "cache" / "累计记录" / filename, [])
        write_json(self.root / "cache" / "视觉规格回填进度.json", {
            "version": 1,
            "status": "not_started",
            "overviewFingerprint": None,
            "assetFactsFingerprint": None,
            "total": 0,
            "completedAssetIds": [],
            "current": None,
            "startedAt": None,
            "updatedAt": None,
            "completedAt": None,
        })

    def tearDown(self) -> None:
        self.temp.cleanup()

    def run_script(self, command: str, payload: object | None = None) -> dict[str, object]:
        result = self.invoke_script(command, payload)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def invoke_script(self, command: str, payload: object | None = None) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(SCRIPT), str(self.root), command],
            input=None if payload is None else json.dumps(payload, ensure_ascii=False),
            text=True,
            capture_output=True,
            check=False,
        )

    def add_character(self, asset_id: str, order: int) -> None:
        path = self.root / "cache" / "累计记录" / "角色记录.json"
        records = json.loads(path.read_text(encoding="utf-8"))
        records.append({
            "assetId": asset_id,
            "assetName": f"角色{order}",
            "productionNotes": None,
            "faction": "青云宗｜弟子",
            "scriptSetting": f"角色{order}在寒冷山地活动。",
            "inferenceBasis": None,
            "aliases": [],
            "firstRequiredEpisode": 1,
            "firstRequiredOrder": order,
        })
        write_json(path, records)

    def commit_current(self, current: dict[str, object], suffix: str) -> dict[str, object]:
        return self.run_script("commit", {
            "requestToken": current["requestToken"],
            "assetId": current["asset"]["assetId"],
            "productionNotes": f"制作说明-{suffix}",
            "inferenceBasis": f"推断依据-{suffix}",
        })

    def test_one_asset_is_extracted_and_atomically_committed(self) -> None:
        started = self.run_script("start")
        self.assertEqual((started["completed"], started["total"], started["done"]), (0, 1, False))

        current = self.run_script("next")
        self.assertEqual(current["asset"]["assetId"], "CHAR-008-EP1")
        self.assertEqual(current["asset"]["category"], "characters")
        self.assertNotIn("productionNotes", current["asset"])
        self.assertNotIn("inferenceBasis", current["asset"])
        self.assertNotIn("assets", current)
        context = current["asset"]["worldContext"]
        self.assertEqual(context["assetId"], "CHAR-008-EP1")
        self.assertEqual(context["version"], 1)
        self.assertEqual(
            [fact["item"] for fact in context["relevantWorldFacts"]],
            ["青云宗｜服饰材料"],
        )
        self.assertTrue(any(
            reason.startswith("anchor_exact:青云宗")
            for reason in context["relevantWorldFacts"][0]["matchedBy"]
        ))

        committed = self.run_script("commit", {
            "requestToken": current["requestToken"],
            "assetId": "CHAR-008-EP1",
            "productionNotes": "高挑稳重的人形长者，深色束发，穿厚织物内袍、暗青长外袍与皮革耐寒靴。",
            "inferenceBasis": "寒冷山地环境与宗门既定材料体系约束了服装层次、面料和连接结构。",
        })
        self.assertTrue(committed["done"])
        record = json.loads((self.root / "cache" / "累计记录" / "角色记录.json").read_text(encoding="utf-8"))[0]
        self.assertTrue(record["productionNotes"])
        self.assertTrue(record["inferenceBasis"])
        self.assertNotIn("worldContext", record)
        progress = json.loads((self.root / "cache" / "视觉规格回填进度.json").read_text(encoding="utf-8"))
        self.assertEqual(progress["status"], "complete")
        self.assertEqual(progress["completedAssetIds"], ["CHAR-008-EP1"])
        self.assertIsNone(progress["current"])
        self.assertTrue(self.run_script("next")["done"])

    def test_entity_id_is_carried_in_visual_fact_and_preserved_on_commit(self) -> None:
        path = self.root / "cache" / "累计记录" / "角色记录.json"
        records = json.loads(path.read_text(encoding="utf-8"))
        records[0]["entityId"] = "ENTITY-000001"
        write_json(path, records)

        self.run_script("start")
        current = self.run_script("next")
        self.assertEqual(current["asset"]["entityId"], "ENTITY-000001")
        self.assertEqual(current["asset"]["worldContext"]["assetId"], "CHAR-008-EP1")
        self.assertNotIn("entityId", current["asset"]["worldContext"])

        self.assertTrue(self.commit_current(current, "实体字段保留")["done"])
        committed = json.loads(path.read_text(encoding="utf-8"))[0]
        self.assertEqual(committed["entityId"], "ENTITY-000001")
        self.assertNotIn("worldContext", committed)

    def test_visual_input_rejects_malformed_entity_id(self) -> None:
        path = self.root / "cache" / "累计记录" / "角色记录.json"
        records = json.loads(path.read_text(encoding="utf-8"))
        records[0]["entityId"] = "ENTITY-123"
        write_json(path, records)

        result = self.invoke_script("start")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("entityId", result.stderr)

    def test_empty_world_facts_finalize_and_keep_nonempty_assets_reachable(self) -> None:
        write_json(self.root / "cache" / "累计记录" / "世界观记录.json", {"records": []})
        page = subprocess.run(
            [sys.executable, str(PAGE_WORLD_SCRIPT), str(self.root), "0"],
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertEqual(page.returncode, 0, page.stderr)
        self.assertEqual(json.loads(page.stdout)["records"], [])
        pagination = json.loads(
            (self.root / "cache" / "世界观分页进度.json").read_text(encoding="utf-8")
        )
        self.assertEqual((pagination["totalRecords"], pagination["coveredOffsets"]), (0, []))

        empty_overview = "未识别到可跨场景持续成立的全局世界观约束。"
        finalized = subprocess.run(
            [sys.executable, str(FINALIZE_WORLD_SCRIPT), str(self.root)],
            input=json.dumps({"content": empty_overview}, ensure_ascii=False),
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertEqual(finalized.returncode, 0, finalized.stderr)
        overview = json.loads(
            (self.root / "cache" / "世界观总览.json").read_text(encoding="utf-8")
        )
        self.assertEqual(overview["version"], 3)
        self.assertEqual(overview["genre"], "未能仅据稳定剧本事实判定题材")
        self.assertEqual(overview["content"], empty_overview)

        started = self.run_script("start")
        self.assertEqual((started["completed"], started["total"], started["done"]), (0, 1, False))
        current = self.run_script("next")
        self.assertEqual(current["asset"]["assetId"], "CHAR-008-EP1")
        self.assertNotIn("worldOverview", current)
        self.assertEqual(current["asset"]["worldContext"]["globalFrame"], empty_overview)
        self.assertEqual(current["asset"]["worldContext"]["relevantWorldFacts"], [])
        self.assertTrue(self.commit_current(current, "空世界观")["done"])

        raw_episode = {
            "source": "测试剧本.txt",
            "episode": 1,
            "paragraphs": ["测试剧本正文"],
            "effectiveParagraphs": 1,
        }
        write_json(self.root / "cache" / "单集原文" / "第001集.json", raw_episode)
        asset = json.loads(
            (self.root / "cache" / "累计记录" / "角色记录.json").read_text(encoding="utf-8")
        )[0]
        write_json(self.root / "cache" / "单集分析" / "第001集.json", {
            "source": "测试剧本.txt",
            "episode": 1,
            "scriptAnalysis": [],
            "assets": {
                "characters": [{**asset, "productionNotes": None, "inferenceBasis": None}],
                "creatures": [], "extras": [], "scenes": [], "props": [],
            },
            "exclusions": [],
        })
        source_manifest = json.loads(
            (self.root / "cache" / "阅读进度.json").read_text(encoding="utf-8")
        )["sourceManifest"]
        write_json(self.root / "cache" / "阅读进度.json", {
            "sources": ["测试剧本.txt"],
            "sourceManifest": source_manifest,
            "episodeManifest": [{"episode": 1, "sha256": canonical_sha256(raw_episode)}],
            "discoveredEpisodes": [1],
            "completedEpisodes": [1],
            "lastCompletedEpisode": 1,
            "currentEpisode": None,
            "currentStartedAt": None,
            "currentSessionToken": None,
            "currentResumedAt": None,
            "pipelineStartedAt": "2026-08-11T00:00:00Z",
            "status": "complete",
            "updatedAt": "2026-08-11T00:01:00Z",
        })
        validation = subprocess.run(
            [sys.executable, str(VALIDATE_ASSETS_SCRIPT), str(self.root)],
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertEqual(validation.returncode, 0, validation.stdout + validation.stderr)
        self.assertTrue(json.loads(validation.stdout)["ok"])

        template = self.root / "assets" / "Excel模板" / "剧本资产制表模板.xlsx"
        template.parent.mkdir(parents=True)
        shutil.copy2(WORKBOOK_TEMPLATE, template)
        workbook = subprocess.run(
            ["node", str(BUILD_WORKBOOK_SCRIPT), str(self.root)],
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertEqual(workbook.returncode, 0, workbook.stdout + workbook.stderr)
        self.assertTrue((self.root / "输出" / "剧本资产制表.xlsx").is_file())

    def test_finalizer_rejects_a_genre_written_as_plot_summary(self) -> None:
        result = subprocess.run(
            [sys.executable, str(FINALIZE_WORLD_SCRIPT), str(self.root)],
            input=json.dumps({
                "genre": "这是一个掌门在寒冷山地求生的故事",
                "content": "青云宗位于寒冷山地，物资与工艺体系以厚织物、皮革和耐用金属连接件为主。",
            }, ensure_ascii=False),
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertEqual(result.returncode, 1)
        self.assertIn("genre 质量不合格", result.stderr)

    def test_empty_world_facts_reject_a_fake_covered_page(self) -> None:
        world = {"records": []}
        pagination = {
            "factsFingerprint": canonical_sha256(world),
            "totalRecords": 0,
            "pageSize": 40,
            "coveredOffsets": [0],
            "nextOffset": None,
            "complete": True,
        }
        write_json(self.root / "cache" / "累计记录" / "世界观记录.json", world)
        write_json(self.root / "cache" / "世界观分页进度.json", pagination)
        write_json(self.root / "cache" / "世界观总览.json", {
            "version": 2,
            "content": "未识别到稳定的全局世界观约束。",
            "factsFingerprint": pagination["factsFingerprint"],
            "coverageFingerprint": canonical_sha256(pagination),
            "finalizedAt": "2026-08-11T00:00:00Z",
        })
        result = self.invoke_script("start")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("世界观分页尚未完整完成或已经失效", result.stderr)

    def test_unresolved_pending_asset_blocks_visual_spec_start(self) -> None:
        write_json(self.root / "cache" / "待确认记录.json", [{
            "pendingId": "PENDING-CHAR-0123456789abcdef",
            "status": "pending",
            "draftAsset": {"assetName": "赵总"},
        }])
        result = subprocess.run(
            [sys.executable, str(SCRIPT), str(self.root), "start"],
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertEqual(result.returncode, 1)
        self.assertIn("尚未完成人工确认与正式纳入", result.stderr)

    def test_multiple_assets_stage_individually_and_consolidate_once(self) -> None:
        self.add_character("CHAR-009-EP1", 2)
        self.add_character("CHAR-010-EP1", 3)
        registry = self.root / "cache" / "累计记录" / "角色记录.json"
        before = registry.read_bytes()

        self.assertEqual(self.run_script("start")["total"], 3)
        first = self.run_script("next")
        self.assertFalse(self.commit_current(first, "一")["done"])
        self.assertEqual(registry.read_bytes(), before, "intermediate commits must not rewrite registries")
        second = self.run_script("next")
        self.assertFalse(self.commit_current(second, "二")["done"])
        self.assertEqual(registry.read_bytes(), before)
        third = self.run_script("next")
        self.assertTrue(self.commit_current(third, "三")["done"])

        records = json.loads(registry.read_text(encoding="utf-8"))
        self.assertEqual(
            [item["productionNotes"] for item in records],
            ["制作说明-一", "制作说明-二", "制作说明-三"],
        )
        progress = json.loads(
            (self.root / "cache" / "视觉规格回填进度.json").read_text(encoding="utf-8")
        )
        self.assertEqual(progress["status"], "complete")

    def test_staged_result_survives_restart_and_resumes(self) -> None:
        self.add_character("CHAR-009-EP1", 2)
        self.run_script("start")
        first = self.run_script("next")
        self.commit_current(first, "恢复前")

        resumed = self.run_script("start")
        self.assertEqual((resumed["completed"], resumed["total"]), (1, 2))
        second = self.run_script("next")
        self.assertEqual(second["asset"]["assetId"], "CHAR-009-EP1")
        self.assertTrue(self.commit_current(second, "恢复后")["done"])
        records = json.loads(
            (self.root / "cache" / "累计记录" / "角色记录.json").read_text(encoding="utf-8")
        )
        self.assertEqual(records[0]["productionNotes"], "制作说明-恢复前")

    def test_legacy_partial_progress_is_migrated_to_sidecars(self) -> None:
        self.add_character("CHAR-009-EP1", 2)
        self.run_script("start")
        progress_path = self.root / "cache" / "视觉规格回填进度.json"
        progress = json.loads(progress_path.read_text(encoding="utf-8"))
        shutil.rmtree(self.root / "cache" / ".asset-visual-spec-staging")
        registry = self.root / "cache" / "累计记录" / "角色记录.json"
        records = json.loads(registry.read_text(encoding="utf-8"))
        records[0]["productionNotes"] = "旧版制作说明"
        records[0]["inferenceBasis"] = "旧版推断依据"
        write_json(registry, records)
        progress.update({
            "completedAssetIds": ["CHAR-008-EP1"],
            "current": None,
            "updatedAt": "2026-08-06T01:00:00Z",
        })
        write_json(progress_path, progress)

        self.assertEqual(self.run_script("start")["completed"], 1)
        second = self.run_script("next")
        self.assertTrue(self.commit_current(second, "新版")["done"])
        records = json.loads(registry.read_text(encoding="utf-8"))
        self.assertEqual(records[0]["productionNotes"], "旧版制作说明")

    def test_same_size_source_change_is_caught_by_final_full_fingerprint(self) -> None:
        self.run_script("start")
        current = self.run_script("next")
        source = self.root / "剧本" / "测试剧本.txt"
        source.write_text("篡改剧本正文", encoding="utf-8")
        session_path = self.root / "cache" / ".asset-visual-spec-staging" / "session.json"
        session = json.loads(session_path.read_text(encoding="utf-8"))
        source_stat = source.stat()
        source_relative = source.relative_to(self.root).as_posix()
        snapshot = next(item for item in session["inputSnapshots"] if item["path"] == source_relative)
        snapshot.update({
            "size": source_stat.st_size,
            "mtimeNs": source_stat.st_mtime_ns,
            "ctimeNs": source_stat.st_ctime_ns,
            "device": source_stat.st_dev,
            "inode": source_stat.st_ino,
        })
        write_json(session_path, session)

        result = self.invoke_script("commit", {
            "requestToken": current["requestToken"],
            "assetId": current["asset"]["assetId"],
            "productionNotes": "不会提交",
            "inferenceBasis": "不会提交",
        })
        self.assertEqual(result.returncode, 1)
        self.assertIn("发生变化", result.stderr)

    def test_session_creation_rejects_input_changed_between_snapshots(self) -> None:
        original_capture = staging_module.capture_input_snapshots
        calls = 0

        def capture_then_mutate(root: Path, paths: list[Path]) -> list[dict[str, object]]:
            nonlocal calls
            calls += 1
            snapshots = original_capture(root, paths)
            if calls == 1:
                source = self.root / "剧本" / "测试剧本.txt"
                source.write_text("篡改剧本正文", encoding="utf-8")
            return snapshots

        with mock.patch.object(staging_module, "capture_input_snapshots", side_effect=capture_then_mutate):
            with self.assertRaisesRegex(Exception, "建立暂存会话期间发生变化"):
                visual_module.run_start(self.root)
        self.assertEqual(calls, 2)
        staging_root = self.root / "cache" / ".asset-visual-spec-staging"
        self.assertEqual(
            [path.name for path in staging_root.iterdir() if path.is_dir()],
            [],
        )

    def test_tampered_world_context_is_rejected_before_commit(self) -> None:
        self.run_script("start")
        current = self.run_script("next")
        staging_root = self.root / "cache" / ".asset-visual-spec-staging"
        session = json.loads((staging_root / "session.json").read_text(encoding="utf-8"))
        work_path = staging_root / session["generation"] / "work" / "00000000.json"
        work = json.loads(work_path.read_text(encoding="utf-8"))
        work["asset"]["worldContext"]["globalFrame"] = "伪造的世界规则"
        write_json(work_path, work)

        result = self.invoke_script("commit", {
            "requestToken": current["requestToken"],
            "assetId": current["asset"]["assetId"],
            "productionNotes": "不会提交",
            "inferenceBasis": "不会提交",
        })
        self.assertEqual(result.returncode, 1)
        self.assertIn("视觉规格暂存工作项无效", result.stderr)

    def test_restart_removes_orphan_and_superseded_staging_generations(self) -> None:
        self.run_script("start")
        staging_root = self.root / "cache" / ".asset-visual-spec-staging"
        session = json.loads((staging_root / "session.json").read_text(encoding="utf-8"))
        orphan = staging_root / ("f" * 32)
        orphan.mkdir()
        (orphan / "partial.json").write_text("{}\n", encoding="utf-8")

        self.run_script("start")

        generations = sorted(path.name for path in staging_root.iterdir() if path.is_dir())
        self.assertEqual(generations, [session["generation"]])

    def test_next_and_intermediate_commit_do_not_reload_full_registries(self) -> None:
        self.add_character("CHAR-009-EP1", 2)
        self.run_script("start")
        with mock.patch.object(
            visual_module,
            "load_state",
            side_effect=AssertionError("incremental turn reloaded full inputs"),
        ) as full_load:
            current = visual_module.run_next(self.root)
            committed = visual_module.run_commit(self.root, {
                "requestToken": current["requestToken"],
                "assetId": current["asset"]["assetId"],
                "productionNotes": "增量制作说明",
                "inferenceBasis": "增量推断依据",
            })
        self.assertFalse(committed["done"])
        full_load.assert_not_called()


if __name__ == "__main__":
    unittest.main()
