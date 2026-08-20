from __future__ import annotations

import argparse
import json
import tempfile
from dataclasses import asdict
from pathlib import Path

from engine.asset_evidence_compiler.constraint_solver import solve_consistent_partition
from engine.asset_evidence_compiler.contracts import (
    ConstraintKind,
    HardConstraint,
    LocalSubjectRecord,
    PairTerminalState,
)
from engine.asset_evidence_compiler.normalization import normalize_surface
from engine.asset_evidence_compiler.pairwise import (
    build_exhaustive_pair_features,
    pair_count_by_domain,
)
from engine.asset_evidence_compiler.store import EvidenceStore

from .evidence_graph import ambiguous_components, build_resolution_graph
from .splink_resolver import create_full_pair_linker, predict_all_pairs, train_from_gold_column


def _subjects() -> list[LocalSubjectRecord]:
    common = ("左眉短白痕", "敲三下", "右手红线", "先观察出口")
    return [
        LocalSubjectRecord(
            "A1",
            "P01",
            1,
            "EP001-S001",
            "actor",
            "灰雀",
            identity_anchors=common,
            relation_anchors=("周小满", "夜航局"),
            evidence_block_ids=("EP001-S001-B006",),
        ),
        LocalSubjectRecord(
            "A2",
            "P02",
            2,
            "EP002-S001",
            "actor",
            "砚台",
            identity_anchors=("敲三下", "魏鹤旧徒弟"),
            relation_anchors=("魏鹤", "周小满"),
            evidence_block_ids=("EP002-S001-B004",),
        ),
        LocalSubjectRecord(
            "A3",
            "P03",
            5,
            "EP005-S001",
            "actor",
            "梁师傅",
            aliases=("夜签人",),
            identity_anchors=("敲三下", "右手红线"),
            relation_anchors=("苏绮", "夜航局"),
            evidence_block_ids=("EP005-S001-B003",),
        ),
        LocalSubjectRecord(
            "A4",
            "P04",
            7,
            "EP007-S001",
            "actor",
            "沈砚",
            aliases=("灰雀", "砚台", "七哥", "梁师傅", "夜签人"),
            identity_anchors=common,
            relation_anchors=("苏绮", "周小满", "夜航局"),
            evidence_block_ids=("EP007-S001-B007",),
        ),
        LocalSubjectRecord(
            "N1",
            "P02",
            2,
            "EP002-S001",
            "actor",
            "周七",
            aliases=("七哥",),
            relation_anchors=("周小满",),
            evidence_block_ids=("EP002-S001-B011",),
        ),
        LocalSubjectRecord(
            "N2",
            "P03",
            3,
            "EP003-S001",
            "actor",
            "七哥",
            identity_anchors=("先观察出口",),
            relation_anchors=("白蔷薇",),
            evidence_block_ids=("EP003-S001-B006",),
        ),
        LocalSubjectRecord(
            "B1",
            "P02",
            2,
            "EP002-S001",
            "actor",
            "苏绮",
            aliases=("洛小姐",),
            relation_anchors=("沈砚", "夜航局"),
            evidence_block_ids=("EP002-S001-B014",),
        ),
        LocalSubjectRecord(
            "B2",
            "P04",
            4,
            "EP004-S001",
            "actor",
            "洛小姐",
            aliases=("苏绮",),
            relation_anchors=("沈砚",),
            evidence_block_ids=("EP004-S001-B003",),
        ),
    ]


