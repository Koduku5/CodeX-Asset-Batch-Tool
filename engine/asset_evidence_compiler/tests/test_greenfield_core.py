from __future__ import annotations

import tempfile
import unittest
from collections import Counter
from pathlib import Path
from unittest.mock import patch

from engine.asset_evidence_compiler.constraint_solver import (
    PartitionNotOptimalError,
    solve_consistent_partition,
)
from engine.asset_evidence_compiler.adjudication_validation import preserve_continuity_ambiguities
from engine.asset_evidence_compiler.component_builder import (
    _is_containment_identity_candidate,
    _is_related_object_pair,
)
from engine.asset_evidence_compiler.contracts import (
    AppearanceRecord,
    ConstraintKind,
    HardConstraint,
    LocalSubjectRecord,
    PresenceMode,
)
from engine.asset_evidence_compiler.pairwise import (
    build_exhaustive_pair_features,
    build_pair_feature,
    build_pair_features_batch,
)
from engine.asset_evidence_compiler.prototype import run_prototype
from engine.asset_evidence_compiler.receipt_validation import validate_observation_receipt
from engine.asset_evidence_compiler.ingestion import ingest_receipt
from engine.asset_evidence_compiler.entity_materialization import _canonical_surface
from engine.asset_evidence_compiler.observation_prompt import build_observation_prompt
from engine.asset_evidence_compiler.rule_snapshot import snapshot_rule_sources
from engine.asset_evidence_compiler.screenplay_parser import (
    build_scene_packets,
    parse_screenplay_markdown,
)
from engine.asset_evidence_compiler.store import EvidenceStore


