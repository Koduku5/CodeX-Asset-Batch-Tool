from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any

from .contracts import LocalSubjectRecord, PairFeatures, PairTerminalState
from .incremental_pairs import ensure_exhaustive_pair_features
from .pairwise import (
    LOCAL_PAIR_RULE_VERSION,
    PAIR_MODEL_INPUT_VERSION,
    pair_count_by_domain,
    score_local_pair,
)
from .store import EvidenceStore


LOCAL_PAIR_MODEL_VERSION = LOCAL_PAIR_RULE_VERSION


@dataclass(frozen=True, slots=True)
class ScoringReport:
    subject_count: int
    pair_count_by_domain: dict[str, int]
    exhaustive_pair_count: int
    local_prediction_count: int
    # Compatibility metric: online resolution must always report zero. Splink
    # belongs to the post-run Parquet evaluation/calibration path.
    splink_prediction_count: int
    seed_labelled_subject_count: int
    seed_entity_count: int
    terminal_state_counts: dict[str, int]
    probability_quantiles: dict[str, float]


def _load_subjects(store: EvidenceStore) -> list[LocalSubjectRecord]:
    rows = store.connection.execute(
        """
        SELECT subject_id, packet_id, episode, scene_id, domain, surface,
               aliases, identity_anchors, relation_anchors, evidence_block_ids,
               source_category, attributes
        FROM local_subjects
        ORDER BY subject_id
        """
    ).fetchall()
    return [
        LocalSubjectRecord(
            subject_id=row[0], packet_id=row[1], episode=int(row[2]), scene_id=row[3],
            domain=row[4], surface=row[5], aliases=tuple(row[6] or []),
            identity_anchors=tuple(row[7] or []), relation_anchors=tuple(row[8] or []),
            evidence_block_ids=tuple(row[9] or []), source_category=row[10],
            attributes=json.loads(row[11]) if isinstance(row[11], str) else (row[11] or {}),
        )
        for row in rows
    ]


def verify_pair_feature_coverage(
    store: EvidenceStore,
    features: list[Any],
    *,
    model_input_version: str = PAIR_MODEL_INPUT_VERSION,
) -> None:
    """Legacy list-based seal retained for callers and focused unit tests."""

    expected = {(row.left_id, row.right_id) for row in features}
    actual = {
        (row[0], row[1])
        for row in store.connection.execute(
            "SELECT left_id, right_id FROM pair_features_compat WHERE model_input_version = ?",
            [model_input_version],
        ).fetchall()
    }
    missing = sorted(expected - actual)
    unknown = sorted(actual - expected)
    if missing or unknown:
        raise ValueError(
            f"Pair feature seal failed; missing={missing[:10]}, unknown={unknown[:10]}"
        )


def _local_terminal(
    feature: PairFeatures,
    left: LocalSubjectRecord,
    right: LocalSubjectRecord,
) -> tuple[float, float, PairTerminalState]:
    """Compatibility wrapper for the unchanged local-rules-v3 scorer."""

    return score_local_pair(feature, left, right)


def _pair_examples(
    store: EvidenceStore,
    query: str,
    parameters: list[object],
) -> list[tuple[str, str]]:
    return [
        (str(row[0]), str(row[1]))
        for row in store.connection.execute(query, parameters).fetchall()
    ]


