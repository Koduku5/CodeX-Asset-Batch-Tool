from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass
from itertools import combinations
import math
import re
from typing import Mapping

import numpy as np
from rapidfuzz import fuzz, process
from rapidfuzz.distance import JaroWinkler

from .contracts import LocalSubjectRecord, PairFeatures, PairTerminalState
from .normalization import normalize_set, normalize_surface


PAIR_MODEL_INPUT_VERSION = "aec-pair-v1"
TYPED_PAIR_SCHEMA_VERSION = "aec-typed-pair-v4"
LOCAL_PAIR_RULE_VERSION = "local-rules-v4"
_DESCRIPTIVE_ACTOR_RE = re.compile(
    r"(?:的人|身影|来客|陌生人|蒙面人|黑衣人)$"
)
_GENERIC_ACTOR_SURFACES = {
    "人", "男人", "女人", "老人", "孩子", "男孩", "女孩", "男子", "女子",
}

_GENERIC_NON_ACTOR_SURFACES = {
    "门", "窗", "桌", "椅", "手机", "电话", "钥匙", "文件", "记录", "纸",
    "车", "汽车", "房间", "办公室", "走廊", "大厅", "街道", "仓库", "建筑",
}


@dataclass(frozen=True, slots=True)
class NormalizedPairSubject:
    """Pairwise-only values derived once per local subject.

    A subject participates in O(n) compatible pairs.  Re-normalizing its
    surface, aliases, anchors, and block ordinals for every edge was therefore
    an avoidable O(n²) Python cost even after fuzzy scoring moved into
    RapidFuzz's C API.
    """

    surface: str
    feature_aliases: frozenset[str]
    specific_aliases: frozenset[str]
    identity_anchors: frozenset[str]
    relation_anchors: frozenset[str]
    block_ordinals: frozenset[int]
    descriptive_actor: bool


def normalize_pair_subject(record: LocalSubjectRecord) -> NormalizedPairSubject:
    surface = normalize_surface(record.surface)
    specific_aliases = set(normalize_set(record.aliases))
    specific_aliases.discard(surface)
    block_ordinals: set[int] = set()
    for block_id in record.evidence_block_ids:
        match = re.search(r"-B(\d+)$", str(block_id))
        if match:
            block_ordinals.add(int(match.group(1)))
    return NormalizedPairSubject(
        surface=surface,
        feature_aliases=frozenset(normalize_set((record.surface, *record.aliases))),
        specific_aliases=frozenset(specific_aliases),
        identity_anchors=frozenset(normalize_set(record.identity_anchors)),
        relation_anchors=frozenset(normalize_set(record.relation_anchors)),
        block_ordinals=frozenset(block_ordinals),
        descriptive_actor=bool(_DESCRIPTIVE_ACTOR_RE.search(surface)),
    )


def _common_suffix_length(left: str, right: str) -> int:
    length = 0
    for left_character, right_character in zip(reversed(left), reversed(right)):
        if left_character != right_character:
            break
        length += 1
    return length


