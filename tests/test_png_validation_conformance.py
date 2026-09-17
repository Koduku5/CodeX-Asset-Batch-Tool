from __future__ import annotations

import base64
import json
import sys
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
LIB_DIR = ROOT / "engine" / "scripts" / "lib"
if str(LIB_DIR) not in sys.path:
    sys.path.insert(0, str(LIB_DIR))

from api_batch.image_validation import validate_png_bytes  # noqa: E402


class PngValidationConformanceTest(unittest.TestCase):
    def test_python_adapter_matches_shared_png_conformance_corpus(self) -> None:
        fixture = json.loads(
            (ROOT / "tests" / "fixtures" / "png-validation-cases.json").read_text(
                encoding="utf-8"
            )
        )
        self.assertEqual(fixture["version"], 1)
        names = [sample["name"] for sample in fixture["cases"]]
        self.assertEqual(len(names), len(set(names)))
        for sample in fixture["cases"]:
            with self.subTest(sample=sample["name"]):
                raw = base64.b64decode(sample["base64"], validate=True)
                self.assertEqual(validate_png_bytes(raw), sample["valid"])


if __name__ == "__main__":
    unittest.main()
