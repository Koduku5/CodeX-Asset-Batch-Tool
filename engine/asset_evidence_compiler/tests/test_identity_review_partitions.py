from __future__ import annotations

import unittest
from types import SimpleNamespace

from engine.asset_evidence_compiler.constraint_solver import solve_consistent_partition
from engine.asset_evidence_compiler.identity_review_partitions import build_partition_alternatives


class IdentityReviewPartitionTest(unittest.TestCase):
    def _decision(self) -> SimpleNamespace:
        return SimpleNamespace(
            decision_id="DEC-1",
            left_id="A",
            right_id="B",
            member_ids=("A", "B"),
            evidence_block_ids=("B1",),
        )

    def test_near_equivalent_global_partitions_create_one_concrete_decision(self) -> None:
        weights = {("A", "B"): 500}
        base = solve_consistent_partition(["A", "B"], weights)
        alternatives = build_partition_alternatives(
            member_ids=["A", "B"], pair_weights=weights, constraints=[],
            base_solution=base, unresolved_decisions=[self._decision()],
            visual_member_ids={"A", "B"},
        )
        self.assertEqual([row["caseOptionId"] for row in alternatives], [
            "keep_partition", "different",
        ])
        self.assertEqual(alternatives[0]["partition"], [["A", "B"]])
        self.assertEqual(alternatives[1]["partition"], [["A"], ["B"]])
        self.assertEqual(alternatives[1]["productionImpact"]["visualEntityCount"], 2)

    def test_globally_decisive_partition_does_not_create_human_work(self) -> None:
        weights = {("A", "B"): 5000}
        base = solve_consistent_partition(["A", "B"], weights)
        alternatives = build_partition_alternatives(
            member_ids=["A", "B"], pair_weights=weights, constraints=[],
            base_solution=base, unresolved_decisions=[self._decision()],
            visual_member_ids={"A", "B"},
        )
        self.assertEqual(alternatives, [])


if __name__ == "__main__":
    unittest.main()
