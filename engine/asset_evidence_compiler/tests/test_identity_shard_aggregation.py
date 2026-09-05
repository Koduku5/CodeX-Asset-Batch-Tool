from __future__ import annotations

import unittest
import tempfile
from pathlib import Path

from engine.asset_evidence_compiler.contracts import ConstraintKind
from engine.asset_evidence_compiler.identity_shard_aggregation import (
    IdentityShardAggregationError,
    aggregate_identity_shard_receipts,
)
from engine.asset_evidence_compiler.identity_sharding import plan_identity_shards
from engine.asset_evidence_compiler.entity_materialization import materialize_entities
from engine.asset_evidence_compiler.project_pipeline import (
    _identity_shard_plan_payload,
    _restore_identity_shard_plan,
)
from engine.asset_evidence_compiler.store import EvidenceStore


def _member(member_id: str) -> dict:
    return {
        "subjectId": member_id,
        "surface": member_id,
        "aliases": [],
        "evidence": [{"blockId": f"B-{member_id}", "rawText": "剧本证据"}],
    }


def _edge(left_id: str, right_id: str) -> dict:
    return {
        "edgeId": f"{left_id}::{right_id}", "leftId": left_id, "rightId": right_id,
        "terminalState": "AMBIGUOUS", "matchProbability": 0.5,
        "features": {
            "domain": "actor", "normalized_surface_left": left_id,
            "normalized_surface_right": right_id, "exact_surface": False,
            "alias_overlap": 0, "identity_anchor_overlap": 0,
            "relation_anchor_overlap": 0, "rapidfuzz_ratio": 0.5,
            "rapidfuzz_wratio": 0.5, "rapidfuzz_partial_ratio": 0.5,
            "jaro_winkler": 0.5, "common_suffix_length": 0,
            "same_scene": False, "episode_distance": 1,
        },
    }


def _component() -> dict:
    return {
        "schemaVersion": 1, "componentId": "RC-9001", "modelVersion": "test",
        "memberIds": ["A", "B", "C", "D"],
        "members": [_member(member_id) for member_id in ["A", "B", "C", "D"]],
        "retrievedEvidence": [],
        "hardConstraints": [{
            "leftId": "A", "rightId": "B", "kind": "MUST_LINK",
            "reason": "known", "evidenceBlockIds": [],
        }],
        "scoredEdges": [_edge("A", "C"), _edge("B", "D")],
    }


def _receipt(shard_id: str, groups: list[list[str]], unresolved: list[dict] | None = None) -> dict:
    return {
        "schemaVersion": 1,
        "componentId": shard_id,
        "entityGroups": [{
            "groupKey": f"G{index:02d}",
            "memberIds": member_ids,
            "evidenceBlockIds": [f"B-{member_ids[0]}"],
        } for index, member_ids in enumerate(groups, 1)],
        "relatedLinks": [],
        "unresolvedPairs": unresolved or [],
    }


