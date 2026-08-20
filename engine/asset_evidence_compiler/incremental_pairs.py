from __future__ import annotations

import json
from dataclasses import dataclass

import pandas as pd

from .contracts import LocalSubjectRecord
from .pairwise import (
    LOCAL_PAIR_RULE_VERSION,
    PAIR_MODEL_INPUT_VERSION,
    TYPED_PAIR_SCHEMA_VERSION,
    build_pair_features_batch,
    normalize_pair_subject,
    score_local_pair,
)
from .store import EvidenceStore


DEFAULT_PAIR_CHUNK_SIZE = 100_000
MAX_PAIR_CHUNK_SIZE = DEFAULT_PAIR_CHUNK_SIZE
_CANDIDATE_TABLE = "_v4_pair_candidates"


@dataclass(frozen=True, slots=True)
class IncrementalPairReport:
    packet_id: str
    new_subject_count: int
    compatible_pair_count: int
    inserted_pair_count: int
    existing_pair_count: int


def _record_from_row(row: tuple[object, ...]) -> LocalSubjectRecord:
    return LocalSubjectRecord(
        subject_id=str(row[0]),
        packet_id=str(row[1]),
        episode=int(row[2]),
        scene_id=str(row[3]),
        domain=str(row[4]),
        surface=str(row[5]),
        aliases=tuple(row[6] or []),
        identity_anchors=tuple(row[7] or []),
        relation_anchors=tuple(row[8] or []),
        evidence_block_ids=tuple(row[9] or []),
        source_category=None if row[10] is None else str(row[10]),
        attributes=(
            json.loads(row[11])
            if isinstance(row[11], str)
            else (row[11] or {})
        ),
    )


def _candidate_subjects(store: EvidenceStore) -> dict[str, LocalSubjectRecord]:
    """Load O(subjects) endpoint records, never the O(pairs) existing ledger."""

    rows = store.connection.execute(
        f"""
        WITH candidate_ids AS (
            SELECT left_id AS subject_id FROM {_CANDIDATE_TABLE}
            UNION
            SELECT right_id AS subject_id FROM {_CANDIDATE_TABLE}
        )
        SELECT s.subject_id, s.packet_id, s.episode, s.scene_id, s.domain,
               s.surface, s.aliases, s.identity_anchors, s.relation_anchors,
               s.evidence_block_ids, s.source_category, s.attributes
        FROM local_subjects s
        JOIN candidate_ids c ON c.subject_id = s.subject_id
        ORDER BY s.subject_id
        """
    ).fetchall()
    return {str(row[0]): _record_from_row(row) for row in rows}


def _materialize_missing_candidates(
    store: EvidenceStore,
    *,
    packet_id: str | None,
    model_input_version: str,
) -> tuple[int, int, int]:
    """Create a DB-backed, stable stream of missing compatible-domain ids."""

    connection = store.connection
    connection.execute(f"DROP TABLE IF EXISTS {_CANDIDATE_TABLE}")
    existing_pair_count = int(connection.execute(
        "SELECT count(*) FROM pair_features_v4 WHERE model_input_version = ?",
        [model_input_version],
    ).fetchone()[0])
    if packet_id is None:
        new_subject_count = int(connection.execute(
            "SELECT count(*) FROM local_subjects"
        ).fetchone()[0])
        connection.execute(
            f"""
            CREATE TEMP TABLE {_CANDIDATE_TABLE} AS
            WITH candidate_pairs AS (
                SELECT l.subject_id AS left_id, r.subject_id AS right_id
                FROM local_subjects l
                JOIN local_subjects r
                  ON l.domain = r.domain
                 AND l.subject_id < r.subject_id
            ), missing AS (
                SELECT c.left_id, c.right_id
                FROM candidate_pairs c
                LEFT JOIN pair_features_v4 f
                  ON f.left_id = c.left_id
                 AND f.right_id = c.right_id
                 AND f.model_input_version = ?
                WHERE f.left_id IS NULL
            )
            SELECT row_number() OVER (ORDER BY left_id, right_id) AS candidate_ordinal,
                   left_id, right_id
            FROM missing
            """,
            [model_input_version],
        )
    else:
        new_subject_count = int(connection.execute(
            "SELECT count(*) FROM local_subjects WHERE packet_id = ?",
            [packet_id],
        ).fetchone()[0])
        connection.execute(
            f"""
            CREATE TEMP TABLE {_CANDIDATE_TABLE} AS
            WITH new_subjects AS (
                SELECT subject_id, domain
                FROM local_subjects
                WHERE packet_id = ?
            ), candidate_pairs AS (
                SELECT DISTINCT
                       least(n.subject_id, other.subject_id) AS left_id,
                       greatest(n.subject_id, other.subject_id) AS right_id
                FROM new_subjects n
                JOIN local_subjects other
                  ON other.domain = n.domain
                 AND other.subject_id <> n.subject_id
            ), missing AS (
                SELECT c.left_id, c.right_id
                FROM candidate_pairs c
                LEFT JOIN pair_features_v4 f
                  ON f.left_id = c.left_id
                 AND f.right_id = c.right_id
                 AND f.model_input_version = ?
                WHERE f.left_id IS NULL
            )
            SELECT row_number() OVER (ORDER BY left_id, right_id) AS candidate_ordinal,
                   left_id, right_id
            FROM missing
            """,
            [packet_id, model_input_version],
        )
    candidate_count = int(connection.execute(
        f"SELECT count(*) FROM {_CANDIDATE_TABLE}"
    ).fetchone()[0])
    return new_subject_count, existing_pair_count, candidate_count


