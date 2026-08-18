from __future__ import annotations

from collections import defaultdict
from itertools import combinations

from rapidfuzz import fuzz
from rapidfuzz.distance import JaroWinkler

from .contracts import LocalSubjectRecord, PairFeatures
from .normalization import normalize_set, normalize_surface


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
            left_surface = normalize_surface(left.surface)
            right_surface = normalize_surface(right.surface)
            left_aliases = normalize_set((left.surface, *left.aliases))
            right_aliases = normalize_set((right.surface, *right.aliases))
            left_identity = normalize_set(left.identity_anchors)
            right_identity = normalize_set(right.identity_anchors)
            left_relations = normalize_set(left.relation_anchors)
            right_relations = normalize_set(right.relation_anchors)
            rows.append(
                PairFeatures(
                    left_id=left.subject_id,
                    right_id=right.subject_id,
                    domain=domain,
                    normalized_surface_left=left_surface,
                    normalized_surface_right=right_surface,
                    exact_surface=left_surface == right_surface,
                    alias_overlap=len(left_aliases & right_aliases),
                    identity_anchor_overlap=len(left_identity & right_identity),
                    relation_anchor_overlap=len(left_relations & right_relations),
                    rapidfuzz_ratio=fuzz.ratio(left_surface, right_surface) / 100.0,
                    rapidfuzz_wratio=fuzz.WRatio(left_surface, right_surface) / 100.0,
                    rapidfuzz_partial_ratio=fuzz.partial_ratio(
                        left_surface,
                        right_surface,
                    ) / 100.0,
                    jaro_winkler=JaroWinkler.normalized_similarity(
                        left_surface,
                        right_surface,
                    ),
                    common_suffix_length=_common_suffix_length(
                        left_surface,
                        right_surface,
                    ),
                    same_scene=left.scene_id == right.scene_id,
                    episode_distance=abs(left.episode - right.episode),
                )
            )
    return rows
