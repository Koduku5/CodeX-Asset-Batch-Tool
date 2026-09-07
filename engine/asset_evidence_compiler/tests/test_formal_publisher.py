from __future__ import annotations

import json
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path

from engine.asset_evidence_compiler.cache_layout import (
    asset_engine_paths,
    initialize_asset_engine_layout,
)
from engine.asset_evidence_compiler.formal_publisher import (
    build_formal_publication,
    write_formal_publication,
)
from engine.asset_evidence_compiler.project_compiler import compile_project
from engine.asset_evidence_compiler.store import EvidenceStore


class FormalPublisherTest(unittest.TestCase):
    def _project(self, root: Path) -> tuple[Path, object]:
        project = root / "project"
        screenplay = project / "剧本"
        screenplay.mkdir(parents=True)
        (screenplay / "demo.md").write_text(
            "# 雾港\n第1集\n1-1 夜/外 旧码头\n△沈砚披着灰斗篷站在怀表旁。\n"
            "第2集\n2-1 日/内 钟表铺\n△沈先生脱下灰斗篷。\n",
            encoding="utf-8",
        )
        return project, compile_project(project)

    def _seed_store(self, root: Path) -> EvidenceStore:
        store = EvidenceStore(root)
        store.initialize()
        connection = store.connection
        connection.executemany(
            "INSERT INTO blocks VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            [
                ["EP001-S001-B0001", 1, "EP001-S001", 1, "action", None, "沈砚披着灰斗篷站在怀表旁。", 1],
                ["EP002-S001-B0001", 2, "EP002-S001", 1, "action", None, "沈先生脱下灰斗篷。", 2],
            ],
        )
        connection.executemany(
            "INSERT INTO local_subjects VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [
                ["SUB-1", "EP001-P001", 1, "EP001-S001", "actor", "沈砚", "沈砚", ["沈先生"], [], [], ["EP001-S001-B0001"], "character", "{}", 1],
                ["SUB-2", "EP002-P001", 2, "EP002-S001", "actor", "沈先生", "沈先生", ["沈砚"], [], [], ["EP002-S001-B0001"], "character", "{}", 2],
            ],
        )
        connection.executemany(
            "INSERT INTO appearances VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [
                ["APP-1", "SUB-1", 1, "EP001-S001", 1, "direct", True, "角色", ["灰斗篷"], ["EP001-S001-B0001"], 1],
                ["APP-2", "SUB-2", 2, "EP002-S001", 1, "direct", True, "角色", ["脱下斗篷"], ["EP002-S001-B0001"], 2],
            ],
        )
        connection.executemany(
            "INSERT INTO facts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [
                ["FACT-WORLD", None, "world", "雾港规则", "夜间必须持灯", ["EP001-S001-B0001"], 1, None, 1],
                ["FACT-ID", "SUB-1", "identity", "identity", "沈砚也被称为沈先生", ["EP001-S001-B0001", "EP002-S001-B0001"], 1, None, 2],
            ],
        )
        connection.execute(
            "INSERT INTO entities VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            ["entity-run", "ENT-HASH", "actor", "沈砚", ["沈砚", "沈先生"], 1, 2, True, True, "solver-v1"],
        )
        connection.executemany(
            "INSERT INTO entity_memberships VALUES (?, ?, ?, ?)",
            [
                ["entity-run", "ENT-HASH", "SUB-1", "solver-v1"],
                ["entity-run", "ENT-HASH", "SUB-2", "solver-v1"],
            ],
        )
        connection.execute(
            "INSERT INTO forms VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            ["form-run", "ENT-HASH", "FORM-CLOAK", "灰斗篷形态", "explicit", True, json.dumps([{"statement": "穿灰斗篷"}]), ["EP001-S001-B0001"], "form-v1"],
        )
        connection.execute(
            "INSERT INTO form_evidence_links VALUES (?, ?, ?)",
            ["form-run", "FORM-CLOAK", "APP-1"],
        )
        connection.execute(
            "INSERT INTO production_decisions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            ["production-run", "ENT-HASH", True, "character", ["FORM-CLOAK"], None, None, "specific_identity_continuity", "固定角色", ["EP001-S001-B0001"]],
        )
        connection.execute(
            "INSERT INTO production_assets VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [
                "production-run", "ASSET-HASH", "ENT-HASH", "ENT-HASH", "FORM-CLOAK", "character", "沈砚",
                json.dumps([{"kind": "identity", "statement": "沈砚也被称为沈先生", "evidenceBlockIds": ["EP001-S001-B0001", "EP002-S001-B0001"]}], ensure_ascii=False),
                json.dumps([{"statement": "穿灰斗篷", "evidenceBlockIds": ["EP001-S001-B0001"]}], ensure_ascii=False),
                json.dumps([], ensure_ascii=False), json.dumps({}), json.dumps({}), json.dumps([]),
                ["EP001-S001-B0001", "EP002-S001-B0001"],
            ],
        )
        return store

    def test_cache_contract_names_formal_episode_results_and_has_no_source_snapshot(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            project = Path(temporary)
            paths = initialize_asset_engine_layout(project)
            self.assertEqual(
                paths.database,
                (project / "cache" / "asset-engine" / "state" / "evidence.duckdb").resolve(),
            )
            self.assertFalse(hasattr(paths, "episode_originals"))
            self.assertFalse(hasattr(paths, "formal_episode_results"))
            self.assertFalse((paths.root / "published").exists())
            self.assertFalse((paths.root / "downstream").exists())

    def test_episode_result_is_projected_from_formal_global_asset(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            project, compilation = self._project(root)
            store = self._seed_store(root / "store")
            bundle = build_formal_publication(
                store,
                compilation,
                entity_run_id="entity-run",
                form_run_id="form-run",
                production_run_id="production-run",
            )
            formal = bundle.cumulative["characters"][0]
            self.assertEqual(formal["entityId"], "ENTITY-000001")
            self.assertEqual(formal["assetId"], "CHAR-001-EP1")
            self.assertEqual(bundle.episode_results[1]["assets"]["characters"], [formal])
            self.assertEqual(bundle.episode_results[2]["assets"]["characters"], [])
            self.assertEqual(
                bundle.episode_results[1]["scriptAnalysis"],
                [{"item": "雾港规则", "content": "夜间必须持灯"}],
            )
            paths = write_formal_publication(project, bundle)
            published = json.loads(
                (paths.formal_episode_results / "第001集.json").read_text(encoding="utf-8")
            )
            self.assertEqual(published, bundle.episode_results[1])
            self.assertFalse((paths.root / "snapshots").exists())
            self.assertFalse((paths.root / "packets").exists())
            self.assertEqual(
                paths.formal_episode_results,
                (project / "cache" / "screenplay" / "单集正式结果").resolve(),
            )
            store.close()

    def test_ordinary_default_evidence_tracks_reviewed_entity_and_form_boundaries(self) -> None:
        for kind, choice in [("identity", "same"), ("visual", "same_form"), ("production", "independent")]:
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as temporary, ExitStack() as cleanup:
                root = Path(temporary)
                project, compilation = self._project(root)
                store = self._seed_store(root / "store")
                cleanup.callback(store.close)
                decision = {"internalAssetId": "ASSET-HASH", "internalEntityId": "ENT-HASH",
                    "entityName": "沈砚", "historicalEntityId": "", "decision": "new", "visualId": "",
                    "referenceVisualId": "", "isDefault": True, "reason": "灰斗篷是剧情中的日常形态"}
                upstream = {"snapshot": {"enabled": False}, "mappings": {"ASSET-HASH": decision}}
                case = {"reviewCaseId": "review-default", "kind": kind,
                    "participants": [{"objectId": "ENT-HASH", "name": "沈先生"}]}
                bundle = build_formal_publication(store, compilation, entity_run_id="entity-run",
                    form_run_id="form-run", production_run_id="production-run",
                    review_cases=[case], review_decisions={"review-default": choice}, series_decisions=upstream)
                usage = bundle.identity_usage["assets"][0]
                self.assertEqual(usage["assetId"], bundle.cumulative["characters"][0]["assetId"])
                if kind == "production":
                    self.assertTrue(usage["isDefault"])
                    self.assertEqual(usage["reason"], decision["reason"])
                else:
                    self.assertFalse(usage["isDefault"])
                    self.assertEqual(usage["decision"], "pending")
                    self.assertIn("基础形态", usage["reason"])
                    if kind == "identity":
                        self.assertNotEqual(usage["internalEntityId"], "ENT-HASH")
                        self.assertEqual(usage["entityName"], "沈先生")
                    else:
                        self.assertNotEqual(usage["internalAssetId"], "ASSET-HASH")
                self.assertTrue(upstream["mappings"]["ASSET-HASH"]["isDefault"])
                paths = write_formal_publication(project, bundle)
                saved = json.loads((paths.root / "asset-identity-usage.json").read_text(encoding="utf-8"))
                self.assertEqual(saved["assets"], bundle.identity_usage["assets"])

    def test_review_component_withholds_assets_until_a_controlled_option_is_applied(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            _, compilation = self._project(root)
            store = self._seed_store(root / "store")
            review_case = {
                "reviewCaseId": "review:production:PB-1:01",
                "kind": "production",
                "question": "这个可见对象是否需要成为独立制作资产？",
                "currentResult": "系统保留了事实，等待制作资格定稿。",
                "proposedCategory": "characters",
                "participants": [{
                    "objectId": "ENT-HASH", "name": "沈砚", "domain": "character",
                    "aliases": ["沈先生"], "episodes": [1, 2],
                    "presenceModes": ["direct"], "visualFacts": ["灰斗篷"],
                    "evidenceBlockIds": ["EP001-S001-B0001"],
                }],
                "timeline": [], "nameChain": ["沈砚", "沈先生"],
                "conflictFacts": [{"reason": "是否需要独立参考尚未自动定案"}],
                "visualDifferences": [],
                "evidence": [{"blockId": "EP001-S001-B0001"}],
                "options": [
                    {"caseOptionId": "independent", "label": "独立制作", "resultPreview": "生成资产"},
                    {"caseOptionId": "exclude", "label": "不制作", "resultPreview": "排除资产"},
                ],
                "unresolved": [{
                    "entityIds": ["ENT-HASH"], "reason": "制作资格待确认",
                    "evidenceBlockIds": ["EP001-S001-B0001"],
                }],
            }
            staged = build_formal_publication(
                store, compilation, entity_run_id="entity-run", form_run_id="form-run",
                production_run_id="production-run", review_cases=[review_case],
            )
            self.assertEqual(staged.cumulative["characters"], [])
            self.assertEqual(len(staged.pending_records), 1)
            pending = staged.pending_records[0]
            self.assertEqual(pending["proposedCategory"], "characters")
            self.assertEqual(pending["draftAsset"]["assetName"], "沈砚")
            included = build_formal_publication(
                store, compilation, entity_run_id="entity-run", form_run_id="form-run",
                production_run_id="production-run", review_cases=[review_case],
                review_decisions={"review:production:PB-1:01": "independent"},
            )
            self.assertEqual(len(included.cumulative["characters"]), 1)
            self.assertEqual(included.pending_records, [])
            excluded = build_formal_publication(
                store, compilation, entity_run_id="entity-run", form_run_id="form-run",
                production_run_id="production-run", review_cases=[review_case],
                review_decisions={"review:production:PB-1:01": "exclude"},
            )
            self.assertEqual(excluded.cumulative["characters"], [])
            self.assertEqual(excluded.pending_records, [])
            store.close()


if __name__ == "__main__":
    unittest.main()