def pair_count_by_domain(records: list[LocalSubjectRecord]) -> dict[str, int]:
    counts: dict[str, int] = defaultdict(int)
    for record in records:
        counts[record.domain] += 1
    return {domain: count * (count - 1) // 2 for domain, count in counts.items()}


def build_exhaustive_pair_features(
    records: list[LocalSubjectRecord],
) -> list[PairFeatures]:
    """Compare every record pair inside a broad identity-compatible domain."""

    by_domain: dict[str, list[LocalSubjectRecord]] = defaultdict(list)
    for record in records:
        by_domain[record.domain].append(record)

    rows: list[PairFeatures] = []
    for domain, domain_records in sorted(by_domain.items()):
        for left, right in combinations(sorted(domain_records, key=lambda item: item.subject_id), 2):
            rows.append(build_pair_feature(left, right, domain=domain))
    return rows


def build_pair_feature(
    left: LocalSubjectRecord,
    right: LocalSubjectRecord,
    *,
    domain: str | None = None,
) -> PairFeatures:
    """Build one canonical compatible-domain comparison without blocking."""

    if left.domain != right.domain:
        raise ValueError("Pair features require compatible domains")
    if right.subject_id < left.subject_id:
        left, right = right, left
    left_surface = normalize_surface(left.surface)
    right_surface = normalize_surface(right.surface)
    left_aliases = normalize_set((left.surface, *left.aliases))
    right_aliases = normalize_set((right.surface, *right.aliases))
    left_identity = normalize_set(left.identity_anchors)
    right_identity = normalize_set(right.identity_anchors)
    left_relations = normalize_set(left.relation_anchors)
    right_relations = normalize_set(right.relation_anchors)
    return PairFeatures(
        left_id=left.subject_id,
        right_id=right.subject_id,
        domain=domain or left.domain,
        normalized_surface_left=left_surface,
        normalized_surface_right=right_surface,
        exact_surface=left_surface == right_surface,
        alias_overlap=len(left_aliases & right_aliases),
        identity_anchor_overlap=len(left_identity & right_identity),
        relation_anchor_overlap=len(left_relations & right_relations),
        rapidfuzz_ratio=fuzz.ratio(left_surface, right_surface) / 100.0,
        rapidfuzz_wratio=fuzz.WRatio(left_surface, right_surface) / 100.0,
        rapidfuzz_partial_ratio=fuzz.partial_ratio(left_surface, right_surface) / 100.0,
        jaro_winkler=JaroWinkler.normalized_similarity(left_surface, right_surface),
        common_suffix_length=_common_suffix_length(left_surface, right_surface),
        same_scene=left.scene_id == right.scene_id,
        episode_distance=abs(left.episode - right.episode),
    )


def build_pair_features_batch(
    pairs: list[tuple[LocalSubjectRecord, LocalSubjectRecord]],
    *,
    workers: int = 1,
    normalized_subjects: Mapping[str, NormalizedPairSubject] | None = None,
) -> list[PairFeatures]:
    """Build an ordered pair batch with RapidFuzz's C-API vector path.

    This is semantically identical to calling :func:`build_pair_feature` for
    each pair.  It does not block, rank, approximate, quantize, or omit a pair;
    it only removes Python call overhead for the four string scorers.  Float64
    is intentional because identity thresholds must retain the scalar path's
    precision.
    """

    if not pairs:
        return []

    ordered_pairs: list[tuple[LocalSubjectRecord, LocalSubjectRecord]] = []
    normalization_cache = dict(normalized_subjects or {})

    def normalized(record: LocalSubjectRecord) -> NormalizedPairSubject:
        cached = normalization_cache.get(record.subject_id)
        if cached is None:
            cached = normalize_pair_subject(record)
            normalization_cache[record.subject_id] = cached
        return cached

    left_surfaces: list[str] = []
    right_surfaces: list[str] = []
    for left, right in pairs:
        if left.domain != right.domain:
            raise ValueError("Pair features require compatible domains")
        if right.subject_id < left.subject_id:
            left, right = right, left
        ordered_pairs.append((left, right))
        left_normalized = normalized(left)
        right_normalized = normalized(right)
        left_surfaces.append(left_normalized.surface)
        right_surfaces.append(right_normalized.surface)

    ratio_scores = process.cpdist(
        left_surfaces,
        right_surfaces,
        scorer=fuzz.ratio,
        dtype=np.float64,
        workers=workers,
    )
    wratio_scores = process.cpdist(
        left_surfaces,
        right_surfaces,
        scorer=fuzz.WRatio,
        dtype=np.float64,
        workers=workers,
    )
    partial_scores = process.cpdist(
        left_surfaces,
        right_surfaces,
        scorer=fuzz.partial_ratio,
        dtype=np.float64,
        workers=workers,
    )
    jaro_scores = process.cpdist(
        left_surfaces,
        right_surfaces,
        scorer=JaroWinkler.normalized_similarity,
        dtype=np.float64,
        workers=workers,
    )

    features: list[PairFeatures] = []
    for index, (left, right) in enumerate(ordered_pairs):
        left_surface = left_surfaces[index]
        right_surface = right_surfaces[index]
        left_normalized = normalization_cache[left.subject_id]
        right_normalized = normalization_cache[right.subject_id]
        features.append(PairFeatures(
            left_id=left.subject_id,
            right_id=right.subject_id,
            domain=left.domain,
            normalized_surface_left=left_surface,
            normalized_surface_right=right_surface,
            exact_surface=left_surface == right_surface,
            alias_overlap=len(
                left_normalized.feature_aliases & right_normalized.feature_aliases
            ),
            identity_anchor_overlap=len(
                left_normalized.identity_anchors & right_normalized.identity_anchors
            ),
            relation_anchor_overlap=len(
                left_normalized.relation_anchors & right_normalized.relation_anchors
            ),
            rapidfuzz_ratio=float(ratio_scores[index]) / 100.0,
            rapidfuzz_wratio=float(wratio_scores[index]) / 100.0,
            rapidfuzz_partial_ratio=float(partial_scores[index]) / 100.0,
            jaro_winkler=float(jaro_scores[index]),
            common_suffix_length=_common_suffix_length(left_surface, right_surface),
            same_scene=left.scene_id == right.scene_id,
            episode_distance=abs(left.episode - right.episode),
        ))
    return features


def score_local_pair(
    feature: PairFeatures,
    left: LocalSubjectRecord,
    right: LocalSubjectRecord,
    *,
    normalized_subjects: Mapping[str, NormalizedPairSubject] | None = None,
) -> tuple[float, float, PairTerminalState]:
    """Classify local identity evidence without treating an extra's role as a name."""

    if normalized_subjects is None:
        left_normalized = normalize_pair_subject(left)
        right_normalized = normalize_pair_subject(right)
        left_surface = left_normalized.surface
        alias_same = bool(
            left_normalized.specific_aliases & right_normalized.specific_aliases
            or left_surface in right_normalized.specific_aliases
            or right_normalized.surface in left_normalized.specific_aliases
        )
        nearby_descriptive = (
            feature.domain == "actor"
            and feature.same_scene
            and left_normalized.descriptive_actor != right_normalized.descriptive_actor
            and (
                right.source_category != "extra"
                if left_normalized.descriptive_actor else left.source_category != "extra"
            )
            and bool(left_normalized.block_ordinals)
            and bool(right_normalized.block_ordinals)
            and min(
                abs(a - b)
                for a in left_normalized.block_ordinals
                for b in right_normalized.block_ordinals
            ) <= 1
        )
    else:
        left_normalized = normalized_subjects[left.subject_id]
        right_normalized = normalized_subjects[right.subject_id]
        left_surface = left_normalized.surface
        alias_same = bool(
            left_normalized.specific_aliases & right_normalized.specific_aliases
            or left_surface in right_normalized.specific_aliases
            or right_normalized.surface in left_normalized.specific_aliases
        )
        nearby_descriptive = (
            feature.domain == "actor"
            and feature.same_scene
            and left_normalized.descriptive_actor != right_normalized.descriptive_actor
            and (
                right.source_category != "extra"
                if left_normalized.descriptive_actor else left.source_category != "extra"
            )
            and bool(left_normalized.block_ordinals)
            and bool(right_normalized.block_ordinals)
            and min(
                abs(a - b)
                for a in left_normalized.block_ordinals
                for b in right_normalized.block_ordinals
            ) <= 1
        )

    if feature.identity_anchor_overlap > 0:
        return 0.999, 12.0, PairTerminalState.AUTO_SAME
    if alias_same:
        probability = 0.82
        return (
            probability,
            math.log(probability / (1.0 - probability)),
            PairTerminalState.AMBIGUOUS,
        )
    if feature.exact_surface:
        if feature.domain == "actor" and (left_surface in _GENERIC_ACTOR_SURFACES
                or left.source_category == "extra" or right.source_category == "extra"):
            return 0.5, 0.0, PairTerminalState.AMBIGUOUS
        if feature.domain == "actor":
            # A stable, non-generic character name remains a reliable unique
            # anchor. Descriptive/generic bodies never hard-merge by spelling.
            return 0.998, 10.0, PairTerminalState.AUTO_SAME
        if left_surface in _GENERIC_NON_ACTOR_SURFACES:
            # Repeated ordinary props and generic places are independent
            # instances unless the script supplies an identity anchor. Keeping
            # them in the exhaustive ledger does not make them an Agent job.
            return 0.001, -10.0, PairTerminalState.AUTO_DIFFERENT
        # Distinctive objects/places can be recurring assets, but exact surface
        # alone is not a safe identity assertion. Route only this real gray
        # area to pair adjudication instead of creating a dense MUST_LINK clique.
        return 0.62, math.log(0.62 / 0.38), PairTerminalState.AMBIGUOUS
    if nearby_descriptive:
        probability = 0.58
        return (
            probability,
            math.log(probability / (1.0 - probability)),
            PairTerminalState.AMBIGUOUS,
        )
    strong_actor_name = (
        feature.domain == "actor"
        and left.source_category != "extra"
        and right.source_category != "extra"
        and (feature.rapidfuzz_wratio >= 0.92 or feature.jaro_winkler >= 0.93)
    )
    if strong_actor_name:
        probability = 0.62
        return (
            probability,
            math.log(probability / (1.0 - probability)),
            PairTerminalState.AMBIGUOUS,
        )
    return 0.001, -10.0, PairTerminalState.AUTO_DIFFERENT
