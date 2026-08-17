import errno
import os
import sys
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
LIB = ROOT / "engine" / "scripts" / "lib"
sys.path.insert(0, str(LIB))

from atomic_file_protocol import publish_file_exclusive, replace_with_retry


class AtomicFileProtocolTests(unittest.TestCase):
    def test_windows_exclusive_publication_copies_without_a_hard_link(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "prepared.tmp"
            target = root / "published.json"
            source.write_text("prepared bytes", encoding="utf-8")

            publish_file_exclusive(
                source,
                target,
                platform="nt",
                link_operation=lambda *_args: self.fail("Windows must not hard-link"),
            )

            self.assertEqual("prepared bytes", target.read_text(encoding="utf-8"))
            self.assertEqual("prepared bytes", source.read_text(encoding="utf-8"))
            with self.assertRaises(FileExistsError):
                publish_file_exclusive(source, target, platform="nt")
            self.assertEqual("prepared bytes", target.read_text(encoding="utf-8"))

    def test_transient_access_failures_use_bounded_exponential_backoff(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "source.tmp"
            target = root / "target.json"
            source.write_text("new", encoding="utf-8")
            target.write_text("old", encoding="utf-8")
            attempts = 0
            delays: list[float] = []

            def replace(first, second):
                nonlocal attempts
                attempts += 1
                if attempts <= 2:
                    raise PermissionError(errno.EACCES, "injected sharing violation")
                os.replace(first, second)

            replace_with_retry(
                source,
                target,
                replace_operation=replace,
                delay_operation=delays.append,
            )

            self.assertEqual(3, attempts)
            self.assertEqual([0.025, 0.05], delays)
            self.assertEqual("new", target.read_text(encoding="utf-8"))
            self.assertFalse(source.exists())

    def test_non_access_error_is_not_retried(self):
        attempts = 0
        delays: list[float] = []

        def replace(_source, _target):
            nonlocal attempts
            attempts += 1
            raise FileNotFoundError(errno.ENOENT, "injected missing source")

        with self.assertRaises(FileNotFoundError):
            replace_with_retry(
                "missing.tmp",
                "target.json",
                replace_operation=replace,
                delay_operation=delays.append,
            )

        self.assertEqual(1, attempts)
        self.assertEqual([], delays)

    def test_retry_budget_exhaustion_preserves_the_last_access_error(self):
        attempts = 0
        delays: list[float] = []

        def replace(_source, _target):
            nonlocal attempts
            attempts += 1
            raise PermissionError(errno.EACCES, "persistent sharing violation")

        with self.assertRaisesRegex(PermissionError, "persistent sharing violation"):
            replace_with_retry(
                "source.tmp",
                "target.json",
                replace_operation=replace,
                delay_operation=delays.append,
                max_retries=2,
            )

        self.assertEqual(3, attempts)
        self.assertEqual([0.025, 0.05], delays)


if __name__ == "__main__":
    unittest.main()
