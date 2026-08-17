import json
import os
import sys
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
LIB = ROOT / "engine" / "scripts" / "lib"
sys.path.insert(0, str(LIB))

import pipeline_lock_protocol as protocol


class PipelineLockMutationGuardTests(unittest.TestCase):
    def assert_guard_clean(self, cache: Path) -> None:
        self.assertFalse((cache / ".pipeline.mutation.lock").exists())
        candidates = [entry.name for entry in cache.iterdir() if ".publish-" in entry.name]
        self.assertEqual([], candidates)

    def write_execution_lock(
        self,
        cache: Path,
        execution_id: str,
        *,
        owner: str = "pipeline",
        phase: str = "operation",
        action: str = "test",
    ) -> None:
        cache.mkdir(parents=True, exist_ok=True)
        protocol.atomic_write_json(cache / ".pipeline.execution.lock", {
            "protocolVersion": 2,
            "kind": "project_execution",
            "executionVersion": 1,
            "executionId": execution_id,
            "key": execution_id,
            "owner": owner,
            "phase": phase,
            "action": action,
        })

    def test_exclusive_publish_failure_before_link_leaves_no_target_or_candidate(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "cache"
            target = cache / ".pipeline.lock"

            def fail_before_publish(_candidate: Path, _target: Path) -> None:
                raise RuntimeError("injected before publish")

            with self.assertRaisesRegex(RuntimeError, "injected before publish"):
                protocol._publish_json_exclusive(
                    target,
                    {"owner": "candidate"},
                    before_publish=fail_before_publish,
                )
            self.assertFalse(target.exists())
            self.assert_guard_clean(cache)

    def test_exclusive_publish_never_overwrites_existing_target(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "cache"
            cache.mkdir()
            target = cache / ".pipeline.lock"
            original = '{"owner":"original"}\n'
            target.write_text(original, encoding="utf-8")
            with self.assertRaises(FileExistsError):
                protocol._publish_json_exclusive(target, {"owner": "replacement"})
            self.assertEqual(original, target.read_text(encoding="utf-8"))
            self.assert_guard_clean(cache)

    def test_two_concurrent_exclusive_publishers_have_one_winner(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "cache"
            target = cache / ".pipeline.lock"
            ready = threading.Barrier(3)

            def publish(owner: str) -> str:
                ready.wait(timeout=2)
                protocol._publish_json_exclusive(target, {"owner": owner})
                return owner

            with ThreadPoolExecutor(max_workers=2) as executor:
                futures = [executor.submit(publish, owner) for owner in ("first", "second")]
                ready.wait(timeout=2)
                outcomes = []
                for future in futures:
                    try:
                        outcomes.append(future.result(timeout=3))
                    except FileExistsError:
                        outcomes.append(None)
            self.assertEqual(1, len([outcome for outcome in outcomes if outcome is not None]))
            self.assertIn(protocol.read_json(target)["owner"], {"first", "second"})
            self.assert_guard_clean(cache)

    def test_normal_target_and_guard_publish_leave_no_candidates(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "cache"
            lock = protocol.acquire_pipeline_lock(cache, "test", "exclusive-publish")
            self.assertEqual(lock["token"], protocol.read_json(cache / ".pipeline.lock")["token"])
            self.assert_guard_clean(cache)
            protocol.release_pipeline_lock(cache, lock)
            self.assert_guard_clean(cache)

    def test_concurrent_acquire_has_one_winner_and_cleans_guard(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "cache"
            ready = threading.Barrier(3)

            def contend(key: str):
                ready.wait(timeout=2)
                try:
                    return protocol.acquire_pipeline_lock(cache, "test", key)
                except protocol.ProtocolError:
                    return None

            with ThreadPoolExecutor(max_workers=2) as executor:
                futures = [executor.submit(contend, key) for key in ("first", "second")]
                ready.wait(timeout=2)
                results = [future.result(timeout=3) for future in futures]

            winners = [result for result in results if result is not None]
            self.assertEqual(1, len(winners))
            self.assertTrue((cache / ".pipeline.lock").is_file())
            self.assert_guard_clean(cache)

            protocol.release_pipeline_lock(cache, winners[0])
            self.assertFalse((cache / ".pipeline.lock").exists())
            self.assert_guard_clean(cache)

    def test_release_and_acquire_are_serialized_by_guard(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "cache"
            original = protocol.acquire_pipeline_lock(cache, "test", "original")
            release_entered = threading.Event()
            allow_release = threading.Event()
            acquire_started = threading.Event()
            release_uncoordinated = protocol._release_pipeline_lock_uncoordinated

            def delayed_release(cache_dir, expected, *, lock_name=".pipeline.lock"):
                if lock_name == ".pipeline.lock":
                    release_entered.set()
                    if not allow_release.wait(timeout=2):
                        raise TimeoutError("test release gate timed out")
                return release_uncoordinated(cache_dir, expected, lock_name=lock_name)

            def acquire_replacement():
                acquire_started.set()
                return protocol.acquire_pipeline_lock(cache, "test", "replacement")

            with patch.object(protocol, "_release_pipeline_lock_uncoordinated", delayed_release):
                with ThreadPoolExecutor(max_workers=2) as executor:
                    release_future = executor.submit(protocol.release_pipeline_lock, cache, original)
                    self.assertTrue(release_entered.wait(timeout=2))
                    acquire_future = executor.submit(acquire_replacement)
                    self.assertTrue(acquire_started.wait(timeout=2))
                    try:
                        time.sleep(0.05)
                        self.assertFalse(acquire_future.done())
                    finally:
                        allow_release.set()
                    release_future.result(timeout=2)
                    replacement = acquire_future.result(timeout=2)

            self.assertEqual("replacement", replacement["key"])
            self.assert_guard_clean(cache)
            protocol.release_pipeline_lock(cache, replacement)
            self.assert_guard_clean(cache)

    def test_release_retries_a_transient_windows_sharing_violation(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "cache"
            lock = protocol.acquire_pipeline_lock(cache, "test", "transient-release")
            original_unlink = Path.unlink
            attempts = 0

            def transient_unlink(target: Path, *args, **kwargs):
                nonlocal attempts
                if target.name == ".pipeline.lock" and attempts < 2:
                    attempts += 1
                    raise PermissionError("injected sharing violation")
                return original_unlink(target, *args, **kwargs)

            with patch.object(Path, "unlink", transient_unlink):
                protocol.release_pipeline_lock(cache, lock)

            self.assertEqual(2, attempts)
            self.assertFalse((cache / ".pipeline.lock").exists())
            self.assert_guard_clean(cache)

    def test_release_retry_refuses_a_replaced_lock(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "cache"
            lock = protocol.acquire_pipeline_lock(cache, "test", "original-release")
            lock_path = cache / ".pipeline.lock"
            original_unlink = Path.unlink
            injected = False

            def replace_before_retry(target: Path, *args, **kwargs):
                nonlocal injected
                if target == lock_path and not injected:
                    injected = True
                    replacement = {**lock, "key": "replacement", "token": "replacement-token"}
                    target.write_text(f"{json.dumps(replacement)}\n", encoding="utf-8")
                    raise PermissionError("injected sharing violation")
                return original_unlink(target, *args, **kwargs)

            with patch.object(Path, "unlink", replace_before_retry):
                with self.assertRaisesRegex(protocol.ProtocolError, "释放重试期间发生变化"):
                    protocol.release_pipeline_lock(cache, lock)

            self.assertEqual("replacement-token", protocol.read_json(lock_path)["token"])
            self.assert_guard_clean(cache)

    def test_dead_mutation_guard_is_recovered(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "cache"
            cache.mkdir()
            guard_path = cache / ".pipeline.mutation.lock"
            metadata = protocol.process_metadata()
            metadata["processId"] = 2_147_483_647
            guard = {
                "protocolVersion": protocol.LOCK_PROTOCOL_VERSION,
                "kind": "lock_mutation",
                "key": ".pipeline.lock",
                "leaseMode": "transient",
                "token": "stale-guard",
                "createdAt": "2000-01-01T00:00:00Z",
                "updatedAt": "2000-01-01T00:00:00Z",
                **metadata,
            }
            guard_path.write_text(f"{json.dumps(guard)}\n", encoding="utf-8")

            lock = protocol.acquire_pipeline_lock(cache, "test", "recovered")

            self.assertEqual("recovered", lock["key"])
            self.assert_guard_clean(cache)
            protocol.release_pipeline_lock(cache, lock)
            self.assert_guard_clean(cache)

    def test_no_outer_execution_keeps_legacy_lock_shape(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "cache"
            execution_id = f"execution-{'a' * 32}"
            with patch.dict(os.environ, {"KA_PROJECT_EXECUTION_ID": execution_id}):
                lock = protocol.acquire_pipeline_lock_with_metadata(
                    cache,
                    "legacy",
                    "plain",
                    {"custom": "value"},
                )
                self.assertNotIn("executionId", lock)
                self.assertEqual("value", lock["custom"])
                protocol.release_pipeline_lock(cache, lock)
            self.assert_guard_clean(cache)

    def test_outer_execution_rejects_missing_or_wrong_environment_before_write(self):
        for value in ("", f"execution-{'b' * 32}"):
            with self.subTest(environment=value), tempfile.TemporaryDirectory() as directory:
                cache = Path(directory) / "cache"
                expected_id = f"execution-{'a' * 32}"
                self.write_execution_lock(cache, expected_id)
                with patch.dict(os.environ, {"KA_PROJECT_EXECUTION_ID": value}):
                    with self.assertRaises(protocol.ProtocolError):
                        protocol.acquire_pipeline_lock(cache, "test", "blocked")
                self.assertFalse((cache / ".pipeline.lock").exists())
                self.assert_guard_clean(cache)

    def test_matching_outer_execution_is_persisted_and_metadata_is_controlled(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "cache"
            execution_id = f"execution-{'c' * 32}"
            self.write_execution_lock(cache, execution_id)
            with patch.dict(os.environ, {"KA_PROJECT_EXECUTION_ID": execution_id}):
                lock = protocol.acquire_pipeline_lock_with_metadata(
                    cache,
                    "test",
                    "bound",
                    {"operation": "verify"},
                )
                saved = protocol.read_json(cache / ".pipeline.lock")
                self.assertEqual(execution_id, lock["executionId"])
                self.assertEqual(execution_id, saved["executionId"])
                self.assertEqual("verify", saved["operation"])
                protocol.release_pipeline_lock(cache, lock)
            with self.assertRaises(protocol.ProtocolError):
                protocol.acquire_pipeline_lock_with_metadata(
                    cache,
                    "test",
                    "forged",
                    {"token": "caller-controlled"},
                )
            self.assert_guard_clean(cache)

    def test_rotate_and_release_use_execution_bound_cas(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "cache"
            execution_id = f"execution-{'d' * 32}"
            self.write_execution_lock(cache, execution_id)
            with patch.dict(os.environ, {"KA_PROJECT_EXECUTION_ID": execution_id}):
                original = protocol.acquire_pipeline_lock(cache, "test", "cas")
                rotated = protocol.rotate_pipeline_lock(
                    cache,
                    {"kind": "test", "key": "cas", "token": original["token"]},
                    {"heartbeat": 1},
                )
                self.assertNotEqual(original["token"], rotated["token"])
                self.assertEqual(1, rotated["heartbeat"])
                with self.assertRaises(protocol.ProtocolError):
                    protocol.rotate_pipeline_lock(cache, original)
                with self.assertRaises(protocol.ProtocolError):
                    protocol.release_pipeline_lock(cache, original)
                protocol.release_pipeline_lock(cache, rotated)
            self.assert_guard_clean(cache)

    def test_api_batch_adopt_is_named_exact_and_rejects_generic_bypass(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "cache"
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
            execution_id = f"execution-{'e' * 32}"
            self.write_execution_lock(
                cache,
                execution_id,
                owner="pipeline",
                phase="generation",
                action="desktop-api-batch:generate",
            )
            expected = {
                "kind": "image_generation_batch",
                "key": "api_batch",
                "operation": "generate",
                "inputFingerprint": "queue-fingerprint",
                "targetKey": "角色:A",
                "token": legacy["token"],
            }
            with patch.dict(os.environ, {"KA_PROJECT_EXECUTION_ID": execution_id}):
                with self.assertRaises(protocol.ProtocolError):
                    protocol.rotate_pipeline_lock(cache, legacy)
                with self.assertRaises(protocol.ProtocolError):
                    protocol.adopt_api_batch_pipeline_lock(cache, expected, {})
                self.write_execution_lock(
                    cache,
                    execution_id,
                    owner="server-operation",
                    phase="generation",
                    action="desktop-api-batch:generate",
                )
                with self.assertRaises(protocol.ProtocolError):
                    protocol.adopt_api_batch_pipeline_lock(
                        cache,
                        {**expected, "inputFingerprint": "wrong"},
                        {},
                    )
                adopted = protocol.adopt_api_batch_pipeline_lock(
                    cache,
                    expected,
                    {"resumedAt": "2026-08-10T00:00:00Z"},
                )
                self.assertNotEqual(legacy["token"], adopted["token"])
                self.assertEqual(execution_id, adopted["executionId"])
                with self.assertRaises(protocol.ProtocolError):
                    protocol.release_pipeline_lock(cache, legacy)
                protocol.release_pipeline_lock(cache, adopted)
            self.assert_guard_clean(cache)

    def test_partial_mutation_guard_is_busy_but_corrupt_target_fails_closed(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "cache"
            cache.mkdir()
            guard_path = cache / ".pipeline.mutation.lock"
            guard_path.write_bytes(b"")

            def finish_partial_guard():
                time.sleep(0.05)
                guard_path.unlink()

            writer = threading.Thread(target=finish_partial_guard)
            writer.start()
            lock = protocol.acquire_pipeline_lock(cache, "test", "after-partial")
            writer.join(timeout=2)
            protocol.release_pipeline_lock(cache, lock)
            self.assert_guard_clean(cache)

            (cache / ".pipeline.lock").write_bytes(b"")
            with self.assertRaises(protocol.ProtocolError):
                protocol.acquire_pipeline_lock(cache, "test", "corrupt-target")
            self.assertTrue((cache / ".pipeline.lock").exists())
            self.assert_guard_clean(cache)

    def test_partial_mutation_guard_timeout_fails_closed(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "cache"
            cache.mkdir()
            guard_path = cache / ".pipeline.mutation.lock"
            guard_path.write_bytes(b"")
            with patch.object(protocol, "_MUTATION_GUARD_TIMEOUT_SECONDS", 0.03):
                with self.assertRaises(protocol.ProtocolError):
                    protocol.acquire_pipeline_lock(cache, "test", "blocked")
            self.assertTrue(guard_path.exists())
            self.assertFalse((cache / ".pipeline.lock").exists())


if __name__ == "__main__":
    unittest.main()
