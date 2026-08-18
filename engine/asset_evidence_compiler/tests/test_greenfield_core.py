from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from engine.asset_evidence_compiler.constraint_solver import solve_consistent_partition
from engine.asset_evidence_compiler.contracts import (
    AppearanceRecord,
    ConstraintKind,
    HardConstraint,
    LocalSubjectRecord,
    PresenceMode,
)
from engine.asset_evidence_compiler.pairwise import build_exhaustive_pair_features
from engine.asset_evidence_compiler.prototype import run_prototype
from engine.asset_evidence_compiler.store import EvidenceStore


class GreenfieldCoreTest(unittest.TestCase):
    def test_exhaustive_pairing_has_no_top_k_gate(self) -> None:
        records = [
            LocalSubjectRecord(str(index), "P", index, f"S{index}", "actor", f"名称{index}")
            for index in range(5)
        ]
        self.assertEqual(len(build_exhaustive_pair_features(records)), 10)

    def test_voice_only_and_mentioned_do_not_produce_assets(self) -> None:
        voice = AppearanceRecord(
            "A1",
            "S1",
            1,
            "SC1",
            1,
            PresenceMode.VOICE_ONLY,
            True,
        )
        mentioned = AppearanceRecord(
            "A2",
            "S2",
            1,
            "SC1",
            2,
            PresenceMode.MENTIONED,
            True,
        )
        visible = AppearanceRecord(
            "A3",
            "S3",
            1,
            "SC1",
            3,
            PresenceMode.DIRECT,
            True,
        )
        self.assertFalse(voice.can_produce_asset)
        self.assertFalse(mentioned.can_produce_asset)
        self.assertTrue(visible.can_produce_asset)

    def test_cp_sat_enforces_must_and_cannot_transitively(self) -> None:
        constraints = [
            HardConstraint("A", "B", ConstraintKind.MUST_LINK, "alias reveal"),
            HardConstraint("B", "C", ConstraintKind.MUST_LINK, "alias reveal"),
            HardConstraint("A", "D", ConstraintKind.CANNOT_LINK, "simultaneous actors"),
        ]
        solution = solve_consistent_partition(
            ["A", "B", "C", "D"],
            {("A", "D"): 100, ("C", "D"): 100},
            constraints,
        )
        cluster_by_node = {
            node: cluster
            for cluster in solution.clusters
            for node in cluster
        }
        self.assertEqual(cluster_by_node["A"], cluster_by_node["C"])
        self.assertNotEqual(cluster_by_node["A"], cluster_by_node["D"])

    def test_fts_has_exact_fallback_for_short_chinese_surface(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            store = EvidenceStore(Path(temporary))
            store.initialize()
            store.index_surface(subject_id="SUBJECT-1", surface="周七")
            self.assertEqual(store.exact_surface_ids("周七"), ["SUBJECT-1"])
            store.close()

    def test_all_open_source_components_execute_in_one_vertical_slice(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            report = run_prototype(Path(temporary))
        self.assertEqual(report["exhaustivePairCount"], 28)
        self.assertEqual(report["splinkPredictionCount"], 28)
        self.assertGreaterEqual(report["networkxComponentCount"], 1)
        self.assertGreaterEqual(report["ftsHitCount"], 1)
        self.assertEqual(report["exactShortSurfaceHits"], ["A4"])


if __name__ == "__main__":
    unittest.main()