class GreenfieldCoreTest(unittest.TestCase):
    def test_adjacent_physical_object_continuity_cannot_silently_become_different(self) -> None:
        component = {
            "hardConstraints": [],
            "members": [
                {"subjectId": "A", "evidence": [{"blockId": "EP004-S003-B0002"}]},
                {"subjectId": "B", "evidence": [{"blockId": "EP005-S002-B0004"}]},
            ],
            "scoredEdges": [{
                "leftId": "A", "rightId": "B", "terminalState": "AMBIGUOUS",
                "features": {
                    "domain": "object", "episode_distance": 1,
                    "relation_anchor_overlap": 1, "rapidfuzz_partial_ratio": 2 / 3,
                    "normalized_surface_left": "烧焦的调度记录页",
                    "normalized_surface_right": "烧焦账页",
                },
            }],
        }
        separated = {
            "entityGroups": [
                {"groupKey": "one", "memberIds": ["A"]},
                {"groupKey": "two", "memberIds": ["B"]},
            ],
            "unresolvedPairs": [],
        }
        effective = preserve_continuity_ambiguities(separated, component)
        self.assertEqual(len(effective["unresolvedPairs"]), 1)
        self.assertEqual(
            effective["unresolvedPairs"][0]["relation"],
            "physical_continuity_requires_confirmation",
        )
        joined = {
            "entityGroups": [{"groupKey": "one", "memberIds": ["A", "B"]}],
            "unresolvedPairs": [],
        }
        self.assertEqual(preserve_continuity_ambiguities(joined, component)["unresolvedPairs"], [])

    def test_colored_lens_fragment_shorthand_cannot_silently_become_different(self) -> None:
        component = {
            "hardConstraints": [],
            "members": [
                {"subjectId": "fragment", "evidence": [{"blockId": "B1"}]},
                {"subjectId": "short", "evidence": [{"blockId": "B2"}]},
            ],
            "scoredEdges": [{
                "leftId": "fragment", "rightId": "short", "terminalState": "AMBIGUOUS",
                "features": {
                    "domain": "object", "episode_distance": 3,
                    "relation_anchor_overlap": 0, "rapidfuzz_partial_ratio": 2 / 3,
                    "normalized_surface_left": "银色镜片碎片",
                    "normalized_surface_right": "银片",
                },
            }],
        }
        receipt = {
            "entityGroups": [
                {"groupKey": "one", "memberIds": ["fragment"]},
                {"groupKey": "two", "memberIds": ["short"]},
            ],
            "unresolvedPairs": [],
        }
        effective = preserve_continuity_ambiguities(receipt, component)
        self.assertEqual(len(effective["unresolvedPairs"]), 1)
        self.assertEqual(
            effective["unresolvedPairs"][0]["relation"],
            "physical_fragment_shorthand_requires_confirmation",
        )

    def test_revealed_actor_name_beats_more_frequent_generic_surface(self) -> None:
        counts = Counter({"男人": 5, "沈砚": 4, "砚台": 1})
        surfaces = {value: {value} for value in counts}
        self.assertEqual(_canonical_surface("actor", counts, surfaces), "沈砚")
        self.assertEqual(
            _canonical_surface("object", Counter({"男人": 5, "沈砚": 4}), {
                "男人": {"男人"}, "沈砚": {"沈砚"},
            }),
            "男人",
        )

    def test_exhaustive_pairing_has_no_top_k_gate(self) -> None:
        records = [
            LocalSubjectRecord(str(index), "P", index, f"S{index}", "actor", f"名称{index}")
            for index in range(5)
        ]
        self.assertEqual(len(build_exhaustive_pair_features(records)), 10)

    def test_batch_pair_features_preserve_scalar_float64_semantics(self) -> None:
        left = LocalSubjectRecord(
            "A", "P1", 1, "EP001-S001", "actor", "穿斗篷的人",
            aliases=("灰雀",), evidence_block_ids=("EP001-S001-B0018",),
        )
        right = LocalSubjectRecord(
            "B", "P2", 1, "EP001-S001", "actor", "周小满",
            aliases=("灰雀",), evidence_block_ids=("EP001-S001-B0019",),
        )
        scalar = build_pair_feature(left, right)
        batched = build_pair_features_batch([(left, right)])[0]
        self.assertEqual(scalar.left_id, batched.left_id)
        self.assertEqual(scalar.right_id, batched.right_id)
        self.assertEqual(scalar.alias_overlap, batched.alias_overlap)
        self.assertAlmostEqual(scalar.rapidfuzz_ratio, batched.rapidfuzz_ratio, places=15)
        self.assertAlmostEqual(scalar.rapidfuzz_wratio, batched.rapidfuzz_wratio, places=15)
        self.assertAlmostEqual(
            scalar.rapidfuzz_partial_ratio,
            batched.rapidfuzz_partial_ratio,
            places=15,
        )
        self.assertAlmostEqual(scalar.jaro_winkler, batched.jaro_winkler, places=15)

    def test_batch_pair_features_normalize_each_subject_once(self) -> None:
        left = LocalSubjectRecord(
            "A", "P1", 1, "EP001-S001", "actor", "穿斗篷的人",
            aliases=("灰雀",), evidence_block_ids=("EP001-S001-B0018",),
        )
        right = LocalSubjectRecord(
            "B", "P2", 1, "EP001-S001", "actor", "周小满",
            aliases=("灰雀",), evidence_block_ids=("EP001-S001-B0019",),
        )
        from engine.asset_evidence_compiler import pairwise

        with patch.object(
            pairwise,
            "normalize_pair_subject",
            wraps=pairwise.normalize_pair_subject,
        ) as normalize:
            build_pair_features_batch([(left, right), (left, right), (right, left)])
        self.assertEqual(normalize.call_count, 2)

    def test_shared_object_family_suffix_creates_related_not_same_candidate(self) -> None:
        self.assertTrue(_is_related_object_pair("object", {
            "normalized_surface_right": "零点镜片",
            "common_suffix_length": 2,
            "rapidfuzz_partial_ratio": 0.44,
        }))
        self.assertFalse(_is_related_object_pair("actor", {
            "normalized_surface_right": "零点镜片",
            "common_suffix_length": 2,
            "rapidfuzz_partial_ratio": 1.0,
        }))

    def test_descriptive_surface_containment_reaches_identity_adjudication(self) -> None:
        self.assertTrue(_is_containment_identity_candidate("actor", {
            "normalized_surface_left": "码头工人",
            "normalized_surface_right": "调整信号板的码头工人",
            "rapidfuzz_partial_ratio": 1.0,
        }))
        self.assertFalse(_is_containment_identity_candidate("actor", {
            "normalized_surface_left": "男人",
            "normalized_surface_right": "灰斗篷男人",
            "rapidfuzz_partial_ratio": 1.0,
        }))
        self.assertFalse(_is_containment_identity_candidate("actor", {
            "normalized_surface_left": "巡灯员",
            "normalized_surface_right": "巡灯员甲",
            "rapidfuzz_partial_ratio": 1.0,
        }))
        self.assertFalse(_is_containment_identity_candidate("place", {
            "normalized_surface_left": "潮汐档案库",
            "normalized_surface_right": "潮汐档案库封存走廊",
            "rapidfuzz_partial_ratio": 1.0,
        }))
        self.assertFalse(_is_containment_identity_candidate("object", {
            "normalized_surface_left": "舞台",
            "normalized_surface_right": "白色舞台杂工服",
            "rapidfuzz_partial_ratio": 1.0,
            "rapidfuzz_wratio": 0.9,
        }))
        self.assertTrue(_is_containment_identity_candidate("object", {
            "normalized_surface_left": "黄铜钥匙",
            "normalized_surface_right": "黄铜十三号钥匙",
            "rapidfuzz_partial_ratio": 1.0,
            "rapidfuzz_wratio": 0.73,
        }))

    def test_voice_only_and_mentioned_do_not_produce_assets(self) -> None:
        voice = AppearanceRecord(
            "A1",
            "S1",
            1,
            "SC1",
            1,
            PresenceMode.VOICE_ONLY,
            True,
        )
        mentioned = AppearanceRecord(
            "A2",
            "S2",
            1,
            "SC1",
            2,
            PresenceMode.MENTIONED,
            True,
        )
        visible = AppearanceRecord(
            "A3",
            "S3",
            1,
            "SC1",
            3,
            PresenceMode.DIRECT,
            True,
        )
        self.assertFalse(voice.can_produce_asset)
        self.assertFalse(mentioned.can_produce_asset)
        self.assertTrue(visible.can_produce_asset)

    def test_direct_visible_item_stays_eligible_without_independent_reference(self) -> None:
        visible = AppearanceRecord(
            "A4",
            "S4",
            1,
            "SC1",
            4,
            PresenceMode.DIRECT,
            False,
        )
        self.assertTrue(visible.can_produce_asset)

    def test_cp_sat_enforces_must_and_cannot_transitively(self) -> None:
        constraints = [
            HardConstraint("A", "B", ConstraintKind.MUST_LINK, "alias reveal"),
            HardConstraint("B", "C", ConstraintKind.MUST_LINK, "alias reveal"),
            HardConstraint("A", "D", ConstraintKind.CANNOT_LINK, "simultaneous actors"),
        ]
        solution = solve_consistent_partition(
            ["A", "B", "C", "D"],
            {("A", "D"): 100, ("C", "D"): 100},
            constraints,
        )
        cluster_by_node = {
            node: cluster
            for cluster in solution.clusters
            for node in cluster
        }
        self.assertEqual(cluster_by_node["A"], cluster_by_node["C"])
        self.assertNotEqual(cluster_by_node["A"], cluster_by_node["D"])
        self.assertEqual(solution.status, "OPTIMAL")
        self.assertEqual(solution.objective_value, solution.best_objective_bound)
        self.assertGreaterEqual(solution.wall_time_seconds, 0.0)
        self.assertGreaterEqual(solution.deterministic_time_seconds, 0.0)
        self.assertGreaterEqual(solution.conflicts, 0)
        self.assertGreaterEqual(solution.branches, 0)

    def test_cp_sat_fails_closed_on_must_link_cannot_link_conflict(self) -> None:
        with self.assertRaisesRegex(RuntimeError, "MUST_LINK closure conflicts"):
            solve_consistent_partition(
                ["A", "B"],
                {("A", "B"): 100},
                [
                    HardConstraint("A", "B", ConstraintKind.MUST_LINK, "reveal"),
                    HardConstraint("A", "B", ConstraintKind.CANNOT_LINK, "co-visible"),
                ],
            )

    def test_cp_sat_unknown_never_exposes_a_provisional_partition(self) -> None:
        with self.assertRaises(PartitionNotOptimalError) as raised:
            solve_consistent_partition(
                ["A", "B", "C"],
                {("A", "B"): 100, ("B", "C"): 100},
                max_time_seconds=0.0,
            )
        solution = raised.exception.solution
        self.assertEqual(solution.status, "UNKNOWN")
        self.assertEqual(solution.clusters, ())
        self.assertGreaterEqual(solution.wall_time_seconds, 0.0)
        self.assertGreaterEqual(solution.deterministic_time_seconds, 0.0)
        self.assertGreaterEqual(solution.conflicts, 0)
        self.assertGreaterEqual(solution.branches, 0)

    def test_fts_has_exact_fallback_for_short_chinese_surface(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            store = EvidenceStore(Path(temporary))
            store.initialize()
            store.index_surface(subject_id="SUBJECT-1", surface="周七")
            self.assertEqual(store.exact_surface_ids("周七"), ["SUBJECT-1"])
            store.close()

    def test_fts_treats_punctuation_as_literal_source_text(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            store = EvidenceStore(Path(temporary))
            store.initialize()
            store.index_evidence(
                evidence_id="B1",
                evidence_type="block",
                raw_text='沈砚将“零点-镜片”拼合。',
                commit_seq=1,
            )
            hits = store.search_evidence('零点-镜片')
            self.assertEqual([hit["evidenceId"] for hit in hits], ["B1"])
            store.close()

    def test_observation_manifest_snapshots_only_the_three_approved_rule_sources(self) -> None:
        sources = snapshot_rule_sources()
        self.assertEqual(
            [source["skillId"] for source in sources],
            ["ka-episode-asset-analysis", "ka-world-overview-synthesis"],
        )
        self.assertEqual(
            [Path(row["path"]).name for row in sources[0]["references"]],
            [
                "compiler-observation-contract.md",
                "observation-category-ontology.md",
                "observation-mode.md",
            ],
        )
        self.assertTrue(sources[0]["bundleSha256"])

    def test_all_open_source_components_execute_in_one_vertical_slice(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            report = run_prototype(Path(temporary))
        self.assertEqual(report["exhaustivePairCount"], 28)
        self.assertEqual(report["splinkPredictionCount"], 28)
        self.assertGreaterEqual(report["networkxComponentCount"], 1)
        self.assertGreaterEqual(report["ftsHitCount"], 1)
        self.assertEqual(report["exactShortSurfaceHits"], ["A4"])

    def test_markdown_parser_preserves_episode_scene_and_block_structure(self) -> None:
        source = """# 《测试》

## 第1集：开始

【仓库，夜。】

老周：开门。

周炎敲了三下。

## 第2集：继续

【仓库外，晨。】

铁血侠走出来。
"""
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "script.md"
            path.write_text(source, encoding="utf-8")
            document = parse_screenplay_markdown(path)
        self.assertEqual(document.title, "测试")
        self.assertEqual(len(document.episodes), 2)
        self.assertEqual(len(document.blocks), 5)
        self.assertEqual(document.blocks[1].speaker, "老周")
        packets = build_scene_packets(document, max_characters=1000)
        self.assertEqual([packet.episode for packet in packets], [1, 2])
        self.assertIn("EP001-S001-B0002", packets[0].text)
        prompt = build_observation_prompt(packets[0])
        self.assertIn('engineMode: evidence_observation', prompt)
        self.assertIn('requiresIndependentReference` 一律为 false', prompt)

    def test_receipt_validation_rejects_mentioned_asset_creation(self) -> None:
        packet = {
            "packet_id": "EP001-P001",
            "scene_ids": ["EP001-S001"],
            "block_ids": ["EP001-S001-B0001"],
        }
        receipt = {
            "schemaVersion": 2,
            "observationMode": "evidence_observation",
            "packetId": "EP001-P001",
            "subjects": [{
                "subjectKey": "S1",
                "domain": "actor",
                "preferredSurface": "未出场者",
                "aliases": [],
                "sourceCategory": "character",
                "identityAnchors": [],
                "evidenceBlockIds": ["EP001-S001-B0001"],
            }],
            "presences": [{
                "presenceKey": "P1",
                "subjectKey": "S1",
                "sceneId": "EP001-S001",
                "orderInPacket": 1,
                "presenceMode": "mentioned",
                "requiresIndependentReference": True,
                "productionReason": "错误",
                "visualFacts": [],
                "evidenceBlockIds": ["EP001-S001-B0001"],
            }],
            "facts": [],
            "relations": [],
            "changeEvents": [],
            "exclusions": [],
            "coverage": [{
                "blockId": "EP001-S001-B0001",
                "status": "processed",
                "note": None,
            }],
        }
        with self.assertRaisesRegex(ValueError, "cannot produce an asset"):
            validate_observation_receipt(receipt, packet)

    def test_high_recall_observation_ingests_all_visible_movable_props(self) -> None:
        prop_names = [
            "铜钱", "钟壳", "记录册", "油布信袋", "假通行证", "烧焦封角", "怀表",
            "钥匙", "信件", "玻璃瓶", "手电筒", "铁盒", "录音机", "门卡",
        ]
        block_ids = [f"EP001-S001-B{index:04d}" for index in range(1, len(prop_names) + 1)]
        packet = {
            "packet_id": "EP001-P001", "episode": 1, "scene_ids": ["EP001-S001"],
            "block_ids": block_ids,
            "text": "\n".join(f"[{block_id}]{name}在桌上。" for block_id, name in zip(block_ids, prop_names)),
        }
        receipt = {
            "schemaVersion": 2, "observationMode": "evidence_observation", "packetId": "EP001-P001",
            "subjects": [
                {
                    "subjectKey": f"prop-{index}", "domain": "object", "preferredSurface": name,
                    "aliases": [], "sourceCategory": "prop", "identityAnchors": [],
                    "evidenceBlockIds": [block_ids[index - 1]],
                }
                for index, name in enumerate(prop_names, 1)
            ],
            "presences": [
                {
                    "presenceKey": f"presence-{index}", "subjectKey": f"prop-{index}",
                    "sceneId": "EP001-S001", "orderInPacket": index, "presenceMode": "direct",
                    "requiresIndependentReference": False, "productionReason": None, "visualFacts": [],
                    "evidenceBlockIds": [block_ids[index - 1]],
                }
                for index in range(1, len(prop_names) + 1)
            ],
            "facts": [], "relations": [], "changeEvents": [], "exclusions": [],
            "coverage": [
                {"blockId": block_id, "status": "processed", "note": None}
                for block_id in block_ids
            ],
        }
        with tempfile.TemporaryDirectory() as temporary:
            store = EvidenceStore(Path(temporary))
            store.initialize()
            report = ingest_receipt(
                store, receipt=receipt, packet=packet, source_sha256="test-source",
            )
            self.assertEqual(report.validation.subject_count, 14)
            self.assertEqual(
                store.connection.execute(
                    "SELECT count(*) FROM appearances WHERE presence_mode = 'direct' "
                    "AND requires_independent_reference = false"
                ).fetchone()[0],
                14,
            )
            store.close()


if __name__ == "__main__":
    unittest.main()
