from __future__ import annotations

import unittest

from engine.asset_evidence_compiler.review_cases import review_budget_summary


class ReviewBudgetTest(unittest.TestCase):
    def test_zero_is_completed_without_quality_flag(self) -> None:
        value = review_budget_summary(0)
        self.assertEqual(value["status"], "COMPLETED")
        self.assertEqual(value["qualityFlags"], [])

    def test_target_and_limit_boundaries_do_not_truncate(self) -> None:
        for count in (1, 10, 20):
            with self.subTest(count=count):
                value = review_budget_summary(count)
                self.assertEqual(value["actual"], count)
                self.assertFalse(value["budgetExceeded"])
                self.assertEqual(value["status"], "WAITING_FOR_REVIEW")

    def test_twenty_one_and_large_counts_remain_visible_with_quality_flag(self) -> None:
        for count in (21, 137):
            with self.subTest(count=count):
                value = review_budget_summary(count)
                self.assertEqual(value["actual"], count)
                self.assertEqual(value["excess"], count - 20)
                self.assertTrue(value["budgetExceeded"])
                self.assertEqual(value["qualityFlags"], ["REVIEW_BUDGET_EXCEEDED"])


if __name__ == "__main__":
    unittest.main()