def verify_dense_pair_feature_coverage(
    store: EvidenceStore,
    *,
    model_input_version: str = PAIR_MODEL_INPUT_VERSION,
) -> int:
    """Seal the dense typed and audit ledgers with SQL anti-joins."""

    connection = store.connection
    expected_count = int(connection.execute(
        """
        SELECT coalesce(sum(subject_count * (subject_count - 1) / 2), 0)::BIGINT
        FROM (
            SELECT domain, count(*)::BIGINT AS subject_count
            FROM local_subjects
            GROUP BY domain
        )
        """
    ).fetchone()[0])
    typed_count = int(connection.execute(
        "SELECT count(*) FROM pair_features_v4 WHERE model_input_version = ?",
        [model_input_version],
    ).fetchone()[0])
    audit_count = int(connection.execute(
        "SELECT count(*) FROM pair_audit WHERE model_input_version = ?",
        [model_input_version],
    ).fetchone()[0])

    invalid_typed = _pair_examples(
        store,
        """
        SELECT v.left_id, v.right_id
        FROM pair_features_v4 v
        LEFT JOIN local_subjects l ON l.subject_id = v.left_id
        LEFT JOIN local_subjects r ON r.subject_id = v.right_id
        WHERE v.model_input_version = ?
          AND (
              v.left_id >= v.right_id
              OR l.subject_id IS NULL
              OR r.subject_id IS NULL
              OR l.domain <> r.domain
              OR v.domain <> l.domain
              OR v.scoring_model_version <> ?
          )
        ORDER BY v.left_id, v.right_id
        LIMIT 10
        """,
        [model_input_version, LOCAL_PAIR_MODEL_VERSION],
    )
    typed_without_audit = _pair_examples(
        store,
        """
        SELECT v.left_id, v.right_id
        FROM pair_features_v4 v
        LEFT JOIN pair_audit a
          ON a.left_id = v.left_id AND a.right_id = v.right_id
         AND a.model_input_version = v.model_input_version
        WHERE v.model_input_version = ? AND a.left_id IS NULL
        ORDER BY v.left_id, v.right_id LIMIT 10
        """,
        [model_input_version],
    )
    audit_without_typed = _pair_examples(
        store,
        """
        SELECT a.left_id, a.right_id
        FROM pair_audit a
        LEFT JOIN pair_features_v4 v
          ON v.left_id = a.left_id AND v.right_id = a.right_id
         AND v.model_input_version = a.model_input_version
        WHERE a.model_input_version = ? AND v.left_id IS NULL
        ORDER BY a.left_id, a.right_id LIMIT 10
        """,
        [model_input_version],
    )
    if (
        typed_count != expected_count
        or audit_count != expected_count
        or invalid_typed
        or typed_without_audit
        or audit_without_typed
    ):
        raise ValueError(
            "Pair feature seal failed; "
            f"expected={expected_count}, typed={typed_count}, "
            f"audit={audit_count}, "
            f"invalid={invalid_typed}, "
            f"typed_without_audit={typed_without_audit}, "
            f"audit_without_typed={audit_without_typed}"
        )
    return expected_count


def score_all_pairs(
    store: EvidenceStore,
    *,
    model_version: str = LOCAL_PAIR_MODEL_VERSION,
) -> ScoringReport:
    """Seal and publish persisted V4 scores without recomputing features."""

    subjects = _load_subjects(store)
    ensure_exhaustive_pair_features(store)
    exhaustive_pair_count = verify_dense_pair_feature_coverage(store)
    connection = store.connection

    transaction_started = False
    try:
        connection.execute("BEGIN TRANSACTION")
        transaction_started = True
        connection.execute(
            "DELETE FROM pair_scores WHERE model_version = ?",
            [model_version],
        )
        connection.execute(
            """
            INSERT INTO pair_scores
            SELECT left_id, right_id, ?, match_probability, match_weight,
                   terminal_state
            FROM pair_features_v4
            WHERE model_input_version = ?
            ORDER BY left_id, right_id
            """,
            [model_version, PAIR_MODEL_INPUT_VERSION],
        )
        audit_commit_seq = store.next_commit_seq()
        connection.execute(
            """
            UPDATE pair_audit
            SET state = 'SCORED_LOCAL', source_packet_id = 'ONLINE_LOCAL',
                commit_seq = ?
            WHERE model_input_version = ?
            """,
            [audit_commit_seq, PAIR_MODEL_INPUT_VERSION],
        )
        connection.execute("COMMIT")
        transaction_started = False
    except Exception:
        if transaction_started:
            connection.execute("ROLLBACK")
        raise

    state_rows = connection.execute(
        """
        SELECT terminal_state, count(*)
        FROM pair_scores
        WHERE model_version = ?
        GROUP BY terminal_state
        ORDER BY terminal_state
        """,
        [model_version],
    ).fetchall()
    states = {str(state): int(count) for state, count in state_rows}
    local_prediction_count = sum(states.values())
    quantile_row = connection.execute(
        """
        SELECT quantile_disc(match_probability, [0.0, 0.5, 0.9, 0.99, 1.0])
        FROM pair_scores
        WHERE model_version = ?
        """,
        [model_version],
    ).fetchone()
    quantiles = list(quantile_row[0] or []) if quantile_row else []
    while len(quantiles) < 5:
        quantiles.append(0.0)

    return ScoringReport(
        subject_count=len(subjects),
        pair_count_by_domain=pair_count_by_domain(subjects),
        exhaustive_pair_count=exhaustive_pair_count,
        local_prediction_count=local_prediction_count,
        splink_prediction_count=0,
        seed_labelled_subject_count=0,
        seed_entity_count=0,
        terminal_state_counts=states,
        probability_quantiles={
            "p00": float(quantiles[0]),
            "p50": float(quantiles[1]),
            "p90": float(quantiles[2]),
            "p99": float(quantiles[3]),
            "p100": float(quantiles[4]),
        },
    )
