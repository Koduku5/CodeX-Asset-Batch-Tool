import hashlib
import json
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
LIB_DIR = ROOT / "engine" / "scripts" / "lib"
if str(LIB_DIR) not in sys.path:
    sys.path.insert(0, str(LIB_DIR))

import pipeline_transaction_protocol as protocol  # noqa: E402
import pipeline_transaction_guard as transaction_guard  # noqa: E402
from pipeline_lock_protocol import ProtocolError, atomic_write_json, process_metadata  # noqa: E402
from project_storage_layout import (  # noqa: E402
    initialize_empty_project_storage_layout,
    screenplay_storage_paths,
)


def serialized(value: object) -> bytes:
    return (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode("utf-8")


class PipelineTransactionProtocolTests(unittest.TestCase):
    def make_committed(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        cache = Path(temporary.name) / "cache"
        cache.mkdir()
        token = "a" * 32
        stage_relative = Path(".pipeline-transactions") / token
        stage = cache / stage_relative
        stage.mkdir(parents=True)
        before = serialized({"value": "before"})
        after = serialized({"value": "after"})
        (stage / "0000.before").write_bytes(before)
        (stage / "0000.after").write_bytes(after)
        target = cache / "target.json"
        target.write_bytes(after)
        journal = {
            "protocolVersion": protocol.TRANSACTION_PROTOCOL_VERSION,
            "token": token,
            "kind": "test",
            "phase": "committed",
            "createdAt": "2026-08-13T00:00:00Z",
            "updatedAt": "2026-08-13T00:00:00Z",
            **process_metadata(),
            "stageDir": stage_relative.as_posix(),
            "appliedCount": 1,
            "entries": [
                {
                    "target": "target.json",
                    "beforeExists": True,
                    "before": (stage_relative / "0000.before").as_posix(),
                    "beforeSha256": hashlib.sha256(before).hexdigest(),
                    "afterExists": True,
                    "after": (stage_relative / "0000.after").as_posix(),
                    "afterSha256": hashlib.sha256(after).hexdigest(),
                }
            ],
        }
        atomic_write_json(cache / ".pipeline.transaction.json", journal)
        return cache, stage, target

    def test_committed_cleanup_can_resume_after_one_stage_file_was_removed(self):
        cache, stage, target = self.make_committed()
        (stage / "0000.before").unlink()

        self.assertTrue(protocol.recover_pending_transaction(cache))

        self.assertEqual({"value": "after"}, json.loads(target.read_text(encoding="utf-8")))
        self.assertFalse((cache / ".pipeline.transaction.json").exists())
        self.assertFalse((cache / ".pipeline-transactions").exists())

    def test_committed_cleanup_ignores_the_still_alive_owner(self):
        cache, _, _ = self.make_committed()

        self.assertTrue(protocol.recover_pending_transaction(cache))

        self.assertFalse((cache / ".pipeline.transaction.json").exists())

    def test_committed_mismatch_fails_closed_without_rollback(self):
        cache, stage, target = self.make_committed()
        target.write_text('{"value":"unexpected"}\n', encoding="utf-8")

        with self.assertRaisesRegex(ProtocolError, "禁止自动回滚"):
            protocol.recover_pending_transaction(cache)

        self.assertEqual({"value": "unexpected"}, json.loads(target.read_text(encoding="utf-8")))
        self.assertTrue((cache / ".pipeline.transaction.json").exists())
        self.assertTrue(stage.exists())

    def test_committed_cleanup_still_rejects_unknown_stage_entries(self):
        cache, stage, _ = self.make_committed()
        (stage / "unexpected.txt").write_text("do not delete", encoding="utf-8")

        with self.assertRaises(ProtocolError):
            protocol.recover_pending_transaction(cache)

        self.assertTrue((stage / "unexpected.txt").exists())
        self.assertTrue((cache / ".pipeline.transaction.json").exists())

    def test_after_fingerprints_are_verified_before_committed_is_persisted(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        cache = Path(temporary.name) / "cache"
        cache.mkdir()
        target = cache / "target.json"
        target.write_text('{"value":"before"}\n', encoding="utf-8")
        phases = []
        original_write = protocol.atomic_write_json
        original_matches = protocol._target_matches
        reject_next_after = True

        def record_phase(path, value):
            if path.name == ".pipeline.transaction.json":
                phases.append(value["phase"])
            return original_write(path, value)

        def reject_first_after(cache_dir, entry, prefix):
            nonlocal reject_next_after
            if prefix == "after" and reject_next_after:
                reject_next_after = False
                return False
            return original_matches(cache_dir, entry, prefix)

        with patch.object(protocol, "atomic_write_json", record_phase), patch.object(
            protocol, "_target_matches", reject_first_after,
        ):
            with self.assertRaises(ProtocolError):
                protocol.transactional_commit_json(cache, "test", {target: {"value": "after"}})

        self.assertNotIn("committed", phases)
        self.assertEqual({"value": "before"}, json.loads(target.read_text(encoding="utf-8")))

    def test_same_process_can_retry_recovery_after_precommit_cleanup_failure(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        cache = Path(temporary.name) / "cache"
        cache.mkdir()
        target = cache / "target.json"
        target.write_text('{"value":"before"}\n', encoding="utf-8")
        original_replace = protocol._replace_bytes_atomic
        commit_failed = False

        def replace_then_fail(target_path, value, label):
            nonlocal commit_failed
            original_replace(target_path, value, label)
            if label == "commit" and not commit_failed:
                commit_failed = True
                raise OSError("injected commit failure")

        with patch.object(protocol, "_replace_bytes_atomic", replace_then_fail), patch.object(
            protocol, "_cleanup_transaction", side_effect=OSError("injected cleanup failure")
        ):
            with self.assertRaisesRegex(OSError, "injected commit failure"):
                protocol.transactional_commit_json(cache, "self-recovery", {target: {"value": "after"}})

        self.assertEqual({"value": "before"}, json.loads(target.read_text(encoding="utf-8")))
        journal_path = cache / ".pipeline.transaction.json"
        self.assertEqual("rolling_back", json.loads(journal_path.read_text(encoding="utf-8"))["phase"])
        self.assertTrue(protocol.recover_pending_transaction(cache))
        self.assertEqual({"value": "before"}, json.loads(target.read_text(encoding="utf-8")))
        self.assertFalse(journal_path.exists())

    def test_precommit_recovery_still_rejects_a_foreign_live_owner(self):
        cache, stage, target = self.make_committed()
        journal_path = cache / ".pipeline.transaction.json"
        journal = json.loads(journal_path.read_text(encoding="utf-8"))
        journal["phase"] = "committing"
        journal["host"] = f"foreign-{journal['host']}"
        atomic_write_json(journal_path, journal)

        with patch.object(protocol, "_classify_owner", return_value="alive"):
            with self.assertRaises(ProtocolError) as raised:
                protocol.recover_pending_transaction(cache)

        self.assertIn("test", str(raised.exception))
        self.assertEqual({"value": "after"}, json.loads(target.read_text(encoding="utf-8")))
        self.assertTrue(journal_path.exists())
        self.assertTrue(stage.exists())

    def test_precommit_recovery_refuses_to_overwrite_an_unknown_target_state(self):
        cache, stage, target = self.make_committed()
        journal_path = cache / ".pipeline.transaction.json"
        journal = json.loads(journal_path.read_text(encoding="utf-8"))
        journal["phase"] = "committing"
        atomic_write_json(journal_path, journal)
        target.write_text('{"value":"unexpected"}\n', encoding="utf-8")

        with patch.object(protocol, "_classify_owner", return_value="dead"):
            with self.assertRaisesRegex(ProtocolError, "未知状态"):
                protocol.recover_pending_transaction(cache)

        self.assertEqual({"value": "unexpected"}, json.loads(target.read_text(encoding="utf-8")))
        self.assertTrue(journal_path.exists())
        self.assertTrue(stage.exists())

    def test_rollback_rechecks_each_target_after_the_initial_known_state_check(self):
        cache, stage, target = self.make_committed()
        journal_path = cache / ".pipeline.transaction.json"
        journal = json.loads(journal_path.read_text(encoding="utf-8"))
        journal["phase"] = "committing"
        atomic_write_json(journal_path, journal)
        original_matches = protocol._target_matches
        before_checks = 0

        def inject_third_state_between_checks(cache_dir, entry, prefix):
            nonlocal before_checks
            matched = original_matches(cache_dir, entry, prefix)
            if prefix == "before":
                before_checks += 1
                if before_checks == 2:
                    target.write_text('{"value":"third-party"}\n', encoding="utf-8")
            return matched

        with patch.object(protocol, "_classify_owner", return_value="dead"), patch.object(
            protocol, "_target_matches", inject_third_state_between_checks,
        ):
            with self.assertRaisesRegex(ProtocolError, "回滚前已处于未知状态"):
                protocol.recover_pending_transaction(cache)

        self.assertEqual(
            {"value": "third-party"}, json.loads(target.read_text(encoding="utf-8"))
        )
        self.assertEqual(
            "rolling_back", json.loads(journal_path.read_text(encoding="utf-8"))["phase"]
        )
        self.assertTrue(stage.exists())

    def test_commit_rejects_every_transaction_protocol_target_root(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        cache = Path(temporary.name) / "cache"
        cache.mkdir()

        for relative in (
            ".pipeline.transaction.json",
            ".pipeline-transactions/payload.json",
            ".pipeline.transaction.lock",
        ):
            with self.subTest(relative=relative):
                with self.assertRaisesRegex(ProtocolError, "协议状态重叠"):
                    protocol.transactional_commit_json(
                        cache, "reserved-target", {cache / relative: {"unsafe": True}}
                    )
                self.assertFalse((cache / ".pipeline.transaction.json").exists())
                self.assertFalse((cache / ".pipeline.transaction.lock").exists())

    def test_layout_v3_only_reserves_exact_transaction_protocol_paths(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        cache = Path(temporary.name) / "project" / "cache" / "screenplay"
        initialize_empty_project_storage_layout(cache)
        paths = screenplay_storage_paths(cache)
        target = paths.visual_spec_staging / "generation" / "results" / "00000000.json"

        protocol.transactional_commit_json(
            cache, "visual-spec-result", {target: {"ok": True}}
        )
        self.assertEqual({"ok": True}, json.loads(target.read_text(encoding="utf-8")))

        for reserved in (
            paths.transaction_journal,
            paths.transaction_stages / "payload.json",
            paths.transaction_guard,
        ):
            with self.subTest(reserved=reserved):
                with self.assertRaisesRegex(ProtocolError, "协议状态重叠"):
                    protocol.transactional_commit_json(
                        cache, "reserved-target", {reserved: {"unsafe": True}}
                    )

    def test_recovery_rejects_malicious_journal_schema_without_touching_target(self):
        mutations = {
            "invalid-token": lambda journal: journal.update(token="A" * 32),
            "applied-count-overflow": lambda journal: journal.update(appliedCount=2),
            "non-canonical-target": lambda journal: journal["entries"][0].update(
                target="nested\\target.json"
            ),
            "reserved-target": lambda journal: journal["entries"][0].update(
                target=".pipeline.transaction.lock"
            ),
        }
        for label, mutate in mutations.items():
            with self.subTest(label=label):
                cache, stage, target = self.make_committed()
                journal_path = cache / ".pipeline.transaction.json"
                journal = json.loads(journal_path.read_text(encoding="utf-8"))
                mutate(journal)
                atomic_write_json(journal_path, journal)

                with self.assertRaises(ProtocolError):
                    protocol.recover_pending_transaction(cache)

                self.assertEqual(
                    {"value": "after"}, json.loads(target.read_text(encoding="utf-8"))
                )
                self.assertTrue(journal_path.exists())
                self.assertTrue(stage.exists())

    def test_recovery_rejects_reused_snapshot_path(self):
        cache, stage, target = self.make_committed()
        journal_path = cache / ".pipeline.transaction.json"
        journal = json.loads(journal_path.read_text(encoding="utf-8"))
        duplicate = {**journal["entries"][0], "target": "second.json"}
        journal["entries"].append(duplicate)
        journal["appliedCount"] = 2
        atomic_write_json(journal_path, journal)

        with self.assertRaisesRegex(ProtocolError, "重复使用副本路径"):
            protocol.recover_pending_transaction(cache)

        self.assertEqual({"value": "after"}, json.loads(target.read_text(encoding="utf-8")))
        self.assertTrue(journal_path.exists())
        self.assertTrue(stage.exists())

    def test_cleanup_failure_after_durable_commit_does_not_roll_back_or_fail(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        cache = Path(temporary.name) / "cache"
        cache.mkdir()
        target = cache / "target.json"
        target.write_text('{"value":"before"}\n', encoding="utf-8")

        with patch.object(protocol, "_cleanup_transaction", side_effect=OSError("injected cleanup failure")):
            protocol.transactional_commit_json(cache, "test", {target: {"value": "after"}})

        self.assertEqual({"value": "after"}, json.loads(target.read_text(encoding="utf-8")))
        journal = json.loads((cache / ".pipeline.transaction.json").read_text(encoding="utf-8"))
        self.assertEqual("committed", journal["phase"])

    def test_exception_after_committed_write_uses_the_durable_journal_as_success(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        cache = Path(temporary.name) / "cache"
        cache.mkdir()
        target = cache / "target.json"
        target.write_text('{"value":"before"}\n', encoding="utf-8")
        original_write = protocol.atomic_write_json

        def raise_after_committed_write(path, value):
            original_write(path, value)
            if path.name == ".pipeline.transaction.json" and value.get("phase") == "committed":
                raise OSError("injected post-write failure")

        with patch.object(protocol, "atomic_write_json", raise_after_committed_write):
            protocol.transactional_commit_json(cache, "test", {target: {"value": "after"}})

        self.assertEqual({"value": "after"}, json.loads(target.read_text(encoding="utf-8")))
        self.assertFalse((cache / ".pipeline.transaction.json").exists())

    def test_cleanup_refuses_to_remove_a_replacement_journal(self):
        cache, _, _ = self.make_committed()
        journal_path = cache / ".pipeline.transaction.json"
        journal = json.loads(journal_path.read_text(encoding="utf-8"))
        replacement = {**journal, "token": "b" * 32}
        atomic_write_json(journal_path, replacement)

        with self.assertRaisesRegex(ProtocolError, "其他事务替换"):
            protocol._cleanup_transaction(cache, journal)

        self.assertEqual("b" * 32, json.loads(journal_path.read_text(encoding="utf-8"))["token"])

    def test_initial_journal_publication_is_exclusive(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        cache = Path(temporary.name) / "cache"
        cache.mkdir()
        target = cache / "target.json"
        target.write_text('{"value":"before"}\n', encoding="utf-8")
        atomic_write_json(cache / ".pipeline.transaction.json", {"sentinel": True})

        with patch.object(protocol, "_recover_pending_transaction_unlocked", return_value=False):
            with self.assertRaisesRegex(ProtocolError, "禁止覆盖"):
                protocol.transactional_commit_json(cache, "test", {target: {"value": "after"}})

        self.assertEqual({"sentinel": True}, json.loads((cache / ".pipeline.transaction.json").read_text(encoding="utf-8")))

    def test_commit_refuses_a_target_changed_after_snapshot(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        cache = Path(temporary.name) / "cache"
        cache.mkdir()
        target = cache / "target.json"
        target.write_text('{"value":"before"}\n', encoding="utf-8")
        original_publish = protocol._publish_json_exclusive

        def publish_then_change(path, value):
            original_publish(path, value)
            target.write_text('{"value":"third-party"}\n', encoding="utf-8")

        with patch.object(protocol, "_publish_json_exclusive", publish_then_change):
            with self.assertRaisesRegex(ProtocolError, "提交前已发生变化"):
                protocol.transactional_commit_json(cache, "test", {target: {"value": "after"}})

        self.assertEqual({"value": "third-party"}, json.loads(target.read_text(encoding="utf-8")))

    def test_transaction_guard_prevents_old_cleanup_from_crossing_successor_publication(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        cache = Path(temporary.name) / "cache"
        cache.mkdir()
        target = cache / "target.json"
        target.write_text('{"value":"before"}\n', encoding="utf-8")
        first_cleanup = threading.Event()
        release_first = threading.Event()
        second_acquire = threading.Event()
        second_cleanup = threading.Event()
        release_second = threading.Event()
        original_cleanup = protocol._cleanup_transaction
        original_acquire = transaction_guard.acquire_pipeline_lock
        acquire_observed = threading.Event()

        def pause_cleanup(cache_dir, journal):
            if journal.get("phase") == "committed" and journal.get("kind") == "first":
                first_cleanup.set()
                self.assertTrue(release_first.wait(10))
            if journal.get("phase") == "committed" and journal.get("kind") == "second":
                second_cleanup.set()
                self.assertTrue(release_second.wait(10))
            return original_cleanup(cache_dir, journal)

        def observe_acquire(*args, **kwargs):
            if acquire_observed.is_set():
                second_acquire.set()
            return original_acquire(*args, **kwargs)

        with patch.object(protocol, "_cleanup_transaction", pause_cleanup), patch.object(
            transaction_guard, "acquire_pipeline_lock", observe_acquire,
        ), ThreadPoolExecutor(max_workers=2) as executor:
            first = executor.submit(
                protocol.transactional_commit_json,
                cache,
                "first",
                {target: {"value": "first"}},
            )
            self.assertTrue(first_cleanup.wait(10))
            acquire_observed.set()
            second = executor.submit(
                protocol.transactional_commit_json,
                cache,
                "second",
                {target: {"value": "second"}},
            )
            self.assertTrue(second_acquire.wait(10))
            self.assertFalse(second_cleanup.is_set())
            self.assertEqual(
                "first",
                json.loads((cache / ".pipeline.transaction.json").read_text(encoding="utf-8"))["kind"],
            )

            release_first.set()
            self.assertTrue(second_cleanup.wait(10))
            first.result(timeout=10)
            self.assertEqual(
                "second",
                json.loads((cache / ".pipeline.transaction.json").read_text(encoding="utf-8"))["kind"],
            )
            release_second.set()
            second.result(timeout=10)

        self.assertEqual({"value": "second"}, json.loads(target.read_text(encoding="utf-8")))
        self.assertFalse((cache / ".pipeline.transaction.json").exists())
        self.assertFalse((cache / ".pipeline.transaction.lock").exists())

    def test_transient_guard_release_failure_is_retried_and_next_transaction_continues(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        cache = Path(temporary.name) / "cache"
        cache.mkdir()
        target = cache / "target.json"
        target.write_text('{"value":"before"}\n', encoding="utf-8")

        original_release = transaction_guard.release_pipeline_lock
        attempts = 0

        def fail_first_release_round(*args, **kwargs):
            nonlocal attempts
            attempts += 1
            if attempts <= 3:
                raise OSError("injected guard release failure")
            return original_release(*args, **kwargs)

        with patch.object(transaction_guard, "release_pipeline_lock", fail_first_release_round):
            protocol.transactional_commit_json(cache, "first", {target: {"value": "first"}})
            evidence = protocol.transaction_guard_release_evidence(cache)
            self.assertEqual("PIPELINE_TRANSACTION_GUARD_RELEASE_PENDING", evidence["code"])
            self.assertEqual(3, evidence["attempts"])
            self.assertNotIn("token", evidence)
            protocol.transactional_commit_json(cache, "second", {target: {"value": "second"}})

        self.assertEqual(5, attempts)
        self.assertIsNone(protocol.transaction_guard_release_evidence(cache))
        self.assertFalse((cache / ".pipeline.transaction.lock").exists())
        self.assertEqual({"value": "second"}, json.loads(target.read_text(encoding="utf-8")))
        self.assertFalse((cache / ".pipeline.transaction.json").exists())

    def test_retained_mutation_cleanup_refuses_replacement_token(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        cache = Path(temporary.name) / "cache"
        cache.mkdir()
        target = cache / "target.json"
        target.write_text('{"value":"before"}\n', encoding="utf-8")
        mutation_path = cache / ".pipeline.mutation.lock"
        original_release = transaction_guard.release_pipeline_lock
        attempts = 0
        captured = None

        def leave_mutation_guard(*args, **kwargs):
            nonlocal attempts, captured
            attempts += 1
            guard = json.loads(
                (cache / ".pipeline.transaction.lock").read_text(encoding="utf-8")
            )
            original_release(*args, **kwargs)
            if attempts == 1:
                captured = {
                    "protocolVersion": 2,
                    "kind": "lock_mutation",
                    "key": ".pipeline.transaction.lock",
                    "leaseMode": "transient",
                    "processId": guard["processId"],
                    "processStartTime": guard["processStartTime"],
                    "host": guard["host"],
                    "token": "captured-mutation-token",
                }
                atomic_write_json(mutation_path, captured)
                raise OSError("injected mutation guard release failure")

        with patch.object(transaction_guard, "release_pipeline_lock", leave_mutation_guard):
            protocol.transactional_commit_json(cache, "test", {target: {"value": "after"}})

        self.assertEqual(1, attempts)
        self.assertFalse(mutation_path.exists())
        atomic_write_json(mutation_path, {**captured, "token": "replacement-mutation-token"})
        guard = {**captured, "mutationToken": "captured-mutation-token"}
        with self.assertRaisesRegex(ProtocolError, "已被替换"):
            transaction_guard._clean_captured_mutation_lock(cache, guard)
        self.assertEqual(
            "replacement-mutation-token",
            json.loads(mutation_path.read_text(encoding="utf-8"))["token"],
        )

    def test_transaction_refuses_orphaned_pre_journal_stage_content(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        cache = Path(temporary.name) / "cache"
        stage_root = cache / ".pipeline-transactions"
        stage_root.mkdir(parents=True)
        orphan = stage_root / "orphan.bin"
        orphan.write_bytes(b"orphan")

        with self.assertRaisesRegex(ProtocolError, "孤立内容"):
            protocol.transactional_commit_json(
                cache, "orphan-stage", {cache / "queue.json": {}}
            )

        self.assertEqual(b"orphan", orphan.read_bytes())


if __name__ == "__main__":
    unittest.main()
