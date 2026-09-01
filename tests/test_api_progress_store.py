from __future__ import annotations

import json
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
LIB_DIR = ROOT / "engine" / "scripts" / "lib"
if str(LIB_DIR) not in sys.path:
    sys.path.insert(0, str(LIB_DIR))

from api_batch.file_runtime import read_json, write_json_atomic  # noqa: E402
from api_batch.progress_store import ProgressStore  # noqa: E402


class ApiProgressStoreTest(unittest.TestCase):
    def build_store(
        self,
        root: Path,
        *,
        directory_redraw_mode: bool,
    ) -> tuple[ProgressStore, Path]:
        marker = root / "screenplay" / "出图" / "已开始.json"
        queue = {
            "routingFingerprint": "a" * 64,
            "batchId": "batch-one",
            "queueFingerprint": "b" * 64,
        }
        return ProgressStore(
            queue,
            progress_path=root / "progress.json",
            generation_started_path=marker,
            progress_version=3,
            directory_redraw_mode=directory_redraw_mode,
            read_json=read_json,
            write_json_atomic=write_json_atomic,
            queue_operation=lambda _queue: "generate",
            base_url="https://api.example",
            project_id="project-one",
            model_id="model-one",
            aspect_ratio="1:1",
            image_size="1K",
            api_execution_fingerprint=lambda: "c" * 64,
        ), marker

    def test_records_a_durable_api_generation_fact_once(self) -> None:
        with tempfile.TemporaryDirectory(prefix="ka-api-generation-started-") as temp:
            store, marker = self.build_store(Path(temp), directory_redraw_mode=False)

            first = store.record_generation_started("api")
            second = store.record_generation_started("api")

            self.assertEqual(first, second)
            self.assertEqual(json.loads(marker.read_text(encoding="utf-8")), first)
            self.assertEqual(first["version"], 1)
            self.assertEqual(first["kind"], "image-generation-started")
            self.assertEqual(first["lane"], "generation")
            self.assertEqual(first["backend"], "api")
            self.assertIsNotNone(datetime.fromisoformat(first["startedAt"].replace("Z", "+00:00")))

    def test_directory_redraw_records_its_canonical_lane(self) -> None:
        with tempfile.TemporaryDirectory(prefix="ka-api-redraw-started-") as temp:
            store, _marker = self.build_store(Path(temp), directory_redraw_mode=True)

            saved = store.record_generation_started("api")

            self.assertEqual(saved["lane"], "directory-redraw")
            self.assertEqual(saved["backend"], "api")


if __name__ == "__main__":
    unittest.main()
