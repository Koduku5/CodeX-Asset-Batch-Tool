from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
LIB_DIR = ROOT / "engine" / "scripts" / "lib"
if str(LIB_DIR) not in sys.path:
    sys.path.insert(0, str(LIB_DIR))

from api_batch.queue_freshness import queue_freshness_errors  # noqa: E402


class ApiBatchQueueFreshnessTest(unittest.TestCase):
    def test_current_formal_queue_execution_does_not_reread_the_formal_source(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            queue = {
                "version": 4,
                "operation": "generate",
                "eligibilityFingerprint": f"formal:{'a' * 64}",
                "items": [],
            }

            self.assertEqual(
                queue_freshness_errors(
                    queue,
                    cache_dir=root / "cache",
                    directory_redraw_mode=False,
                    directory_redraw_source_root=None,
                    directory_redraw_output_root=None,
                    skill_root=root,
                    image_sheet_order=("角色", "生物", "群演", "场景", "道具"),
                ),
                [],
            )


if __name__ == "__main__":
    unittest.main()
