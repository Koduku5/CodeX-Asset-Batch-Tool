from __future__ import annotations

import json
import math
import re
from dataclasses import asdict, dataclass
from typing import Any

import pandas as pd

from .contracts import LocalSubjectRecord, PairFeatures, PairTerminalState
from .normalization import normalize_set, normalize_surface
from .pairwise import build_exhaustive_pair_features, pair_count_by_domain
from .store import EvidenceStore


LOCAL_PAIR_MODEL_VERSION = "local-rules-v3"
_DESCRIPTIVE_ACTOR_RE = re.compile(
    r"(?:的人|身影|来客|陌生人|蒙面人|黑衣人)$"
)
_GENERIC_ACTOR_SURFACES = {
    "人", "男人", "女人", "老人", "孩子", "男孩", "女孩", "男子", "女子",
}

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
    model_input_version: str = "aec-pair-v1",
) -> None:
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


def _specific_alias_overlap(left: LocalSubjectRecord, right: LocalSubjectRecord) -> bool:
    left_surface = normalize_surface(left.surface)
    right_surface = normalize_surface(right.surface)
    left_aliases = set(normalize_set(left.aliases))
    right_aliases = set(normalize_set(right.aliases))
    left_aliases.discard(left_surface)
    right_aliases.discard(right_surface)
    return bool(
        left_aliases & right_aliases
        or left_surface in right_aliases
        or right_surface in left_aliases
    )


def _block_ordinals(record: LocalSubjectRecord) -> set[int]:
    ordinals: set[int] = set()
    for block_id in record.evidence_block_ids:
        match = re.search(r"-B(\d+)$", str(block_id))
        if match:
            ordinals.add(int(match.group(1)))
    return ordinals


def _nearby_descriptive_actor_pair(
    feature: PairFeatures,
    left: LocalSubjectRecord,
    right: LocalSubjectRecord,
) -> bool:
    if feature.domain != "actor" or not feature.same_scene:
        return False
    descriptive = (
        bool(_DESCRIPTIVE_ACTOR_RE.search(normalize_surface(left.surface))),
        bool(_DESCRIPTIVE_ACTOR_RE.search(normalize_surface(right.surface))),
    )
    if descriptive[0] == descriptive[1]:
        return False
    specific = right if descriptive[0] else left
    if specific.source_category == "extra":
        return False
    left_ordinals = _block_ordinals(left)
    right_ordinals = _block_ordinals(right)
    return bool(
        left_ordinals
        and right_ordinals
        and min(abs(a - b) for a in left_ordinals for b in right_ordinals) <= 1
    )


def _local_terminal(
    feature: PairFeatures,
    left: LocalSubjectRecord,
    right: LocalSubjectRecord,
) -> tuple[float, float, PairTerminalState]:
    left_surface = normalize_surface(left.surface)
    right_surface = normalize_surface(right.surface)
    alias_same = _specific_alias_overlap(left, right)

    # Explicit identity anchors are deterministic positive evidence. Aliases
    # are extracted semantic claims and may be misattached or shared; they are
    # candidate edges for the adjudicator, never hard must-links by themselves.
    if feature.identity_anchor_overlap > 0:
        return 0.999, 12.0, PairTerminalState.AUTO_SAME
    if alias_same:
        probability = 0.82
        return probability, math.log(probability / (1.0 - probability)), PairTerminalState.AMBIGUOUS
    # Exact named surfaces share a production-reference identity. Bare actor
    # descriptions such as “男人” are not identity proof in either direction:
    # the same screenplay can deliberately carry one unnamed character through
    # several scenes before revealing a name.  Keep those pairs in the bounded
    # adjudication graph instead of hard-splitting the chain locally.
    if feature.exact_surface:
        if feature.domain == "actor" and left_surface in _GENERIC_ACTOR_SURFACES:
            probability = 0.5
            return probability, 0.0, PairTerminalState.AMBIGUOUS
        return 0.998, 10.0, PairTerminalState.AUTO_SAME

    # Descriptive continuations are admitted to one small identity component,
    # not silently declared SAME or DIFFERENT. This is the all-different-name
    # audit path for phrases such as “穿过它的人”.
    if _nearby_descriptive_actor_pair(feature, left, right):
        probability = 0.58
        return probability, math.log(probability / (1.0 - probability)), PairTerminalState.AMBIGUOUS

    # Only a strong *actor-name* near-match remains an online identity grey
    # edge. Shared relation predicates describe context (e.g. both "wears")
    # and must never manufacture identity ambiguity for props or scene parts.
    strong_actor_name = (
        feature.domain == "actor"
        and left.source_category != "extra"
        and right.source_category != "extra"
        and (feature.rapidfuzz_wratio >= 0.92 or feature.jaro_winkler >= 0.93)
    )
    if strong_actor_name:
        probability = 0.62
        return probability, math.log(probability / (1.0 - probability)), PairTerminalState.AMBIGUOUS

    # No Top-K: every remaining compatible-domain pair receives an audited
    # local DIFFERENT candidate and is sealed after CP-SAT.
    return 0.001, -10.0, PairTerminalState.AUTO_DIFFERENT