class IdentityShardAggregationTest(unittest.TestCase):
    def _two_shards(self):
        component = _component()
        all_in_one = plan_identity_shards(component, max_prompt_utf8_bytes=1_000_000)[0]
        return plan_identity_shards(
            component,
            max_prompt_utf8_bytes=all_in_one.prompt_utf8_bytes - 1,
        )

    def test_only_owned_ambiguous_edges_become_parent_constraints(self) -> None:
        shards = self._two_shards()
        self.assertEqual([shard.owned_ambiguous_edge_ids for shard in shards], [("A::C",), ("B::D",)])
        receipts = {
            shards[0].shard_id: _receipt(shards[0].shard_id, [["A", "B"], ["C"]]),
            shards[1].shard_id: _receipt(shards[1].shard_id, [["A", "B", "D"]]),
        }

        result = aggregate_identity_shard_receipts(shards, receipts)

        self.assertEqual(result.parent_component_id, "RC-9001")
        self.assertEqual(
            [(row.left_id, row.right_id, row.kind) for row in result.constraints],
            [
                ("A", "C", ConstraintKind.CANNOT_LINK),
                ("B", "D", ConstraintKind.MUST_LINK),
            ],
        )
        self.assertEqual(result.unresolved_decisions, ())
        self.assertNotIn(("A", "D"), [(row.left_id, row.right_id) for row in result.constraints])

    def test_owned_unresolved_edge_stays_human_instead_of_becoming_cannot_link(self) -> None:
        shards = self._two_shards()
        receipts = {
            shards[0].shard_id: _receipt(
                shards[0].shard_id,
                [["A", "B"], ["C"]],
                [{
                    "leftId": "A", "rightId": "C",
                    "relation": "needs_human_confirmation",
                    "evidenceBlockIds": ["B-A", "B-C"],
                }],
            ),
            shards[1].shard_id: _receipt(shards[1].shard_id, [["A", "B"], ["D"]]),
        }

        result = aggregate_identity_shard_receipts(shards, receipts)

        self.assertEqual(
            [(row.left_id, row.right_id) for row in result.constraints],
            [("B", "D")],
        )
        self.assertEqual(len(result.unresolved_decisions), 1)
        human = result.unresolved_decisions[0]
        self.assertEqual((human.edge_id, human.left_id, human.right_id), ("A::C", "A", "C"))
        self.assertEqual(human.relation, "needs_human_confirmation")

    def test_missing_or_unknown_receipts_fail_before_aggregation(self) -> None:
        shards = self._two_shards()
        with self.assertRaisesRegex(IdentityShardAggregationError, "missing=.*unknown"):
            aggregate_identity_shard_receipts(
                shards,
                {"not-a-shard": _receipt("not-a-shard", [["A"]])},
            )

    def test_checkpoint_plan_round_trip_preserves_parent_and_shard_contracts(self) -> None:
        component = _component()
        shards = self._two_shards()

        parent, restored = _restore_identity_shard_plan(
            _identity_shard_plan_payload(component, shards)
        )

        self.assertEqual(parent, component)
        self.assertEqual(restored, shards)

    def test_shard_edge_constraints_are_solved_once_on_the_parent_component(self) -> None:
        shards = self._two_shards()
        aggregation = aggregate_identity_shard_receipts(shards, {
            shards[0].shard_id: _receipt(shards[0].shard_id, [["A", "B"], ["C"]]),
            shards[1].shard_id: _receipt(shards[1].shard_id, [["A", "B", "D"]]),
        })
        with tempfile.TemporaryDirectory() as temporary:
            store = EvidenceStore(Path(temporary))
            store.initialize()
            try:
                store.connection.executemany(
                    "INSERT INTO local_subjects VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    [
                        [member_id, f"P-{member_id}", 1, "EP001-S001", "actor", member_id,
                         member_id, [], [], [], [f"B-{member_id}"], "character", "{}", 1]
                        for member_id in ["A", "B", "C", "D"]
                    ],
                )
                pair_weights = {
                    ("A", "B"): 1.0, ("A", "C"): -1.0, ("A", "D"): 0.2,
                    ("B", "C"): -1.0, ("B", "D"): 1.0, ("C", "D"): -1.0,
                }
                store.connection.executemany(
                    "INSERT INTO pair_scores VALUES (?, ?, ?, ?, ?, ?)",
                    [
                        [left_id, right_id, "local-rules-v4", weight, weight, "AMBIGUOUS"]
                        for (left_id, right_id), weight in pair_weights.items()
                    ],
                )

                entities, report = materialize_entities(
                    store,
                    component_payloads={"RC-9001": _component()},
                    adjudication_payloads={},
                    identity_shard_aggregations={"RC-9001": aggregation},
                    run_id="identity-shard-run",
                )

                self.assertEqual(report.adjudicated_component_count, 1)
                self.assertEqual(
                    {tuple(entity["memberIds"]) for entity in entities},
                    {("A", "B", "D"), ("C",)},
                )
            finally:
                store.close()


if __name__ == "__main__":
    unittest.main()
