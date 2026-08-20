from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from experiments.splink_shadow.prototype import run_prototype


class SplinkShadowPrototypeTest(unittest.TestCase):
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
