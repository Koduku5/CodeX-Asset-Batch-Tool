from __future__ import annotations

import hashlib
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
    def test_current_formal_queue_requires_the_same_formal_source(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            cache = root / "cache"
            cache.mkdir()
            formal = cache / "正式资产.json"
            formal.write_text('{"version":1}\n', encoding="utf-8")
            formal_sha256 = hashlib.sha256(formal.read_bytes()).hexdigest()
            queue = {
                "version": 4,
                "operation": "generate",
                "eligibilityFingerprint": f"formal:{formal_sha256}",
                "items": [],
            }

            self.assertEqual(
                queue_freshness_errors(
                    queue,
                    cache_dir=cache,
                    directory_redraw_mode=False,
                    directory_redraw_source_root=None,
                    directory_redraw_output_root=None,
                    skill_root=root,
                    image_sheet_order=("角色", "生物", "群演", "场景", "道具"),
                ),
                [],
            )

            formal.write_text('{"version":1,"assets":[]}\n', encoding="utf-8")
            self.assertEqual(
                queue_freshness_errors(
                    queue,
                    cache_dir=cache,
                    directory_redraw_mode=False,
                    directory_redraw_source_root=None,
                    directory_redraw_output_root=None,
                    skill_root=root,
                    image_sheet_order=("角色", "生物", "群演", "场景", "道具"),
                ),
                ["当前正式资产已变化，请重新经过 Prompt Studio 生成出图队列"],
            )


if __name__ == "__main__":
    unittest.main()
