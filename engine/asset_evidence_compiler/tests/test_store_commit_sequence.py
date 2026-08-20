from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

import duckdb

from engine.asset_evidence_compiler.store import EvidenceStore


class StoreCommitSequenceRecoveryTest(unittest.TestCase):
    def test_restart_repairs_sequence_behind_durable_audit_rows(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            store = EvidenceStore(root)
            store.initialize()
            store.connection.execute(
                "INSERT INTO agent_receipts VALUES (?, ?, ?, ?, ?, ?, ?, current_timestamp)",
                [
                    "run", "identity", "RC-0009", "input-sha", "payload-sha",
                    "{}", 81,
                ],
            )
            store.connection.execute(
                "INSERT INTO stage_items VALUES (?, ?, ?, ?, ?, ?, ?)",
                ["run", "identity", "RC-0009", "input-sha", "{}", "COMMITTED", 82],
            )
            # Model a crash whose durable rows outran persisted sequence state.
            store.connection.execute(
                "CREATE OR REPLACE SEQUENCE commit_seq START 43"
            )
            store.close()

            recovered = EvidenceStore(root)
            recovered.initialize()
            self.assertEqual(recovered._durable_commit_seq_max(), 82)
            self.assertEqual(recovered.next_commit_seq(), 83)
            recovered.close()

            # A healthy reopen must not consume an extra value during repair.
            reopened = EvidenceStore(root)
            reopened.initialize()
            self.assertEqual(reopened.next_commit_seq(), 84)
            reopened.close()

    def test_empty_store_initialization_does_not_consume_sequence(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            store = EvidenceStore(root)
            store.initialize()
            sequence = store.connection.execute(
                "SELECT start_value, last_value FROM duckdb_sequences() "
                "WHERE sequence_name = 'commit_seq'"
            ).fetchone()
            self.assertEqual(sequence, (1, None))
            store.close()

            reopened = EvidenceStore(root)
            reopened.initialize()
            self.assertEqual(reopened.next_commit_seq(), 1)
            reopened.close()

    def test_reopen_repairs_when_persisted_next_equals_durable_max(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            store = EvidenceStore(root)
            store.initialize()
            self.assertEqual(store.next_commit_seq(), 1)
            store.connection.execute(
                "CREATE TABLE ahead_audit(event_id VARCHAR, commit_seq BIGINT)"
            )
            # The durable row is one ahead of the last value consumed in this
            # connection.  DuckDB exposes 2 as last_value after a clean reopen,
            # while an uncorrected nextval would also return 2.
            store.connection.execute("INSERT INTO ahead_audit VALUES ('row', 2)")
            store.close()

            reopened = EvidenceStore(root)
            reopened.initialize()
            self.assertEqual(reopened.next_commit_seq(), 3)
            reopened.close()

    def test_legacy_audit_table_is_included_in_durable_maximum(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            database = duckdb.connect(str(root / "evidence.duckdb"))
            database.execute("CREATE SEQUENCE commit_seq START 2")
            database.execute(
                "CREATE TABLE legacy_audit(event_id VARCHAR, commit_seq BIGINT)"
            )
            database.execute("INSERT INTO legacy_audit VALUES ('legacy', 120)")
            database.close()

            store = EvidenceStore(root)
            store.initialize()
            self.assertEqual(store._durable_commit_seq_max(), 120)
            self.assertEqual(store.next_commit_seq(), 121)
            store.close()

    def test_repair_fails_closed_if_a_column_default_depends_on_sequence(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            store = EvidenceStore(Path(temporary))
            store.initialize()
            store.connection.execute(
                """
                CREATE TABLE dependent_audit (
                    generated BIGINT DEFAULT nextval('commit_seq'),
                    commit_seq BIGINT
                )
                """
            )
            store.connection.execute(
                "INSERT INTO dependent_audit(commit_seq) VALUES (20)"
            )
            with self.assertRaisesRegex(
                RuntimeError, "column default dependencies",
            ):
                store._ensure_commit_sequence_ahead_of_durable_rows()
            store.close()


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