def run_prototype(run_directory: Path) -> dict[str, object]:
    store = EvidenceStore(run_directory)
    store.initialize()
    subjects = _subjects()
    pair_features = build_exhaustive_pair_features(subjects)

    connection = store.connection
    connection.execute(
        """
        CREATE OR REPLACE TABLE prototype_subjects (
            subject_id VARCHAR,
            normalized_surface VARCHAR,
            aliases VARCHAR[],
            identity_anchors VARCHAR[],
            relation_anchors VARCHAR[],
            domain VARCHAR,
            episode INTEGER,
            scene_id VARCHAR,
            gold_entity_id VARCHAR
        )
        """
    )
    gold = {
        "A1": "ENTITY_SHEN_YAN",
        "A2": "ENTITY_SHEN_YAN",
        "A3": "ENTITY_SHEN_YAN",
        "A4": "ENTITY_SHEN_YAN",
        "N1": "ENTITY_ZHOU_QI",
        "N2": "ENTITY_SHEN_YAN",
        "B1": "ENTITY_SU_QI",
        "B2": "ENTITY_SU_QI",
    }
    connection.executemany(
        "INSERT INTO prototype_subjects "
        "(subject_id, normalized_surface, aliases, identity_anchors, relation_anchors, "
        "domain, episode, scene_id, gold_entity_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
            (
                subject.subject_id,
                normalize_surface(subject.surface),
                list(subject.aliases),
                list(subject.identity_anchors),
                list(subject.relation_anchors),
                subject.domain,
                subject.episode,
                subject.scene_id,
                gold[subject.subject_id],
            )
            for subject in subjects
        ],
    )

    linker = create_full_pair_linker(connection, "prototype_subjects")
    train_from_gold_column(linker, gold_entity_column="gold_entity_id", max_random_pairs=1000)
    splink_predictions = predict_all_pairs(linker)

    # The prototype keeps all Splink predictions. These permissive states only
    # exercise graph construction; calibrated production thresholds come later.
    pair_states: list[tuple[str, str, PairTerminalState, float]] = []
    probability_by_pair: dict[tuple[str, str], float] = {}
    for prediction in splink_predictions:
        left_id = str(prediction["subject_id_l"])
        right_id = str(prediction["subject_id_r"])
        probability = float(prediction["match_probability"])
        probability_by_pair[(left_id, right_id)] = probability
        if probability >= 0.90:
            state = PairTerminalState.AUTO_SAME
        elif probability >= 0.20:
            state = PairTerminalState.AMBIGUOUS
        else:
            state = PairTerminalState.AUTO_DIFFERENT
        pair_states.append((left_id, right_id, state, probability))

    constraints = [
        HardConstraint(
            "A1",
            "A4",
            ConstraintKind.MUST_LINK,
            "第7集身份揭示把灰雀与沈砚明确连接",
            ("EP007-S001-B007",),
        ),
        HardConstraint(
            "A2",
            "A4",
            ConstraintKind.MUST_LINK,
            "第7集身份揭示把砚台与沈砚明确连接",
            ("EP007-S001-B007",),
        ),
        HardConstraint(
            "A3",
            "A4",
            ConstraintKind.MUST_LINK,
            "第7集身份揭示把梁师傅与沈砚明确连接",
            ("EP007-S001-B007",),
        ),
        HardConstraint(
            "N1",
            "N2",
            ConstraintKind.CANNOT_LINK,
            "两个七哥来自不同语境和独立身份事实",
            ("EP002-S001-B011", "EP003-S001-B006"),
        ),
    ]
    graph = build_resolution_graph(subjects, pair_states, constraints)
    components = ambiguous_components(graph)

    pair_weights: dict[tuple[str, str], int] = {}
    for feature in pair_features:
        weight = (
            feature.alias_overlap * 80
            + feature.identity_anchor_overlap * 50
            + feature.relation_anchor_overlap * 20
            + round(feature.jaro_winkler * 20)
            - 20
        )
        pair_weights[(feature.left_id, feature.right_id)] = weight
    solution = solve_consistent_partition(
        [subject.subject_id for subject in subjects],
        pair_weights,
        constraints,
    )

    store.index_evidence(
        evidence_id="EP007-S001-B007",
        evidence_type="block",
        raw_text="顾长川：灰雀、砚台、七哥、梁师傅、夜签人。你到底想让他们叫你哪个名字？男人：沈砚。",
        commit_seq=store.next_commit_seq(),
    )
    store.index_surface(subject_id="A4", surface="沈砚")
    fts_hits = store.search_evidence("梁师傅")
    exact_hits = store.exact_surface_ids("沈砚")
    store.close()

    return {
        "subjectCount": len(subjects),
        "pairCountByDomain": pair_count_by_domain(subjects),
        "exhaustivePairCount": len(pair_features),
        "splinkPredictionCount": len(splink_predictions),
        "networkxComponentCount": len(components),
        "cpSatClusters": solution.clusters,
        "cpSatObjective": solution.objective_value,
        "ftsHitCount": len(fts_hits),
        "exactShortSurfaceHits": exact_hits,
        "samplePairFeature": asdict(pair_features[0]),
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--run-directory", type=Path)
    arguments = parser.parse_args()
    if arguments.run_directory is None:
        with tempfile.TemporaryDirectory(prefix="asset-evidence-compiler-") as temporary:
            report = run_prototype(Path(temporary))
    else:
        report = run_prototype(arguments.run_directory)
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
