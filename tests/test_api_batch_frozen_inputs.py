from __future__ import annotations

import hashlib
import io
import json
import sys
import subprocess
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "engine/scripts/lib"))
import api_batch.batch_workflow as workflow
from api_batch.queue_freshness import production_publication_errors, queue_freshness_errors
from api_batch.remote_client import SubmissionsStopped


class Store:
    def __init__(self, *args, **kwargs):
        self.states = {}

    def snapshot(self):
        return {"items": self.states}

    def get(self, key):
        return self.states.get(key, {})

    def set_batch_configuration(self, queue):
        pass


class ApiBatchFrozenInputTest(unittest.TestCase):
    def exercise(self, *, resume=False, changed_before_start=False, change_reference=False):
        with tempfile.TemporaryDirectory(prefix="api-frozen-input-") as directory:
            root = Path(directory)
            cache = root / "cache"
            cache.mkdir()
            formal = cache / "正式资产.json"
            formal.write_text('{"notes":"old"}', encoding="utf-8")
            queue = {"version": 4, "operation": "generate",
                     "eligibilityFingerprint": "formal:" + hashlib.sha256(formal.read_bytes()).hexdigest(),
                     "items": [{"key": f"角色:CHAR-00{i}-EP1-S01", "outputPath": f"{i}.png",
                                "prompt": f"old-request-{i}", "inputFingerprint": str(i) * 64}
                               for i in (1, 2)]}
            config = workflow.BatchWorkflowConfig(progress_path=root / "progress.json",
                generation_started_path=root / "generation-started.json", progress_version=3,
                directory_redraw_mode=False, only_key="", base_url="https://example.invalid",
                project_id="project", model_id="explicit-model", aspect_ratio="1:1", image_size="1K",
                max_image_attempts=2)
            reads = []
            calls = []
            def freshness(value, *, check_production_source=True):
                reads.append(check_production_source)
                return queue_freshness_errors(value, cache_dir=cache, skill_root=root,
                    directory_redraw_mode=False, directory_redraw_source_root=None,
                    directory_redraw_output_root=None, image_sheet_order=("角色", "生物", "群演", "场景", "道具"),
                    check_production_source=check_production_source)

            def execute(jobs, auth, references, store, gate):
                results = []
                for _, item in jobs:
                    gate.submit(lambda: calls.append({"prompt": item["prompt"],
                        "inputFingerprint": item["inputFingerprint"], "modelId": config.model_id}))
                    results.append({"status": "completed"})
                    # This is a real formal publication between successive POST
                    # admissions. The admitted queue remains the same object.
                    formal.write_text('{"notes":"new"}', encoding="utf-8")
                    if change_reference:
                        item["formalReference"] = {"visualId": "missing"}
                return results, False, 0

            if changed_before_start:
                formal.write_text('{"notes":"new"}', encoding="utf-8")
            lock = {"resumedAt": "2026-09-08T00:00:00Z"} if resume else {}
            with (patch.object(workflow, "load_queue", return_value=queue),
                  patch.object(workflow, "acquire_batch_lock", return_value=lock),
                  patch.object(workflow, "release_batch_lock"),
                  patch.object(workflow, "retain_batch_lock"),
                  patch.object(workflow, "progress_has_remote_tasks", return_value=False),
                  patch.object(workflow, "ProgressStore", Store),
                  patch.object(workflow, "queue_freshness_errors", side_effect=freshness),
                  patch.object(workflow, "api_execution_fingerprint", return_value="f" * 64),
                  patch.object(workflow, "resolve_output", side_effect=lambda x: root / x),
                  patch.object(workflow, "remote_images_for_redownload", return_value=[]),
                  patch.object(workflow, "remote_output_needs_reconciliation", return_value=False),
                  patch.object(workflow, "AuthSession", return_value=object()),
                  patch.object(workflow, "upload_references", return_value={}),
                  patch.object(workflow, "execute_jobs", side_effect=execute),
                  patch.object(workflow, "sync_canvas", return_value=({"nodes": 2, "edges": 0}, "")),
                  redirect_stdout(io.StringIO())):
                if changed_before_start and not resume:
                    with self.assertRaisesRegex(SystemExit, "出图队列已失效"):
                        workflow.run_batch(config)
                    self.assertEqual(calls, [])
                elif change_reference:
                    with self.assertRaises(SubmissionsStopped):
                        workflow.run_batch(config)
                    self.assertEqual(len(calls), 1)
                else:
                    workflow.run_batch(config)
                    self.assertEqual([call["prompt"] for call in calls], ["old-request-1", "old-request-2"])
                    self.assertEqual([call["inputFingerprint"] for call in calls], ["1" * 64, "2" * 64])
                    self.assertTrue(all(call["modelId"] == "explicit-model" for call in calls))
                    self.assertEqual(reads, [not resume, False, False])

    def test_started_batch_keeps_original_requests_when_formal_changes_between_submissions(self):
        self.exercise()

    def test_new_start_rejects_a_queue_from_an_old_formal_publication(self):
        self.exercise(changed_before_start=True)

    def test_an_exact_adopted_durable_run_continues_its_original_requests_after_restart(self):
        self.exercise(resume=True, changed_before_start=True)

    def test_frozen_production_does_not_disable_reference_integrity_checks(self):
        self.exercise(change_reference=True)

    def test_publication_guard_reads_the_actual_node_written_state_and_checks_its_hash(self):
        with tempfile.TemporaryDirectory(prefix="api-publication-guard-") as directory:
            root = Path(directory)
            module = (ROOT / "src/server/production-workbench-storage.mjs").as_uri()
            script = f'import {{writeProductionContent}} from {json.dumps(module)};' + '''
await writeProductionContent(process.argv[1], {version:1,authority:'screenplay:test',notes:{},operations:{},
generations:[],world:{genre:'校园',text:'核对后的世界观😀'},lock:{state:process.argv[2],operationId:'lock'}});
'''
            for state in ("publishing", "failed", "published"):
                subprocess.run(["node", "--input-type=module", "-e", script, str(root), state], check=True,
                               capture_output=True)
                errors = production_publication_errors(root)
                if state == "published":
                    self.assertEqual(errors, [])
                else:
                    self.assertEqual(len(errors), 1)
                    self.assertIn("资产表发布尚未完成", errors[0])


if __name__ == "__main__":
    unittest.main()
