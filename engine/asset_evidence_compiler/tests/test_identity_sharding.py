from __future__ import annotations

import unittest

from engine.asset_evidence_compiler.adjudication_prompt import build_adjudication_prompt
from engine.asset_evidence_compiler.identity_sharding import (
    IdentityShardCapacityError,
    plan_identity_shards,
)


def _member(member_id: str, text: str = "剧本证据") -> dict:
    return {
        "subjectId": member_id,
        "surface": member_id,
        "aliases": [],
        "evidence": [{"blockId": f"B-{member_id}", "rawText": text}],
    }


def _edge(left_id: str, right_id: str) -> dict:
    return {
        "edgeId": f"{left_id}::{right_id}",
        "leftId": left_id,
        "rightId": right_id,
        "terminalState": "AMBIGUOUS",
        "matchProbability": 0.5,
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
    member_ids = ["A", "B", "C", "D"]
    return {
        "schemaVersion": 1,
        "componentId": "RC-9000",
        "modelVersion": "test",
        "memberIds": member_ids,
        "members": [_member(value) for value in member_ids],
        "retrievedEvidence": [],
        "hardConstraints": [
            {"leftId": "A", "rightId": "B", "kind": "MUST_LINK", "reason": "known", "evidenceBlockIds": []},
        ],
        "scoredEdges": [_edge("A", "C"), _edge("B", "D")],
    }


class IdentityShardingTest(unittest.TestCase):
    def test_every_ambiguous_edge_has_one_owner_and_must_link_units_stay_whole(self) -> None:
        component = _component()
        singleton = plan_identity_shards(component, max_prompt_utf8_bytes=1_000_000)[0]
        budget = singleton.prompt_utf8_bytes - 1
        shards = plan_identity_shards(component, max_prompt_utf8_bytes=budget)

        self.assertEqual(
            [edge_id for shard in shards for edge_id in shard.owned_ambiguous_edge_ids],
            ["A::C", "B::D"],
        )
        self.assertEqual(len(shards), 2)
        self.assertTrue(all({"A", "B"}.issubset(shard.member_ids) or "A" not in shard.member_ids for shard in shards))
        self.assertTrue(all(
            len(build_adjudication_prompt(shard.component).encode("utf-8")) == shard.prompt_utf8_bytes
            for shard in shards
        ))

    def test_an_indivisible_must_link_closure_fails_before_any_sdk_call(self) -> None:
        component = _component()
        with self.assertRaisesRegex(IdentityShardCapacityError, "MUST_LINK closure is indivisible"):
            plan_identity_shards(component, max_prompt_utf8_bytes=1)


if __name__ == "__main__":
    unittest.main()