def score_all_pairs(
    store: EvidenceStore,
    *,
    model_version: str = LOCAL_PAIR_MODEL_VERSION,
) -> ScoringReport:
    """Score the online exhaustive matrix without training or invoking Splink."""

    subjects = _load_subjects(store)
    subject_by_id = {row.subject_id: row for row in subjects}
    features = build_exhaustive_pair_features(subjects)
    connection = store.connection
    existing_feature_count = int(connection.execute(
        "SELECT count(*) FROM pair_features WHERE model_input_version = 'aec-pair-v1'"
    ).fetchone()[0])
    if existing_feature_count == 0:
        feature_frame = pd.DataFrame.from_records([
            {
                "left_id": row.left_id, "right_id": row.right_id, "domain": row.domain,
                "features": json.dumps(asdict(row), ensure_ascii=False),
                "model_input_version": "aec-pair-v1",
            }
            for row in features
        ])
        if not feature_frame.empty:
            connection.register("_local_pair_features", feature_frame)
            try:
                connection.execute(
                    "INSERT INTO pair_features SELECT left_id, right_id, domain, features, "
                    "model_input_version FROM _local_pair_features"
                )
            finally:
                connection.unregister("_local_pair_features")
    else:
        verify_pair_feature_coverage(store, features)

    connection.execute("DELETE FROM pair_scores WHERE model_version = ?", [model_version])
    scored_rows: list[tuple[str, str, str, float, float, str]] = []
    states: dict[str, int] = {}
    probabilities: list[float] = []
    for feature in features:
        probability, weight, state = _local_terminal(
            feature, subject_by_id[feature.left_id], subject_by_id[feature.right_id]
        )
        probabilities.append(probability)
        states[state.value] = states.get(state.value, 0) + 1
        scored_rows.append((
            feature.left_id, feature.right_id, model_version,
            probability, weight, state.value,
        ))
    if scored_rows:
        score_frame = pd.DataFrame.from_records(
            scored_rows,
            columns=[
                "left_id", "right_id", "model_version", "match_probability",
                "match_weight", "terminal_state",
            ],
        )
        connection.register("_local_pair_scores", score_frame)
        try:
            connection.execute(
                "INSERT INTO pair_scores SELECT left_id, right_id, model_version, "
                "match_probability, match_weight, terminal_state FROM _local_pair_scores"
            )
        finally:
            connection.unregister("_local_pair_scores")
        audit_commit_seq = store.next_commit_seq()
        connection.execute(
            "UPDATE pair_audit SET state = 'SCORED_LOCAL', source_packet_id = 'ONLINE_LOCAL', "
            "commit_seq = ? WHERE model_input_version = 'aec-pair-v1'",
            [audit_commit_seq],
        )

    probabilities.sort()

    def quantile(fraction: float) -> float:
        if not probabilities:
            return 0.0
        return probabilities[round((len(probabilities) - 1) * fraction)]

    return ScoringReport(
        subject_count=len(subjects),
        pair_count_by_domain=pair_count_by_domain(subjects),
        exhaustive_pair_count=len(features),
        local_prediction_count=len(scored_rows),
        splink_prediction_count=0,
        seed_labelled_subject_count=0,
        seed_entity_count=0,
        terminal_state_counts=dict(sorted(states.items())),
        probability_quantiles={
            "p00": quantile(0), "p50": quantile(0.5), "p90": quantile(0.9),
            "p99": quantile(0.99), "p100": quantile(1),
        },
    )
