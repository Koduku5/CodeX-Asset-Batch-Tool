from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

from engine.asset_evidence_compiler.cache_layout import asset_engine_paths
from engine.asset_evidence_compiler.project_pipeline import (
    advance_stage,
    commit_stage_item,
    engine_status,
    list_stage_items,
    materialize_stage,
    prepare_project,
    publish_project,
    read_stage_inputs,
)
from engine.asset_evidence_compiler.observation_input import build_deterministic_seeds
from engine.asset_evidence_compiler.store import EvidenceStore

LIB_DIRECTORY = Path(__file__).resolve().parents[2] / "scripts" / "lib"
if str(LIB_DIRECTORY) not in sys.path:
    sys.path.insert(0, str(LIB_DIRECTORY))
from asset_delivery_analysis import validate_analysis_delivery  # noqa: E402


class ProjectPipelineTest(unittest.TestCase):
    def _project(self, root: Path) -> Path:
        project = root / "project"
        screenplay = project / "剧本"
        screenplay.mkdir(parents=True)
        (screenplay / "demo.md").write_text(
            "# 雾港\n第1集\n1-1 夜/外 旧码头\n△沈砚站在门口。\n",
            encoding="utf-8",
        )
        return project

    def _stage_business_payload(self, project: Path, stage: str, item_id: str) -> dict:
        paths = asset_engine_paths(project)
        store = EvidenceStore(paths.run.parent)
        try:
            row = store.connection.execute(
                "SELECT payload FROM stage_items WHERE stage = ? AND item_id = ?",
                [stage, item_id],
            ).fetchone()
            payload = json.loads(row[0]) if isinstance(row[0], str) else row[0]
            return payload["businessPayload"]
        finally:
            store.close()

    def test_prepare_writes_only_engine_state_and_compatibility_metadata(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            project = self._project(Path(temporary))
            result = prepare_project(project)
            self.assertEqual(result["packets"], 1)
            paths = asset_engine_paths(project)
            self.assertTrue(paths.run.is_file())
            self.assertTrue(paths.database.is_file())
            self.assertFalse((paths.root / "published").exists())
            screenplay = project / "cache" / "screenplay"
            self.assertTrue((screenplay / "元数据" / "阅读进度.json").is_file())
            self.assertFalse((screenplay / "单集原文").exists())
            self.assertFalse((screenplay / "身份消解" / "候选").exists())
            inputs = read_stage_inputs(project, "observation")
            self.assertEqual(len(inputs["items"]), 1)
            self.assertTrue(inputs["items"][0]["prompt"])
            self.assertEqual(inputs["items"][0]["outputSchema"]["type"], "object")

    def test_prepare_rejects_a_new_run_when_workbook_exists(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            project = self._project(Path(temporary))
            prepared = prepare_project(project)
            workbook = project / "输出" / "剧本资产制表.xlsx"
            workbook.parent.mkdir(parents=True)
            workbook.write_bytes(b"existing-workbook")
            source = project / "剧本" / "demo.md"
            source.write_text(source.read_text(encoding="utf-8") + "△新增镜头。\n", encoding="utf-8")

            with self.assertRaisesRegex(ValueError, "blocks preparation"):
                prepare_project(project)

            paths = asset_engine_paths(project)
            run = json.loads(paths.run.read_text(encoding="utf-8"))
            self.assertEqual(run["runId"], prepared["runId"])

    def test_new_source_creates_an_isolated_run_without_deleting_the_previous_run(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            project = self._project(Path(temporary))
            first = prepare_project(project)
            first_paths = asset_engine_paths(project)
            first_database = first_paths.database
            self.assertIn(first["runId"], first_paths.run.parts)

            source = project / "剧本" / "demo.md"
            source.write_text(
                source.read_text(encoding="utf-8") + "△远处灯光熄灭。\n",
                encoding="utf-8",
            )
            second = prepare_project(project)
            second_paths = asset_engine_paths(project)

            self.assertNotEqual(first["runId"], second["runId"])
            self.assertTrue(first_database.is_file())
            self.assertTrue(second_paths.database.is_file())
            self.assertIn(second["runId"], second_paths.run.parts)
            current = json.loads(second_paths.current_run.read_text(encoding="utf-8"))
            self.assertEqual(current["runId"], second["runId"])
            self.assertFalse(second_paths.active_run.exists())

    def test_pending_item_exposes_one_exact_durable_receipt_for_local_replay(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            project = self._project(Path(temporary))
            prepare_project(project)
            observation = list_stage_items(project, "observation")["items"][0]
            envelope = {
                "inputSha256": observation["inputSha256"],
                "receipt": {},
                "timing": {"agentSeconds": 12.5, "retryCount": 0},
            }
            with self.assertRaises(Exception):
                commit_stage_item(
                    project, "observation", observation["itemId"], envelope,
                )

            replay = read_stage_inputs(project, "observation")["items"][0]
            self.assertEqual(replay["status"], "PENDING")
            self.assertEqual(replay["cachedReceipt"], envelope)

    def test_one_packet_runs_through_formal_publication(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            project = self._project(Path(temporary))
            prepared = prepare_project(project)
            observation = list_stage_items(project, "observation")["items"][0]
            packet = self._stage_business_payload(project, "observation", observation["itemId"])
            action_ordinal = next(
                index for index, block in enumerate(packet["block_metadata"], 1)
                if block["block_type"] == "stage_direction"
            )
            shen_yan = next(
                row for row in build_deterministic_seeds(packet)
                if row["name"] == "沈砚"
            )
            wire = {
                "v": 2, "k": "observation_delta_v2", "p": observation["itemId"],
                "h": [{
                    "k": shen_yan["key"], "a": [], "i": [],
                    "m": [action_ordinal], "p": [],
                }],
                "y": [{
                    "k": shen_yan["key"], "c": "character", "b": [action_ordinal],
                }],
                "o": [],
                "f": [], "r": [], "e": [], "x": [], "u": [],
            }
            commit_stage_item(project, "observation", observation["itemId"], {
                "inputSha256": observation["inputSha256"], "receipt": wire,
                "timing": {
                    "agentSeconds": 1.25,
                    "inputTokens": 100,
                    "cachedInputTokens": 40,
                    "cacheWriteInputTokens": 60,
                    "outputTokens": 20,
                    "reasoningOutputTokens": 5,
                },
            })
            usage = engine_status(project)["timings"]["observation"]
            self.assertEqual(usage["inputTokens"], 100)
            self.assertEqual(usage["cachedInputTokens"], 40)
            self.assertEqual(usage["cacheWriteInputTokens"], 60)
            self.assertEqual(usage["outputTokens"], 20)
            self.assertEqual(usage["reasoningOutputTokens"], 5)
            committed_descriptor = read_stage_inputs(project, "observation")["items"][0]
            self.assertEqual(committed_descriptor["status"], "COMMITTED")
            self.assertNotIn("prompt", committed_descriptor)
            self.assertNotIn("outputSchema", committed_descriptor)
            self.assertNotIn("sdkOutputSchema", committed_descriptor)
            self.assertEqual(advance_stage(project, "exclusion")["items"], [])
            self.assertEqual(advance_stage(project, "identity")["items"], [])
            self.assertTrue(advance_stage(project, "identity")["resumed"])
            materialize_stage(project, "identity")
            self.assertTrue(materialize_stage(project, "identity")["resumed"])
            self.assertEqual(advance_stage(project, "visual")["items"], [])
            materialize_stage(project, "visual")
            production = advance_stage(project, "production")["items"]
            self.assertEqual(len(production), 1)
            self.assertEqual(production[0]["status"], "AUTO")
            resumed_production = advance_stage(project, "production")
            self.assertTrue(resumed_production["resumed"])
            self.assertEqual(
                resumed_production["items"][0]["inputSha256"],
                production[0]["inputSha256"],
            )
            materialize_stage(project, "production")
            self.assertTrue(materialize_stage(project, "production")["resumed"])
            formal_root = project / "cache" / "screenplay"
            public_before = {
                str(path.relative_to(formal_root)): path.read_bytes()
                for path in formal_root.rglob("*") if path.is_file()
            }
            shadow = publish_project(project, shadow=True)
            self.assertTrue(shadow["shadow"])
            self.assertEqual(shadow["assets"]["characters"], 1)
            shadow_paths = asset_engine_paths(project)
            self.assertFalse(shadow_paths.active_run.exists())
            self.assertTrue((shadow_paths.publication / "bundle.json").is_file())
            self.assertTrue(
                (shadow_paths.publication / "累计记录" / "角色记录.json").is_file()
            )
            self.assertFalse(
                (project / "cache" / "screenplay" / "累计记录" / "角色记录.json").exists()
            )
            public_after = {
                str(path.relative_to(formal_root)): path.read_bytes()
                for path in formal_root.rglob("*") if path.is_file()
            }
            self.assertEqual(public_after, public_before)
            shadow_store = EvidenceStore(shadow_paths.run.parent)
            try:
                self.assertNotIn("published_run_id", shadow_store.meta())
                shadow_checkpoint = shadow_store.connection.execute(
                    "SELECT COUNT(*) FROM run_checkpoints "
                    "WHERE run_id = ? AND checkpoint_key = 'shadow-published'",
                    [shadow["runId"]],
                ).fetchone()[0]
                active_checkpoint = shadow_store.connection.execute(
                    "SELECT COUNT(*) FROM run_checkpoints "
                    "WHERE run_id = ? AND checkpoint_key = 'published'",
                    [shadow["runId"]],
                ).fetchone()[0]
                self.assertEqual(shadow_checkpoint, 1)
                self.assertEqual(active_checkpoint, 0)
            finally:
                shadow_store.close()
            published = publish_project(project)
            self.assertEqual(published["assets"]["characters"], 1)
            self.assertTrue((formal_root / "累计记录" / "角色记录.json").is_file())
            self.assertTrue((formal_root / "单集正式结果" / "第001集.json").is_file())
            self.assertFalse((project / "cache" / "asset-engine" / "published").exists())
            progress = json.loads(
                (formal_root / "元数据" / "阅读进度.json").read_text(encoding="utf-8")
            )
            self.assertEqual(progress["status"], "complete")
            self.assertEqual(progress["completedEpisodes"], [1])
            paths = asset_engine_paths(project)
            active = json.loads(paths.active_run.read_text(encoding="utf-8"))
            self.assertEqual(active["runId"], published["runId"])
            self.assertTrue((paths.publication / "bundle.json").is_file())
            self.assertEqual(prepared["runId"], published["runId"])
            delivery_errors: list[str] = []
            delivery = validate_analysis_delivery(
                project, progress["sourceManifest"], delivery_errors,
            )
            self.assertEqual(delivery_errors, [])
            self.assertTrue(delivery.analysis_complete)
            self.assertFalse((formal_root / "单集原文").exists())

            # A crash after checkpointing but before the active pointer switch
            # must remain recoverable even if downstream work now blocks any
            # publication rewrite.
            downstream = formal_root / "视觉规格" / "existing.json"
            downstream.parent.mkdir(parents=True, exist_ok=True)
            downstream.write_text("{}\n", encoding="utf-8")
            paths.active_run.unlink()
            recovered = publish_project(project)
            self.assertTrue(recovered["reused"])
            recovered_active = json.loads(
                paths.active_run.read_text(encoding="utf-8")
            )
            self.assertEqual(recovered_active["runId"], published["runId"])


if __name__ == "__main__":
    unittest.main()
