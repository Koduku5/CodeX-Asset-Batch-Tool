from __future__ import annotations

import json
import sqlite3
from contextlib import closing
from pathlib import Path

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

    def close(self) -> None:
        self.connection.close()

    def initialize(self) -> None:
        schema_path = Path(__file__).with_name("schema.sql")
        self.connection.execute(schema_path.read_text(encoding="utf-8"))
        with closing(sqlite3.connect(self.fts_path)) as fts:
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

    def next_commit_seq(self) -> int:
        return int(self.connection.execute("SELECT nextval('commit_seq')").fetchone()[0])

    def index_evidence(
        self,
        *,
        evidence_id: str,
        evidence_type: str,
        raw_text: str,
        commit_seq: int,
    ) -> None:
        with closing(sqlite3.connect(self.fts_path)) as fts:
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
        with closing(sqlite3.connect(self.fts_path)) as fts:
            fts.execute(
                "INSERT OR IGNORE INTO exact_surfaces(normalized_surface, subject_id) VALUES (?, ?)",
                (normalize_surface(surface), subject_id),
            )
            fts.commit()

    def exact_surface_ids(self, surface: str) -> list[str]:
        with closing(sqlite3.connect(self.fts_path)) as fts:
            rows = fts.execute(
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
        with closing(sqlite3.connect(self.fts_path)) as fts:
            rows = fts.execute(sql, parameters).fetchall()
        return [
            {"evidenceId": row[0], "evidenceType": row[1], "rawText": row[2]}
            for row in rows
        ]

    def meta(self) -> dict[str, object]:
        rows = self.connection.execute("SELECT key, value FROM engine_meta ORDER BY key").fetchall()
        return {key: json.loads(value) if isinstance(value, str) else value for key, value in rows}