def _write_pair_batch(
    store: EvidenceStore,
    *,
    frame: pd.DataFrame,
    source_packet_id: str,
) -> None:
    """Atomically persist typed features, score, and audit."""

    connection = store.connection
    connection.register("_v4_pair_batch", frame)
    transaction_started = False
    try:
        connection.execute("BEGIN TRANSACTION")
        transaction_started = True
        connection.execute(
            """
            INSERT INTO pair_features_v4
            SELECT left_id, right_id, domain, exact_surface, alias_overlap,
                   identity_anchor_overlap, relation_anchor_overlap,
                   rapidfuzz_ratio, rapidfuzz_wratio,
                   rapidfuzz_partial_ratio, jaro_winkler,
                   common_suffix_length, same_scene, episode_distance,
                   match_probability, match_weight, terminal_state,
                   scoring_model_version, model_input_version,
                   typed_schema_version
            FROM _v4_pair_batch
            """
        )
        connection.execute(
            """
            INSERT OR REPLACE INTO pair_scores
            SELECT left_id, right_id, scoring_model_version,
                   match_probability, match_weight, terminal_state
            FROM _v4_pair_batch
            """
        )
        audit_commit_seq = store.next_commit_seq()
        connection.execute(
            """
            INSERT OR REPLACE INTO pair_audit
            SELECT left_id, right_id, model_input_version,
                   'FEATURE_READY', ?, ?
            FROM _v4_pair_batch
            """,
            [source_packet_id, audit_commit_seq],
        )
        connection.execute("COMMIT")
        transaction_started = False
    except Exception:
        if transaction_started:
            connection.execute("ROLLBACK")
        raise
    finally:
        connection.unregister("_v4_pair_batch")


