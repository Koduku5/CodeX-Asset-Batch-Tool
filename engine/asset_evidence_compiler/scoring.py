from __future__ import annotations

import json
from dataclasses import asdict, dataclass
from typing import Any

from .contracts import LocalSubjectRecord, PairTerminalState
from .pairwise import build_exhaustive_pair_features, pair_count_by_domain
from .splink_resolver import create_full_pair_linker, predict_all_pairs
from .store import EvidenceStore


_UNSAFE_EXACT_SEED_SURFACES = {
    "男人",
    "七哥",
    "鸦先生",
    "老师",
    "师父",
    "局长",
    "顾局长",
    "沈先生",
    "钥匙",
    "账册",
    "账页",
    "镜片",
    "守卫",
    "巡灯员",
    "巡档员",
    "市政厅",
    "雾港",
}


@dataclass(frozen=True, slots=True)
class ScoringReport:
    subject_count: int
    pair_count_by_domain: dict[str, int]
    exhaustive_pair_count: int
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
            subject_id=row[0],
            packet_id=row[1],
            episode=int(row[2]),
            scene_id=row[3],
            domain=row[4],
            surface=row[5],
            aliases=tuple(row[6] or []),
            identity_anchors=tuple(row[7] or []),
            relation_anchors=tuple(row[8] or []),
            evidence_block_ids=tuple(row[9] or []),
            source_category=row[10],
            attributes=json.loads(row[11]) if isinstance(row[11], str) else (row[11] or {}),
        )
        for row in rows
    ]


def _terminal_state(probability: float) -> PairTerminalState:
    # Provisional conservative routing thresholds. They are deliberately not
    # described as calibrated until the acceptance evaluator has run.
    if probability >= 0.995:
        return PairTerminalState.AUTO_SAME
    if probability < 0.01:
        return PairTerminalState.AUTO_DIFFERENT
    return PairTerminalState.AMBIGUOUS


def verify_pair_feature_coverage(
    store: EvidenceStore,
    features: list[Any],
    *,
    model_input_version: str = "aec-pair-v1",
) -> None:
    """Seal that streaming ingestion produced every compatible-domain pair."""

    expected = {(row.left_id, row.right_id) for row in features}
    actual = {
        (row[0], row[1])
        for row in store.connection.execute(
            "SELECT left_id, right_id FROM pair_features WHERE model_input_version = ?",
            [model_input_version],
        ).fetchall()
    }
    missing = sorted(expected - actual)
    unknown = sorted(actual - expected)
    if missing or unknown:
        raise ValueError(
            f"Pair feature seal failed; missing={missing[:10]}, unknown={unknown[:10]}"
        )


def score_all_pairs(
    store: EvidenceStore,
    *,
    model_version: str = "splink-seeded-v1",
) -> ScoringReport:
    subjects = _load_subjects(store)
    features = build_exhaustive_pair_features(subjects)
    connection = store.connection
    existing_feature_count = int(connection.execute(
        "SELECT count(*) FROM pair_features WHERE model_input_version = 'aec-pair-v1'"
    ).fetchone()[0])
    if existing_feature_count == 0:
        # Compatibility for a manually imported legacy run. New observation
        # runs fill this table packet-by-packet and take the strict seal path.
        connection.executemany(
            "INSERT INTO pair_features VALUES (?, ?, ?, ?, 'aec-pair-v1')",
            [
                (
                    feature.left_id,
                    feature.right_id,
                    feature.domain,
                    json.dumps(asdict(feature), ensure_ascii=False),
                )
                for feature in features
            ],
        )
    else:
        verify_pair_feature_coverage(store, features)

    unsafe = sorted(_UNSAFE_EXACT_SEED_SURFACES)
    placeholders = ", ".join("?" for _ in unsafe)
    connection.execute(
        f"""
        CREATE OR REPLACE TABLE splink_subjects AS
        WITH base AS (
            SELECT *, count(*) OVER (
                PARTITION BY domain, normalized_surface
            ) AS exact_surface_count
            FROM local_subjects
        )
        SELECT
            subject_id,
            normalized_surface,
            aliases,
            identity_anchors,
            relation_anchors,
            domain,
            episode,
            scene_id,
            CASE
                WHEN exact_surface_count >= 2
                 AND surface NOT IN ({placeholders})
                THEN domain || ':' || normalized_surface
                ELSE NULL
            END AS seed_entity_id
        FROM base
        """,
        unsafe,
    )
    seed_labelled_subject_count, seed_entity_count = connection.execute(
        """
        SELECT count(seed_entity_id), count(DISTINCT seed_entity_id)
        FROM splink_subjects
        """
    ).fetchone()

    linker = create_full_pair_linker(
        connection,
        "splink_subjects",
        probability_two_random_records_match=0.02,
        exhaustive_within_domain=True,
    )
    linker.training.estimate_u_using_random_sampling(max_pairs=1_000_000, seed=17)
    linker.training.estimate_m_from_label_column("seed_entity_id")
    predictions = predict_all_pairs(linker)

    connection.execute("DELETE FROM pair_scores WHERE model_version = ?", [model_version])
    scored_rows: list[tuple[str, str, str, float, float, str]] = []
    state_counts: dict[str, int] = {}
    probabilities: list[float] = []
    for prediction in predictions:
        left_id = str(prediction["subject_id_l"])
        right_id = str(prediction["subject_id_r"])
        if right_id < left_id:
            left_id, right_id = right_id, left_id
        probability = float(prediction["match_probability"])
        weight = float(prediction["match_weight"])
        state = _terminal_state(probability)
        state_counts[state.value] = state_counts.get(state.value, 0) + 1
        probabilities.append(probability)
        scored_rows.append(
            (left_id, right_id, model_version, probability, weight, state.value)
        )
    connection.executemany("INSERT INTO pair_scores VALUES (?, ?, ?, ?, ?, ?)", scored_rows)
    if scored_rows:
        connection.executemany(
            "INSERT OR REPLACE INTO pair_audit VALUES (?, ?, ?, ?, ?, ?)",
            [
                (left_id, right_id, "aec-pair-v1", "SCORED", "SEAL", store.next_commit_seq())
                for left_id, right_id, _, _, _, _ in scored_rows
            ],
        )

    probabilities.sort()
    def quantile(fraction: float) -> float:
        if not probabilities:
            return 0.0
        index = round((len(probabilities) - 1) * fraction)
        return probabilities[index]

    return ScoringReport(
        subject_count=len(subjects),
        pair_count_by_domain=pair_count_by_domain(subjects),
        exhaustive_pair_count=len(features),
        splink_prediction_count=len(predictions),
        seed_labelled_subject_count=int(seed_labelled_subject_count),
        seed_entity_count=int(seed_entity_count),
        terminal_state_counts=state_counts,
        probability_quantiles={
            "p00": quantile(0),
            "p50": quantile(0.5),
            "p90": quantile(0.9),
            "p99": quantile(0.99),
            "p100": quantile(1),
        },
    )
