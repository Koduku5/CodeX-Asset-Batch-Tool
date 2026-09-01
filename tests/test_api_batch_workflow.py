from __future__ import annotations

import io
import json
import sys
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
LIB_DIR = ROOT / "engine" / "scripts" / "lib"
if str(LIB_DIR) not in sys.path:
    sys.path.insert(0, str(LIB_DIR))

import api_batch.batch_workflow as workflow  # noqa: E402


class MemoryStore:
    def __init__(self, states: dict[str, dict] | None = None) -> None:
        self.states = states or {}

    def snapshot(self) -> dict:
        return {"items": self.states}


class ApiBatchWorkflowTest(unittest.TestCase):
    def config(self, *, only_key: str = "") -> workflow.BatchWorkflowConfig:
        return workflow.BatchWorkflowConfig(
            progress_path=Path("progress.json"),
            generation_started_path=Path("generation-started.json"),
            progress_version=3,
            directory_redraw_mode=False,
            only_key=only_key,
            base_url="https://api.example",
            project_id="project-test",
            model_id="model-test",
            aspect_ratio="1:1",
            image_size="1K",
            max_image_attempts=2,
        )

    def test_plan_partitions_completed_resume_new_and_terminal_items(self) -> None:
        queue = {"items": [
            {"key": "done", "outputPath": "done.png"},
            {"key": "resume", "outputPath": "resume.png"},
            {"key": "new", "outputPath": "new.png"},
            {"key": "terminal", "outputPath": "terminal.png"},
        ]}
        states = {
            "done": {"status": "completed"},
            "resume": {
                "status": "generating",
                "backend": "api",
                "projectId": "project-test",
                "modelId": "model-test",
                "baseUrl": "https://api.example",
                "executionFingerprint": "f" * 64,
            },
            "new": {"status": "pending"},
            "terminal": {"status": "failed", "terminal": True},
        }
        store = MemoryStore(states)
        with (
            patch.object(workflow, "queue_freshness_errors", return_value=[]),
            patch.object(workflow, "api_execution_fingerprint", return_value="f" * 64),
            patch.object(
                workflow,
                "current_state_for_item",
                side_effect=lambda _store, item: dict(states[item["key"]]),
            ),
            patch.object(workflow, "resolve_output", side_effect=lambda value: Path(value)),
            patch.object(workflow, "valid_png", side_effect=lambda path: path.name == "done.png"),
            patch.object(workflow, "remote_images_for_redownload", return_value=[]),
            patch.object(workflow, "remote_output_needs_reconciliation", return_value=False),
        ):
            plan = workflow.plan_queue(queue, store, self.config())

        self.assertEqual([item["key"] for _, item in plan.resume_runnable], ["resume"])
        self.assertEqual([item["key"] for _, item in plan.new_runnable], ["new"])
        self.assertEqual(plan.exit_code, 1)

    def test_plan_rejects_selected_key_while_another_remote_item_is_active(self) -> None:
        queue = {"items": [
            {"key": "active", "outputPath": "active.png"},
            {"key": "selected", "outputPath": "selected.png"},
        ]}
        states = {
            "active": {"status": "generating", "backend": "api"},
            "selected": {"status": "pending"},
        }
        with (
            patch.object(workflow, "queue_freshness_errors", return_value=[]),
            patch.object(workflow, "api_execution_fingerprint", return_value="f" * 64),
            patch.object(
                workflow,
                "current_state_for_item",
                side_effect=lambda _store, item: dict(states[item["key"]]),
            ),
            patch.object(workflow, "resolve_output", return_value=Path("unused.png")),
        ):
            with self.assertRaisesRegex(SystemExit, "单项执行不能忽略远端任务"):
                workflow.plan_queue(queue, MemoryStore(states), self.config(only_key="selected"))

    def test_empty_delivery_exits_before_lock_or_remote_work(self) -> None:
        queue = {
            "items": [],
            "emptyDelivery": {"reason": "no_validated_assets"},
        }
        output = io.StringIO()
        with (
            patch.object(workflow, "load_queue", return_value=queue),
            patch.object(workflow, "queue_freshness_errors", return_value=[]),
            patch.object(workflow, "acquire_batch_lock") as acquire_lock,
            redirect_stdout(output),
        ):
            workflow.run_batch(self.config())

        acquire_lock.assert_not_called()
        self.assertEqual(json.loads(output.getvalue())["status"], "empty_delivery")

    def test_remote_progress_detection_only_retains_generating_api_tasks(self) -> None:
        self.assertTrue(workflow.progress_has_remote_tasks(MemoryStore({
            "one": {"backend": "api", "status": "generating"},
        })))
        self.assertFalse(workflow.progress_has_remote_tasks(MemoryStore({
            "one": {"backend": "api", "status": "completed"},
            "two": {"backend": "builtin", "status": "generating"},
        })))


if __name__ == "__main__":
    unittest.main()