def _compute_missing_pair_features(
    store: EvidenceStore,
    *,
    packet_id: str | None,
    model_input_version: str,
    chunk_size: int,
) -> IncrementalPairReport:
    if chunk_size <= 0:
        raise ValueError("pair chunk_size must be positive")
    if chunk_size > MAX_PAIR_CHUNK_SIZE:
        raise ValueError(
            "pair chunk_size exceeds the V4 memory-safety limit of "
            f"{MAX_PAIR_CHUNK_SIZE:,} rows"
        )

    connection = store.connection
    source_packet_id = packet_id or "ONLINE_LOCAL_BACKFILL"
    new_subject_count, existing_pair_count, candidate_count = (
        _materialize_missing_candidates(
            store,
            packet_id=packet_id,
            model_input_version=model_input_version,
        )
    )
    try:
        if candidate_count == 0:
            return IncrementalPairReport(
                packet_id=packet_id or "*",
                new_subject_count=new_subject_count,
                compatible_pair_count=0,
                inserted_pair_count=0,
                existing_pair_count=existing_pair_count,
            )

        subjects = _candidate_subjects(store)
        normalized_subjects = {
            subject_id: normalize_pair_subject(subject)
            for subject_id, subject in subjects.items()
        }
        inserted = 0
        for lower_bound in range(0, candidate_count, chunk_size):
            upper_bound = min(lower_bound + chunk_size, candidate_count)
            pair_ids = connection.execute(
                f"""
                SELECT left_id, right_id
                FROM {_CANDIDATE_TABLE}
                WHERE candidate_ordinal > ? AND candidate_ordinal <= ?
                ORDER BY candidate_ordinal
                """,
                [lower_bound, upper_bound],
            ).fetchall()
            record_pairs = [
                (subjects[str(left_id)], subjects[str(right_id)])
                for left_id, right_id in pair_ids
            ]
            features = build_pair_features_batch(
                record_pairs,
                normalized_subjects=normalized_subjects,
            )
            records: list[dict[str, object]] = []
            for feature in features:
                probability, weight, state = score_local_pair(
                    feature,
                    subjects[feature.left_id],
                    subjects[feature.right_id],
                    normalized_subjects=normalized_subjects,
                )
                records.append({
                    "left_id": feature.left_id,
                    "right_id": feature.right_id,
                    "domain": feature.domain,
                    "exact_surface": feature.exact_surface,
                    "alias_overlap": feature.alias_overlap,
                    "identity_anchor_overlap": feature.identity_anchor_overlap,
                    "relation_anchor_overlap": feature.relation_anchor_overlap,
                    "rapidfuzz_ratio": feature.rapidfuzz_ratio,
                    "rapidfuzz_wratio": feature.rapidfuzz_wratio,
                    "rapidfuzz_partial_ratio": feature.rapidfuzz_partial_ratio,
                    "jaro_winkler": feature.jaro_winkler,
                    "common_suffix_length": feature.common_suffix_length,
                    "same_scene": feature.same_scene,
                    "episode_distance": feature.episode_distance,
                    "match_probability": probability,
                    "match_weight": weight,
                    "terminal_state": state.value,
                    "scoring_model_version": LOCAL_PAIR_RULE_VERSION,
                    "model_input_version": model_input_version,
                    "typed_schema_version": TYPED_PAIR_SCHEMA_VERSION,
                })
            if records:
                _write_pair_batch(
                    store,
                    frame=pd.DataFrame.from_records(records),
                    source_packet_id=source_packet_id,
                )
                inserted += len(records)
        return IncrementalPairReport(
            packet_id=packet_id or "*",
            new_subject_count=new_subject_count,
            compatible_pair_count=candidate_count,
            inserted_pair_count=inserted,
            existing_pair_count=existing_pair_count,
        )
    finally:
        connection.execute(f"DROP TABLE IF EXISTS {_CANDIDATE_TABLE}")


def compute_incremental_pair_features(
    store: EvidenceStore,
    *,
    packet_id: str,
    model_input_version: str = PAIR_MODEL_INPUT_VERSION,
    chunk_size: int = DEFAULT_PAIR_CHUNK_SIZE,
) -> IncrementalPairReport:
    """Persist every new-to-prior and new-to-new compatible-domain pair.

    The candidate ids are generated with a DuckDB anti-join against the typed
    ledger. Existing pair ids are never copied into a Python ``set``. Every
    candidate receives a complete feature/score state; there is no Top-K or
    retrieval cutoff.
    """

    return _compute_missing_pair_features(
        store,
        packet_id=packet_id,
        model_input_version=model_input_version,
        chunk_size=chunk_size,
    )


def ensure_exhaustive_pair_features(
    store: EvidenceStore,
    *,
    model_input_version: str = PAIR_MODEL_INPUT_VERSION,
    chunk_size: int = DEFAULT_PAIR_CHUNK_SIZE,
) -> IncrementalPairReport:
    """Backfill only missing pairs before the identity-stage coverage seal."""

    return _compute_missing_pair_features(
        store,
        packet_id=None,
        model_input_version=model_input_version,
        chunk_size=chunk_size,
    )
