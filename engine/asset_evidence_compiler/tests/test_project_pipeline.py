from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

from jsonschema import Draft202012Validator, ValidationError

from engine.asset_evidence_compiler.cache_layout import asset_engine_paths
from engine.asset_evidence_compiler.project_pipeline import (
    _production_output_schema,
    advance_stage,
    commit_stage_item,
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

    def test_production_schema_binds_dynamic_ids_for_sdk(self) -> None:
        batch = {
            "batchId": "PRODUCTION-001",
            "entityIds": ["ENT-A", "ENT-B"],
            "entities": [
                {"entityId": "ENT-A", "forms": [
                    {"formId": "FORM-A", "formKind": "explicit"},
                ], "evidence": [{"evidenceIndex": 1}]},
                {"entityId": "ENT-B", "forms": [
                    {"formId": "FORM-B", "formKind": "neutral"},
                ], "evidence": [{"evidenceIndex": 2}]},
            ],
        }
        schema = _production_output_schema(batch)
        self.assertEqual(schema["properties"]["batchId"]["enum"], ["PRODUCTION-001"])
        decisions = schema["properties"]["decisions"]["items"]["oneOf"]
        decision_a = next(
            decision for decision in decisions
            if decision["properties"]["entityId"]["enum"] == ["ENT-A"]
        )
        decision_b = next(
            decision for decision in decisions
            if decision["properties"]["entityId"]["enum"] == ["ENT-B"]
        )
        self.assertEqual(decision_a["properties"]["productionFormIds"]["items"]["enum"], ["FORM-A"])
        self.assertFalse(decision_b["properties"]["productionFormIds"]["items"])
        self.assertEqual(decision_a["properties"]["evidenceIndexes"]["items"]["enum"], [1])
        self.assertEqual(decision_b["properties"]["evidenceIndexes"]["items"]["enum"], [2])
        self.assertEqual(
            schema["properties"]["unresolved"]["items"]["properties"]["entityIds"]["items"]["enum"],
            ["ENT-A", "ENT-B"],
        )
        invalid = {
            "schemaVersion": 1, "batchId": "PRODUCTION-001", "decisions": [],
            "unresolved": [{
                "entityIds": ["ENT-NOT-IN-BATCH"], "reason": "x", "evidenceIndexes": [],
            }],
        }
        with self.assertRaises(ValidationError):
            Draft202012Validator(schema).validate(invalid)
        invalid_scoped_evidence = {
            "schemaVersion": 1, "batchId": "PRODUCTION-001", "decisions": [{
                "entityId": "ENT-A", "include": True, "route": "character",
                "productionFormIds": ["FORM-A"], "suppressIntoEntityId": None,
                "suppressionMode": None, "reasonCode": "specific_identity_continuity",
                "reason": "x", "evidenceIndexes": [2],
            }], "unresolved": [],
        }
        # Index 2 really exists in this batch, but belongs to ENT-B. The
        # entity-specific SDK variant must reject it before semantic commit.
        with self.assertRaises(ValidationError):
            Draft202012Validator(schema).validate(invalid_scoped_evidence)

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
                "timing": {"agentSeconds": 1.25, "inputTokens": 100, "outputTokens": 20},
            })
            self.assertEqual(advance_stage(project, "exclusion")["items"], [])
            self.assertEqual(advance_stage(project, "identity")["items"], [])
            self.assertTrue(advance_stage(project, "identity")["resumed"])
            materialize_stage(project, "identity")
            self.assertTrue(materialize_stage(project, "identity")["resumed"])
            self.assertEqual(advance_stage(project, "visual")["items"], [])
            materialize_stage(project, "visual")
            production = advance_stage(project, "production")["items"]
            self.assertEqual(len(production), 1)
            resumed_production = advance_stage(project, "production")
            self.assertTrue(resumed_production["resumed"])
            self.assertEqual(
                resumed_production["items"][0]["inputSha256"],
                production[0]["inputSha256"],
            )
            batch = self._stage_business_payload(project, "production", production[0]["itemId"])
            decisions = []
            for entity in batch["entities"]:
                explicit_form = next(
                    row for row in entity["forms"] if row["formKind"] == "explicit"
                )
                evidence_index = entity["evidence"][0]["evidenceIndex"]
                route = "character" if entity["domain"] == "actor" else "scene"
                reason_code = (
                    "specific_identity_continuity"
                    if route == "character"
                    else "stable_scene_space"
                )
                decisions.append({
                    "entityId": entity["entityId"], "include": True,
                    "route": route, "productionFormIds": [explicit_form["formId"]],
                    "suppressIntoEntityId": None, "suppressionMode": None,
                    "reasonCode": reason_code, "reason": "明确制作目标",
                    "evidenceIndexes": [evidence_index],
                })
            receipt = {
                "schemaVersion": 1,
                "batchId": batch["batchId"],
                "decisions": decisions,
                "unresolved": [],
            }
            commit_stage_item(project, "production", production[0]["itemId"], {
                "inputSha256": production[0]["inputSha256"], "receipt": receipt,
            })
            materialize_stage(project, "production")
            self.assertTrue(materialize_stage(project, "production")["resumed"])
            published = publish_project(project)
            self.assertEqual(published["assets"]["characters"], 1)
            formal_root = project / "cache" / "screenplay"
            self.assertTrue((formal_root / "累计记录" / "角色记录.json").is_file())
            self.assertTrue((formal_root / "单集正式结果" / "第001集.json").is_file())
            self.assertFalse((project / "cache" / "asset-engine" / "published").exists())
            progress = json.loads(
                (formal_root / "元数据" / "阅读进度.json").read_text(encoding="utf-8")
            )
            self.assertEqual(progress["status"], "complete")
            self.assertEqual(progress["completedEpisodes"], [1])
            self.assertEqual(prepared["runId"], published["runId"])
            delivery_errors: list[str] = []
            delivery = validate_analysis_delivery(
                project, progress["sourceManifest"], delivery_errors,
            )
            self.assertEqual(delivery_errors, [])
            self.assertTrue(delivery.analysis_complete)
            self.assertFalse((formal_root / "单集原文").exists())


if __name__ == "__main__":
    unittest.main()
