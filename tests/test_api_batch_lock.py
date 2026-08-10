import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
LIB = ROOT / "engine" / "scripts" / "lib"
sys.path.insert(0, str(LIB))

from api_batch import batch_lock
import pipeline_lock_protocol as protocol


class ApiBatchLockTests(unittest.TestCase):
    def configure(self, cache: Path, *, resume: bool) -> None:
        batch_lock.configure_batch_lock(
            cache_dir=cache,
            guard_path=cache / ".pipeline.api.guard",
            lock_path=cache / ".pipeline.lock",
            directory_redraw_mode=False,
            only_key="角色:A",
            resume=resume,
            process_start_time="2000-01-01T00:00:00Z",
            process_host="legacy-host",
            base_url="https://api.example.test",
            project_id="project",
            model_id="model",
            default_aspect_ratio="1:1",
            default_image_size="1K",
        )

    def write_execution_lock(
        self,
        cache: Path,
        execution_id: str,
        *,
        owner: str = "server-operation",
        action: str = "desktop-api-batch:generate",
    ) -> None:
        cache.mkdir(parents=True, exist_ok=True)
        protocol.atomic_write_json(cache / ".pipeline.execution.lock", {
            "protocolVersion": 2,
            "kind": "project_execution",
            "executionVersion": 1,
            "executionId": execution_id,
            "key": execution_id,
            "owner": owner,
            "phase": "generation",
            "action": action,
        })

    def acquire(self, queue: dict):
        with (
            patch.object(batch_lock, "queue_execution_fingerprint", return_value="queue-fingerprint"),
            patch.object(batch_lock, "queue_operation", return_value="generate"),
        ):
            return batch_lock.acquire_batch_lock(queue)

    def assert_mutation_guard_clean(self, cache: Path) -> None:
        self.assertFalse((cache / ".pipeline.mutation.lock").exists())

    def test_fresh_batch_binds_execution_and_release_uses_shared_protocol(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "cache"
            self.configure(cache, resume=False)
            execution_id = f"execution-{'1' * 32}"
            self.write_execution_lock(cache, execution_id)
            with patch.dict(os.environ, {"KA_PROJECT_EXECUTION_ID": execution_id}):
                lock = self.acquire({})
                saved = protocol.read_json(cache / ".pipeline.lock")
                self.assertEqual(execution_id, lock.get("executionId"))
                self.assertEqual(execution_id, saved["executionId"])
                self.assertEqual("image_generation_batch", saved["kind"])
                batch_lock.release_batch_lock(lock)
            self.assertTrue(lock.handle.closed)
            self.assertFalse((cache / ".pipeline.lock").exists())
            self.assert_mutation_guard_clean(cache)

    def test_outer_execution_with_wrong_environment_rejects_and_closes_api_guard(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "cache"
            self.configure(cache, resume=False)
            execution_id = f"execution-{'2' * 32}"
            self.write_execution_lock(cache, execution_id)
            with patch.dict(os.environ, {"KA_PROJECT_EXECUTION_ID": ""}):
                with self.assertRaises(SystemExit):
                    self.acquire({})
            self.assertFalse((cache / ".pipeline.lock").exists())
            self.assert_mutation_guard_clean(cache)
            handle = batch_lock.acquire_guard_handle()
            batch_lock.unlock_file_handle(handle)
            handle.close()

    def test_resume_requires_exact_identity_and_rotates_token(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "cache"
            self.configure(cache, resume=True)
            legacy = protocol.acquire_pipeline_lock_with_metadata(
                cache,
                "image_generation_batch",
                "api_batch",
                {
                    "operation": "generate",
                    "inputFingerprint": "queue-fingerprint",
                    "targetKey": "角色:A",
                },
                lease_mode="durable",
            )
            execution_id = f"execution-{'3' * 32}"
            self.write_execution_lock(cache, execution_id)
            with patch.dict(os.environ, {"KA_PROJECT_EXECUTION_ID": execution_id}):
                with patch.object(
                    batch_lock,
                    "queue_execution_fingerprint",
                    return_value="wrong-fingerprint",
                ), patch.object(batch_lock, "queue_operation", return_value="generate"):
                    with self.assertRaises(SystemExit):
                        batch_lock.acquire_batch_lock({})
                unchanged = protocol.read_json(cache / ".pipeline.lock")
                self.assertEqual(legacy["token"], unchanged["token"])

                lock = self.acquire({})
                self.assertNotEqual(legacy["token"], lock.get("token"))
                self.assertEqual(execution_id, lock.get("executionId"))
                with self.assertRaises(protocol.ProtocolError):
                    protocol.release_pipeline_lock(cache, legacy)
                batch_lock.release_batch_lock(lock)
            self.assertTrue(lock.handle.closed)
            self.assert_mutation_guard_clean(cache)

    def test_legacy_resume_without_outer_uses_exact_cas_and_new_token(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "cache"
            self.configure(cache, resume=True)
            legacy = protocol.acquire_pipeline_lock_with_metadata(
                cache,
                "image_generation_batch",
                "api_batch",
                {
                    "operation": "generate",
                    "inputFingerprint": "queue-fingerprint",
                    "targetKey": "角色:A",
                },
                lease_mode="durable",
            )
            with patch.dict(os.environ, {"KA_PROJECT_EXECUTION_ID": ""}):
                lock = self.acquire({})
                self.assertNotEqual(legacy["token"], lock.get("token"))
                self.assertNotIn("executionId", lock.payload)
                batch_lock.release_batch_lock(lock)
            self.assert_mutation_guard_clean(cache)

    def test_bound_lock_cannot_fall_back_to_legacy_adopt_without_outer(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "cache"
            self.configure(cache, resume=True)
            execution_id = f"execution-{'6' * 32}"
            self.write_execution_lock(cache, execution_id)
            with patch.dict(os.environ, {"KA_PROJECT_EXECUTION_ID": execution_id}):
                bound = protocol.acquire_pipeline_lock_with_metadata(
                    cache,
                    "image_generation_batch",
                    "api_batch",
                    {
                        "operation": "generate",
                        "inputFingerprint": "queue-fingerprint",
                        "targetKey": "角色:A",
                    },
                    lease_mode="durable",
                )
                (cache / ".pipeline.execution.lock").unlink()
                with self.assertRaises(SystemExit):
                    self.acquire({})
                with self.assertRaises(protocol.ProtocolError):
                    protocol.rotate_pipeline_lock(cache, bound)
                with self.assertRaises(protocol.ProtocolError):
                    protocol.release_pipeline_lock(cache, bound)
                self.assertEqual(bound["token"], protocol.read_json(
                    cache / ".pipeline.lock"
                )["token"])
                self.write_execution_lock(cache, execution_id)
                protocol.release_pipeline_lock(cache, bound)
            self.assert_mutation_guard_clean(cache)

    def test_legacy_adopt_rejects_mismatched_outer_environment(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "cache"
            self.configure(cache, resume=True)
            legacy = protocol.acquire_pipeline_lock_with_metadata(
                cache,
                "image_generation_batch",
                "api_batch",
                {
                    "operation": "generate",
                    "inputFingerprint": "queue-fingerprint",
                    "targetKey": "角色:A",
                },
                lease_mode="durable",
            )
            execution_id = f"execution-{'7' * 32}"
            self.write_execution_lock(cache, execution_id)
            with patch.dict(os.environ, {"KA_PROJECT_EXECUTION_ID": f"execution-{'8' * 32}"}):
                with self.assertRaises(SystemExit):
                    self.acquire({})
            self.assertEqual(legacy["token"], protocol.read_json(
                cache / ".pipeline.lock"
            )["token"])
            (cache / ".pipeline.execution.lock").unlink()
            protocol.release_pipeline_lock(cache, legacy)
            self.assert_mutation_guard_clean(cache)

    def test_retain_rotates_token_and_stale_cas_cannot_overwrite(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "cache"
            self.configure(cache, resume=False)
            execution_id = f"execution-{'4' * 32}"
            self.write_execution_lock(cache, execution_id)
            with patch.dict(os.environ, {"KA_PROJECT_EXECUTION_ID": execution_id}):
                lock = self.acquire({})
                original_token = lock.get("token")
                batch_lock.retain_batch_lock(lock)
                self.assertNotEqual(original_token, lock.get("token"))
                self.assertEqual(lock.get("token"), protocol.read_json(
                    cache / ".pipeline.lock"
                )["token"])
                protocol.release_pipeline_lock(cache, lock.payload)
            self.assertTrue(lock.handle.closed)
            self.assert_mutation_guard_clean(cache)

    def test_retain_rejects_a_concurrent_token_rotation(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "cache"
            self.configure(cache, resume=False)
            execution_id = f"execution-{'5' * 32}"
            self.write_execution_lock(cache, execution_id)
            with patch.dict(os.environ, {"KA_PROJECT_EXECUTION_ID": execution_id}):
                lock = self.acquire({})
                replacement = protocol.rotate_pipeline_lock(cache, lock.payload)
                with self.assertRaises(RuntimeError):
                    batch_lock.retain_batch_lock(lock)
                self.assertEqual(replacement["token"], protocol.read_json(
                    cache / ".pipeline.lock"
                )["token"])
                protocol.release_pipeline_lock(cache, replacement)
            self.assertTrue(lock.handle.closed)
            self.assert_mutation_guard_clean(cache)


if __name__ == "__main__":
    unittest.main()
