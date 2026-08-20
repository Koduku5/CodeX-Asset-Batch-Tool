from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import duckdb

from engine.asset_evidence_compiler.cache_layout import (
    asset_engine_paths,
    set_active_run,
)
from engine.asset_evidence_compiler.component_builder import build_resolution_components
from engine.asset_evidence_compiler.constraint_solver import (
    PartitionNotOptimalError,
    PartitionSolution,
)
from engine.asset_evidence_compiler.entity_materialization import materialize_entities
from engine.asset_evidence_compiler.form_materialization import materialize_forms
from engine.asset_evidence_compiler.production_materialization import (
    materialize_production_assets,
)
from engine.asset_evidence_compiler.store import EvidenceStore


class V4IntegrationGuardTest(unittest.TestCase):
    def test_run_id_cannot_select_parent_or_runs_directory(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            project = Path(temporary) / "project"
            project.mkdir()
            for unsafe_run_id in (".", ".."):
                with self.subTest(run_id=unsafe_run_id):
                    with self.assertRaisesRegex(ValueError, "unsafe runId"):
                        asset_engine_paths(project, run_id=unsafe_run_id)

    def test_active_pointer_is_the_last_publication_commit_marker(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            project = Path(temporary) / "project"
            project.mkdir()
            writes: list[str] = []
            with patch(
                "engine.asset_evidence_compiler.cache_layout._atomic_pointer",
                side_effect=lambda path, _run_id: writes.append(path.name),
            ):
                set_active_run(project, "AERUN-0123456789abcdef01234567")
            self.assertEqual(writes, ["current-run.json", "active-run.json"])

    def test_in_memory_materializers_reject_mismatched_mapping_keys(self) -> None:
        with self.assertRaisesRegex(ValueError, "does not match componentId"):
            materialize_entities(
                None,  # type: ignore[arg-type]
                component_payloads={"RC-WRONG": {"componentId": "RC-1"}},
                adjudication_payloads={},
                run_id="entity-run",
            )
        with self.assertRaisesRegex(ValueError, "does not match caseId"):
            materialize_forms(
                None,  # type: ignore[arg-type]
                entity_run_id="entity-run",
                case_payloads={"VF-WRONG": {"caseId": "VF-1"}},
                adjudication_payloads={},
                run_id="form-run",
            )
        with self.assertRaisesRegex(ValueError, "does not match batchId"):
            materialize_production_assets(
                None,  # type: ignore[arg-type]
                entity_run_id="entity-run",
                form_run_id="form-run",
                batch_payloads={
                    "PRODUCTION-WRONG": {"batchId": "PRODUCTION-001"}
                },
                receipt_payloads={},
                run_id="production-run",
            )

    def test_solver_metrics_are_durable_for_optimal_and_failed_closed_runs(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            store = EvidenceStore(Path(temporary))
            store.initialize()
            store.connection.executemany(
                "INSERT INTO local_subjects VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [
                    ("A", "P1", 1, "S1", "actor", "甲", "甲", [], [], [], [],
                     "character", "{}", 1),
                    ("B", "P2", 2, "S2", "actor", "乙", "乙", [], [], [], [],
                     "character", "{}", 2),
                ],
            )
            store.connection.execute(
                "INSERT INTO pair_scores VALUES (?, ?, ?, ?, ?, ?)",
                ["A", "B", "local-rules-v3", 1.0, 1.0, "AUTO_SAME"],
            )
            component = {
                "componentId": "RC-SOLVER",
                "memberIds": ["A", "B"],
                "hardConstraints": [{
                    "leftId": "A", "rightId": "B", "kind": "MUST_LINK",
                    "reason": "deterministic identity", "evidenceBlockIds": [],
                }],
                "scoredEdges": [],
            }
            materialize_entities(
                store,
                component_payloads={"RC-SOLVER": component},
                adjudication_payloads={},
                run_id="entity-optimal",
            )
            optimal = store.connection.execute(
                "SELECT status, objective_value, best_objective_bound, conflicts, branches "
                "FROM solver_runs WHERE run_id = 'entity-optimal'"
            ).fetchone()
            self.assertEqual(optimal[0], "OPTIMAL")
            self.assertEqual(optimal[1], optimal[2])
            self.assertGreaterEqual(optimal[3], 0)
            self.assertGreaterEqual(optimal[4], 0)

            nonoptimal = PartitionSolution(
                clusters=(), objective_value=0.0, status="UNKNOWN",
                best_objective_bound=1.0, wall_time_seconds=10.0,
                deterministic_time_seconds=0.5, conflicts=3, branches=7,
            )
            with patch(
                "engine.asset_evidence_compiler.entity_materialization.solve_consistent_partition",
                side_effect=PartitionNotOptimalError(nonoptimal),
            ), self.assertRaises(PartitionNotOptimalError):
                materialize_entities(
                    store,
                    component_payloads={"RC-SOLVER": component},
                    adjudication_payloads={},
                    run_id="entity-nonoptimal",
                )
            failed = store.connection.execute(
                "SELECT status, objective_value, best_objective_bound, "
                "wall_time_seconds, deterministic_time_seconds, conflicts, branches "
                "FROM solver_runs WHERE run_id = 'entity-nonoptimal'"
            ).fetchone()
            self.assertEqual(failed, ("UNKNOWN", 0.0, 1.0, 10.0, 0.5, 3, 7))
            store.close()

    def test_legacy_pair_table_remains_readable_through_compat_view(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            database = duckdb.connect(str(root / "evidence.duckdb"))
            database.execute(
                """
                CREATE TABLE local_subjects (
                    subject_id VARCHAR PRIMARY KEY,
                    packet_id VARCHAR NOT NULL,
                    episode INTEGER NOT NULL,
                    scene_id VARCHAR NOT NULL,
                    domain VARCHAR NOT NULL,
                    surface VARCHAR NOT NULL,
                    normalized_surface VARCHAR NOT NULL,
                    aliases VARCHAR[] NOT NULL DEFAULT [],
                    identity_anchors VARCHAR[] NOT NULL DEFAULT [],
                    relation_anchors VARCHAR[] NOT NULL DEFAULT [],
                    evidence_block_ids VARCHAR[] NOT NULL,
                    source_category VARCHAR,
                    attributes JSON NOT NULL DEFAULT '{}',
                    commit_seq BIGINT NOT NULL
                );
                CREATE TABLE pair_features (
                    left_id VARCHAR NOT NULL,
                    right_id VARCHAR NOT NULL,
                    domain VARCHAR NOT NULL,
                    features JSON NOT NULL,
                    model_input_version VARCHAR NOT NULL,
                    PRIMARY KEY (left_id, right_id, model_input_version)
                );
                """
            )
            database.executemany(
                "INSERT INTO local_subjects VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [
                    ("legacy-a", "P1", 1, "S1", "actor", "甲", "甲",
                     [], [], [], [], "character", "{}", 1),
                    ("legacy-b", "P2", 2, "S2", "actor", "乙", "乙",
                     [], [], [], [], "character", "{}", 2),
                ],
            )
            feature = {
                "left_id": "legacy-a", "right_id": "legacy-b", "domain": "actor",
                "normalized_surface_left": "甲", "normalized_surface_right": "乙",
                "exact_surface": False, "alias_overlap": 0,
                "identity_anchor_overlap": 0, "relation_anchor_overlap": 0,
                "rapidfuzz_ratio": 0.0, "rapidfuzz_wratio": 0.0,
                "rapidfuzz_partial_ratio": 0.0, "jaro_winkler": 0.0,
                "common_suffix_length": 0, "same_scene": False,
                "episode_distance": 1,
            }
            database.execute(
                "INSERT INTO pair_features VALUES (?, ?, ?, ?, ?)",
                ["legacy-a", "legacy-b", "actor", json.dumps(feature), "aec-pair-v1"],
            )
            database.close()

            store = EvidenceStore(root)
            store.initialize()
            store.connection.execute(
                "INSERT INTO pair_scores VALUES (?, ?, ?, ?, ?, ?)",
                ["legacy-a", "legacy-b", "local-rules-v3", 0.5, 0.0, "AMBIGUOUS"],
            )
            self.assertEqual(
                store.connection.execute("SELECT count(*) FROM pair_features_v4").fetchone()[0],
                0,
            )
            compat = store.connection.execute(
                "SELECT features FROM pair_features_compat"
            ).fetchone()
            compat_feature = json.loads(compat[0]) if isinstance(compat[0], str) else compat[0]
            self.assertEqual(compat_feature, feature)
            components, _ = build_resolution_components(store)
            self.assertEqual(len(components), 1)
            self.assertEqual(components[0]["memberIds"], ["legacy-a", "legacy-b"])
            store.close()


if __name__ == "__main__":
    unittest.main()
