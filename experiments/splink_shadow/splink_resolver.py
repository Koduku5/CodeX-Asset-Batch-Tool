"""Offline-only Splink adapter; never imported by the production engine."""

from __future__ import annotations

from typing import Any

import duckdb
import splink.comparison_library as comparison_library
from splink import DuckDBAPI, Linker, SettingsCreator, block_on


def create_full_pair_linker(
    connection: duckdb.DuckDBPyConnection,
    table_name: str,
    *,
    probability_two_random_records_match: float = 0.01,
    exhaustive_within_domain: bool = True,
) -> Linker:
    """Create an unblocked linker.

    This is intentional for the expected screenplay scale. A caller must inspect
    the pair budget before using this function on a larger dataset.
    """

    settings = SettingsCreator(
        link_type="dedupe_only",
        unique_id_column_name="subject_id",
        probability_two_random_records_match=probability_two_random_records_match,
        blocking_rules_to_generate_predictions=(
            [block_on("domain")] if exhaustive_within_domain else []
        ),
        comparisons=[
            comparison_library.JaroWinklerAtThresholds(
                "normalized_surface",
                [0.95, 0.85, 0.70],
            ),
            comparison_library.ArrayIntersectAtSizes("aliases", [2, 1]),
            comparison_library.ArrayIntersectAtSizes("identity_anchors", [2, 1]),
            comparison_library.ArrayIntersectAtSizes("relation_anchors", [2, 1]),
            comparison_library.ExactMatch("domain"),
        ],
        retain_matching_columns=True,
        retain_intermediate_calculation_columns=True,
        additional_columns_to_retain=["episode", "scene_id"],
    )
    return Linker(table_name, settings, DuckDBAPI(connection=connection))


def train_from_gold_column(
    linker: Linker,
    *,
    gold_entity_column: str,
    max_random_pairs: int = 1_000_000,
    seed: int = 17,
) -> None:
    linker.training.estimate_u_using_random_sampling(
        max_pairs=max_random_pairs,
        seed=seed,
    )
    linker.training.estimate_m_from_label_column(gold_entity_column)


def predict_all_pairs(linker: Linker) -> list[dict[str, Any]]:
    """Return every scored pair; filtering belongs to the terminal-state stage."""

    predictions = linker.inference.predict(
        threshold_match_probability=None,
        threshold_match_weight=None,
    )
    return predictions.as_record_dict()
