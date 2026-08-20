from __future__ import annotations

import json
import sqlite3
from pathlib import Path
from typing import Iterable

import duckdb

from .normalization import normalize_surface


class EvidenceStore:
    """DuckDB source of truth plus a rebuildable SQLite FTS5 evidence index."""

    def __init__(self, run_directory: str | Path):
        self.run_directory = Path(run_directory)
        self.run_directory.mkdir(parents=True, exist_ok=True)
        self.duckdb_path = self.run_directory / "evidence.duckdb"
        self.fts_path = self.run_directory / "evidence-fts.sqlite3"
        self.connection = duckdb.connect(str(self.duckdb_path))
        self._fts_connection: sqlite3.Connection | None = None

    def close(self) -> None:
        if self._fts_connection is not None:
            self._fts_connection.close()
            self._fts_connection = None
        self.connection.close()

    def initialize(self) -> None:
        schema_path = Path(__file__).with_name("schema.sql")
        self.connection.execute(schema_path.read_text(encoding="utf-8"))
        # Usage values deliberately stay
        # nullable: SDK versions which do not expose a counter must never be
        # reported as if they measured zero tokens.
        self.connection.execute(
            "ALTER TABLE stage_events ALTER input_tokens DROP NOT NULL"
        )
        self.connection.execute(
            "ALTER TABLE stage_events ALTER output_tokens DROP NOT NULL"
        )
        for column in (
            "cached_input_tokens",
            "cache_write_input_tokens",
            "reasoning_output_tokens",
        ):
            self.connection.execute(
                f"ALTER TABLE stage_events ADD COLUMN IF NOT EXISTS {column} BIGINT"
            )
        # Keep the outbox in DuckDB, the source of truth.  SQLite remains a
        # derived index which can always be caught up or rebuilt after a crash.
        self.connection.execute(
            """
            CREATE TABLE IF NOT EXISTS fts_outbox (
                commit_seq BIGINT NOT NULL,
                operation VARCHAR NOT NULL,
                record_key VARCHAR NOT NULL,
                evidence_type VARCHAR NOT NULL DEFAULT '',
                raw_text VARCHAR NOT NULL DEFAULT '',
                normalized_surface VARCHAR NOT NULL DEFAULT '',
                PRIMARY KEY (
                    commit_seq, operation, record_key,
                    evidence_type, normalized_surface
                )
            )
            """
        )
        self._ensure_commit_sequence_ahead_of_durable_rows()
        try:
            self._initialize_fts_schema()
            self.ensure_fts_current()
        except sqlite3.DatabaseError:
            # SQLite is only a projection.  A torn/corrupt main, WAL, or SHM
            # file is removed as one unit and rebuilt from authoritative facts.
            self._discard_fts_projection()
            self._initialize_fts_schema()
            self.rebuild_fts()

    def initialize_semantic_schema(self, version: int) -> None:
        """Create the Clause graph only for an explicitly new semantic Run.

        Keeping this separate from ``initialize`` prevents a compatibility
        read from silently turning a legacy database into a Clause-capable
        writable database merely because the current binary knows the DDL.
        """

        if version != 1:
            raise ValueError(f"Unsupported semantic schema version: {version}")
        schema_path = Path(__file__).with_name("semantic_schema.sql")
        self.connection.execute(schema_path.read_text(encoding="utf-8"))

    def _initialize_fts_schema(self) -> None:
        fts = self._fts()
        fts.executescript(
            """
            PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS fts_meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS exact_surfaces (
                normalized_surface TEXT NOT NULL,
                subject_id TEXT NOT NULL,
                PRIMARY KEY (normalized_surface, subject_id)
            );
            CREATE VIRTUAL TABLE IF NOT EXISTS evidence_fts USING fts5(
                evidence_id UNINDEXED,
                evidence_type UNINDEXED,
                raw_text,
                tokenize='trigram'
            );
            """
        )
        fts.commit()

    def _discard_fts_projection(self) -> None:
        if self._fts_connection is not None:
            self._fts_connection.close()
            self._fts_connection = None
        # These names are derived directly from the already-resolved run-local
        # index path; no glob or caller-controlled recursive deletion is used.
        for path in (
            self.fts_path,
            Path(f"{self.fts_path}-wal"),
            Path(f"{self.fts_path}-shm"),
        ):
            path.unlink(missing_ok=True)

    def ensure_fts_current(self) -> int:
        """Reconcile or rebuild FTS and prove its commit sequence is current."""

        try:
            applied = self.reconcile_fts()
        except sqlite3.DatabaseError:
            self._discard_fts_projection()
            self._initialize_fts_schema()
            return self.rebuild_fts()
        authoritative = self._authoritative_commit_seq()
        if applied != authoritative:
            # Covers legacy databases (which predate the outbox), an externally
            # removed SQLite file, and any stale projection with no outbox rows.
            applied = self.rebuild_fts()
        if applied != authoritative:
            raise RuntimeError(
                "SQLite FTS commit sequence does not match authoritative DuckDB"
            )
        return applied

    def _fts(self) -> sqlite3.Connection:
        if self._fts_connection is None:
            self._fts_connection = sqlite3.connect(self.fts_path)
        return self._fts_connection

    def _fts_commit_seq(self) -> int:
        row = self._fts().execute(
            "SELECT value FROM fts_meta WHERE key = 'commit_seq'"
        ).fetchone()
        if row is None:
            return 0
        try:
            return int(row[0])
        except (TypeError, ValueError):
            return 0

    def _authoritative_commit_seq(self) -> int:
        row = self.connection.execute(
            """
            SELECT coalesce(max(commit_seq), 0)
            FROM (
                SELECT commit_seq FROM blocks
                UNION ALL SELECT commit_seq FROM facts
                UNION ALL SELECT commit_seq FROM local_subjects
                UNION ALL SELECT commit_seq FROM receipts
            ) authoritative
            """
        ).fetchone()
        return int(row[0] or 0)

    @staticmethod
    def _quote_identifier(identifier: str) -> str:
        return '"' + identifier.replace('"', '""') + '"'

    def _durable_commit_seq_max(self) -> int:
        """Return the maximum sequence stored by any run-local base table.

        Observation evidence is the authority for the FTS projection, while
        agent receipts, stage items, pair audit, and checkpoints are equally
        durable for run ordering.  A process crash can persist those rows while
        DuckDB's sequence metadata restarts from an older value, so recovery
        must inspect every base table rather than only the FTS authorities.
        """

        tables = self.connection.execute(
            """
            SELECT columns.table_name
            FROM information_schema.columns AS columns
            JOIN information_schema.tables AS tables
              ON tables.table_catalog = columns.table_catalog
             AND tables.table_schema = columns.table_schema
             AND tables.table_name = columns.table_name
            WHERE columns.table_catalog = current_database()
              AND columns.table_schema = current_schema()
              AND columns.column_name = 'commit_seq'
              AND tables.table_type = 'BASE TABLE'
            ORDER BY columns.table_name
            """
        ).fetchall()
        if not tables:
            return 0
        maxima = " UNION ALL ".join(
            "SELECT max(commit_seq) AS commit_seq FROM "
            + self._quote_identifier(str(table_name))
            for (table_name,) in tables
        )
        row = self.connection.execute(
            "SELECT coalesce(max(commit_seq), 0) FROM (" + maxima + ")"
        ).fetchone()
        return int(row[0] or 0)

    def _ensure_commit_sequence_ahead_of_durable_rows(self) -> None:
        """Repair a crash-regressed sequence without consuming a healthy one."""

        row = self.connection.execute(
            """
            SELECT start_value, last_value, increment_by, max_value, cycle
            FROM duckdb_sequences()
            WHERE database_name = current_database()
              AND schema_name = current_schema()
              AND sequence_name = 'commit_seq'
            """
        ).fetchone()
        if row is None:
            raise RuntimeError("commit_seq sequence is missing after schema initialization")
        start_value, last_value, increment_by, max_value, cycle = row
        increment = int(increment_by)
        if increment != 1:
            raise RuntimeError("commit_seq sequence must increment by exactly one")
        if bool(cycle):
            raise RuntimeError("commit_seq sequence must not cycle")

        # Before first use DuckDB reports last_value=NULL and nextval returns
        # start_value.  After a clean database reopen, DuckDB can expose the
        # persisted restart value as both start_value and last_value, and the
        # next nextval returns that value (not last_value + 1).  Treat a non-null
        # last_value conservatively as the lowest possible next value.  On a
        # live healthy connection equality may trigger an equivalent restart at
        # durable_max + 1, but it never consumes or skips a sequence number.
        lowest_possible_next = (
            int(start_value) if last_value is None else int(last_value)
        )
        durable_max = self._durable_commit_seq_max()
        if lowest_possible_next > durable_max:
            return

        # schema.sql assigns commit_seq explicitly; no column default depends
        # on this sequence.  Check dynamically as well so a foreign/legacy
        # schema fails closed instead of losing a dependency on replacement.
        default_dependencies = self.connection.execute(
            """
            SELECT table_schema, table_name, column_name
            FROM information_schema.columns
            WHERE table_catalog = current_database()
              AND column_default IS NOT NULL
              AND lower(column_default) LIKE '%nextval%commit_seq%'
            ORDER BY table_schema, table_name, column_name
            """
        ).fetchall()
        if default_dependencies:
            formatted = ", ".join(
                f"{schema}.{table}.{column}"
                for schema, table, column in default_dependencies
            )
            raise RuntimeError(
                "cannot repair commit_seq sequence with column default dependencies: "
                + formatted
            )
        restart_at = durable_max + 1
        if restart_at > int(max_value):
            raise RuntimeError("commit_seq sequence exhausted its BIGINT range")
        self.connection.execute(
            f"CREATE OR REPLACE SEQUENCE commit_seq START {restart_at}"
        )

    def next_commit_seq(self) -> int:
        return int(self.connection.execute("SELECT nextval('commit_seq')").fetchone()[0])

    def enqueue_fts(
        self,
        *,
        commit_seq: int,
        evidence: Iterable[tuple[str, str, str]],
        surfaces: Iterable[tuple[str, str]],
    ) -> None:
        """Append rebuildable FTS work inside the caller's DuckDB transaction."""

        evidence_rows = [
            (commit_seq, "evidence", evidence_id, evidence_type, raw_text, "")
            for evidence_id, evidence_type, raw_text in evidence
        ]
        surface_rows = []
        for subject_id, surface in surfaces:
            normalized = normalize_surface(surface)
            if normalized:
                surface_rows.append(
                    (commit_seq, "surface", subject_id, "", "", normalized)
                )
        if evidence_rows:
            self.connection.executemany(
                "INSERT OR IGNORE INTO fts_outbox "
                "(commit_seq, operation, record_key, evidence_type, raw_text, "
                "normalized_surface) VALUES (?, ?, ?, ?, ?, ?)",
                evidence_rows,
            )
        if surface_rows:
            self.connection.executemany(
                "INSERT OR IGNORE INTO fts_outbox "
                "(commit_seq, operation, record_key, evidence_type, raw_text, "
                "normalized_surface) VALUES (?, ?, ?, ?, ?, ?)",
                surface_rows,
            )

    def reconcile_fts(self, *, up_to_commit_seq: int | None = None) -> int:
        """Apply pending DuckDB outbox rows in one SQLite transaction per commit.

        The SQLite commit sequence is advanced only after every row for a
        DuckDB commit has been applied.  Replaying an already-applied batch is
        harmless because evidence rows are replaced and surfaces are unique.
        """

        applied = self._fts_commit_seq()
        parameters: list[object] = [applied]
        limit_sql = ""
        if up_to_commit_seq is not None:
            limit_sql = " AND commit_seq <= ?"
            parameters.append(int(up_to_commit_seq))
        rows = self.connection.execute(
            "SELECT commit_seq, operation, record_key, evidence_type, raw_text, "
            "normalized_surface FROM fts_outbox WHERE commit_seq > ?"
            + limit_sql
            + " ORDER BY commit_seq, operation, record_key, evidence_type, normalized_surface",
            parameters,
        ).fetchall()
        if not rows:
            # A crash can occur after SQLite commits but before the disposable
            # outbox cleanup.  The durable SQLite sequence makes those rows
            # safe to acknowledge on the next start.
            self.connection.execute(
                "DELETE FROM fts_outbox WHERE commit_seq <= ?", [applied]
            )
            return applied

        fts = self._fts()
        index = 0
        while index < len(rows):
            commit_seq = int(rows[index][0])
            batch = []
            while index < len(rows) and int(rows[index][0]) == commit_seq:
                batch.append(rows[index])
                index += 1
            try:
                fts.execute("BEGIN IMMEDIATE")
                evidence_rows = [row for row in batch if row[1] == "evidence"]
                surface_rows = [row for row in batch if row[1] == "surface"]
                if evidence_rows:
                    fts.executemany(
                        "DELETE FROM evidence_fts WHERE evidence_id = ? AND evidence_type = ?",
                        [(str(row[2]), str(row[3])) for row in evidence_rows],
                    )
                    fts.executemany(
                        "INSERT INTO evidence_fts(evidence_id, evidence_type, raw_text) "
                        "VALUES (?, ?, ?)",
                        [(str(row[2]), str(row[3]), str(row[4])) for row in evidence_rows],
                    )
                if surface_rows:
                    fts.executemany(
                        "INSERT OR IGNORE INTO exact_surfaces(normalized_surface, subject_id) "
                        "VALUES (?, ?)",
                        [(str(row[5]), str(row[2])) for row in surface_rows],
                    )
                fts.execute(
                    "INSERT INTO fts_meta(key, value) VALUES ('commit_seq', ?) "
                    "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    (str(commit_seq),),
                )
                fts.commit()
            except Exception:
                fts.rollback()
                raise
            applied = commit_seq

        # Once SQLite has durably acknowledged the sequence, the outbox rows
        # are disposable; a full rebuild reads the authoritative fact tables.
        self.connection.execute("DELETE FROM fts_outbox WHERE commit_seq <= ?", [applied])
        return applied

    def rebuild_fts(self) -> int:
        """Rebuild both FTS tables from authoritative DuckDB facts."""

        fts = self._fts()
        block_rows = self.connection.execute(
            "SELECT block_id, 'block', raw_text FROM blocks ORDER BY block_id"
        ).fetchall()
        fact_rows = self.connection.execute(
            "SELECT fact_id, 'fact', statement FROM facts ORDER BY fact_id"
        ).fetchall()
        subject_rows = self.connection.execute(
            "SELECT subject_id, surface, aliases FROM local_subjects ORDER BY subject_id"
        ).fetchall()
        commit_seq = self._authoritative_commit_seq()
        try:
            fts.execute("BEGIN IMMEDIATE")
            fts.execute("DELETE FROM evidence_fts")
            fts.execute("DELETE FROM exact_surfaces")
            fts.executemany(
                "INSERT INTO evidence_fts(evidence_id, evidence_type, raw_text) VALUES (?, ?, ?)",
                [*block_rows, *fact_rows],
            )
            surfaces: list[tuple[str, str]] = []
            for subject_id, surface, aliases in subject_rows:
                for value in [surface, *(aliases or [])]:
                    normalized = normalize_surface(str(value))
                    if normalized:
                        surfaces.append((normalized, str(subject_id)))
            fts.executemany(
                "INSERT OR IGNORE INTO exact_surfaces(normalized_surface, subject_id) VALUES (?, ?)",
                surfaces,
            )
            fts.execute(
                "INSERT INTO fts_meta(key, value) VALUES ('commit_seq', ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (str(commit_seq),),
            )
            fts.commit()
        except Exception:
            fts.rollback()
            raise
        self.connection.execute("DELETE FROM fts_outbox WHERE commit_seq <= ?", [commit_seq])
        return commit_seq

    def index_evidence(
        self,
        *,
        evidence_id: str,
        evidence_type: str,
        raw_text: str,
        commit_seq: int,
    ) -> None:
        fts = self._fts()
        fts.execute(
            "DELETE FROM evidence_fts WHERE evidence_id = ? AND evidence_type = ?",
            (evidence_id, evidence_type),
        )
        fts.execute(
            "INSERT INTO evidence_fts(evidence_id, evidence_type, raw_text) VALUES (?, ?, ?)",
            (evidence_id, evidence_type, raw_text),
        )
        fts.execute(
            "INSERT INTO fts_meta(key, value) VALUES ('commit_seq', ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (str(commit_seq),),
        )
        fts.commit()

    def index_surface(self, *, subject_id: str, surface: str) -> None:
        fts = self._fts()
        fts.execute(
            "INSERT OR IGNORE INTO exact_surfaces(normalized_surface, subject_id) VALUES (?, ?)",
            (normalize_surface(surface), subject_id),
        )
        fts.commit()

    def exact_surface_ids(self, surface: str) -> list[str]:
        rows = self._fts().execute(
            "SELECT subject_id FROM exact_surfaces WHERE normalized_surface = ? ORDER BY subject_id",
            (normalize_surface(surface),),
        ).fetchall()
        return [str(row[0]) for row in rows]

    def search_evidence(self, query: str, *, limit: int = 20) -> list[dict[str, str]]:
        normalized = normalize_surface(query)
        if len(normalized) < 3:
            sql = (
                "SELECT evidence_id, evidence_type, raw_text FROM evidence_fts "
                "WHERE raw_text LIKE ? LIMIT ?"
            )
            parameters = (f"%{query}%", limit)
        else:
            # FTS5 MATCH has its own query grammar. Treat source text as a
            # literal phrase so punctuation, hyphens and quotes from the
            # screenplay cannot accidentally become operators.
            literal_phrase = f'"{query.replace(chr(34), chr(34) * 2)}"'
            sql = (
                "SELECT evidence_id, evidence_type, raw_text FROM evidence_fts "
                "WHERE evidence_fts MATCH ? ORDER BY rank LIMIT ?"
            )
            parameters = (literal_phrase, limit)
        rows = self._fts().execute(sql, parameters).fetchall()
        return [
            {"evidenceId": row[0], "evidenceType": row[1], "rawText": row[2]}
            for row in rows
        ]

    def meta(self) -> dict[str, object]:
        rows = self.connection.execute("SELECT key, value FROM engine_meta ORDER BY key").fetchall()
        return {key: json.loads(value) if isinstance(value, str) else value for key, value in rows}
