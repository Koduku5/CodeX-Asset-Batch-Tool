from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from engine.asset_evidence_compiler.store import EvidenceStore


class FtsOutboxTest(unittest.TestCase):
    def test_restart_reconciles_duckdb_commit_that_precedes_fts_commit(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            store = EvidenceStore(root)
            store.initialize()
            connection = store.connection
            connection.execute("BEGIN TRANSACTION")
            connection.execute(
                "INSERT INTO blocks VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                [
                    "EP001-S001-B0001", 1, "EP001-S001", 1, "action", None,
                    "沈砚拾起银片。", 1,
                ],
            )
            connection.execute(
                "INSERT INTO local_subjects VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [
                    "EP001-P001:lens", "EP001-P001", 1, "EP001-S001", "object",
                    "银色镜片碎片", "银色镜片碎片", ["银片"], [], [],
                    ["EP001-S001-B0001"], "prop", "{}", 1,
                ],
            )
            store.enqueue_fts(
                commit_seq=1,
                evidence=[("EP001-S001-B0001", "block", "沈砚拾起银片。")],
                surfaces=[
                    ("EP001-P001:lens", "银色镜片碎片"),
                    ("EP001-P001:lens", "银片"),
                ],
            )
            connection.execute("COMMIT")
            # Simulate a process dying after the authoritative transaction and
            # before SQLite sees the corresponding derived-index transaction.
            store.close()

            recovered = EvidenceStore(root)
            recovered.initialize()
            self.assertEqual(
                recovered.exact_surface_ids("银片"), ["EP001-P001:lens"],
            )
            self.assertEqual(
                recovered.search_evidence("银片")[0]["evidenceId"],
                "EP001-S001-B0001",
            )
            self.assertEqual(
                recovered.connection.execute("SELECT count(*) FROM fts_outbox").fetchone()[0],
                0,
            )
            recovered.close()

    def test_rebuild_fts_uses_authoritative_fact_tables(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            store = EvidenceStore(Path(temporary))
            store.initialize()
            store.connection.execute(
                "INSERT INTO blocks VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                ["B1", 1, "S1", 1, "action", None, "灰斗篷落地。", 7],
            )
            store.connection.execute(
                "INSERT INTO facts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                ["F1", None, "visual", "state", "斗篷边缘烧焦", ["B1"], 1, None, 7],
            )
            store.connection.execute(
                "INSERT INTO local_subjects VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [
                    "SUB1", "P1", 1, "S1", "object", "灰斗篷", "灰斗篷",
                    ["斗篷"], [], [], ["B1"], "prop", "{}", 7,
                ],
            )
            rebuilt_seq = store.rebuild_fts()
            self.assertEqual(rebuilt_seq, 7)
            self.assertEqual(store.exact_surface_ids("斗篷"), ["SUB1"])
            self.assertEqual(store.search_evidence("烧焦")[0]["evidenceId"], "F1")
            store.close()

    def test_corrupt_sqlite_projection_is_rebuilt_from_duckdb(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            store = EvidenceStore(root)
            store.initialize()
            store.connection.execute(
                "INSERT INTO blocks VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                ["B1", 1, "S1", 1, "action", None, "银狐面具落在桌上。", 4],
            )
            store.rebuild_fts()
            fts_path = store.fts_path
            store.close()

            fts_path.write_bytes(b"not-a-sqlite-database")
            recovered = EvidenceStore(root)
            recovered.initialize()
            self.assertEqual(
                recovered.search_evidence("银狐面具")[0]["evidenceId"], "B1",
            )
            self.assertEqual(recovered._fts_commit_seq(), 4)
            recovered.close()


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
