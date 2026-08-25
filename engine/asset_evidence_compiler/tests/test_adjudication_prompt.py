from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from engine.asset_evidence_compiler.adjudication_prompt import (
    build_adjudication_prompt,
    build_adjudication_prompt_view,
)
from engine.asset_evidence_compiler.stage_repository import (
    put_stage_item,
    refresh_pending_stage_inputs,
    stage_items,
)
from engine.asset_evidence_compiler.store import EvidenceStore


def _member(member_id: str) -> dict:
    return {
        "subjectId": member_id,
        "surface": member_id,
        "aliases": [],
        "evidence": [{"blockId": f"B-{member_id}", "rawText": member_id}],
    }


def _component(size: int = 12) -> dict:
    member_ids = [f"S-{index:03d}" for index in range(size)]
    must_links = [
        {
            "leftId": member_ids[left],
            "rightId": member_ids[right],
            "kind": "MUST_LINK",
            "reason": "deterministic",
            "evidenceBlockIds": [],
        }
        for left in range(size - 2)
        for right in range(left + 1, size - 1)
    ]
    auto_same = [
        {
            "leftId": constraint["leftId"],
            "rightId": constraint["rightId"],
            "terminalState": "AUTO_SAME",
            "matchProbability": 1.0,
            "features": {"hard_constraint": "MUST_LINK"},
        }
        for constraint in must_links
    ]
    features = {
        "domain": "actor",
        "normalized_surface_left": "甲",
        "normalized_surface_right": "乙",
        "exact_surface": False,
        "alias_overlap": 0,
        "identity_anchor_overlap": 1,
        "relation_anchor_overlap": 0,
        "rapidfuzz_ratio": 0.5,
        "rapidfuzz_wratio": 0.6,
        "rapidfuzz_partial_ratio": 0.7,
        "jaro_winkler": 0.4,
        "common_suffix_length": 0,
        "same_scene": True,
        "episode_distance": 1,
    }
    return {
        "schemaVersion": 1,
        "componentId": "RC-TEST",
        "modelVersion": "test",
        "memberIds": member_ids,
        "members": [_member(member_id) for member_id in member_ids],
        "retrievedEvidence": [{"blockId": "B-extra", "rawText": "补充证据"}],
        "scoredEdges": [
            *auto_same,
            {
                "leftId": member_ids[-2],
                "rightId": member_ids[-1],
                "terminalState": "AMBIGUOUS",
                "matchProbability": 0.51,
                "features": features,
            },
            {
                "leftId": member_ids[0],
                "rightId": member_ids[-1],
                "terminalState": "RELATED_ONLY",
                "matchProbability": 0.1,
                "features": features,
            },
        ],
        "hardConstraints": [
            *must_links,
            {
                "leftId": member_ids[-2],
                "rightId": member_ids[-1],
                "kind": "CANNOT_LINK",
                "reason": "co-visible",
                "evidenceBlockIds": ["B-cannot"],
            },
        ],
    }


class AdjudicationPromptTest(unittest.TestCase):
    def test_dense_deterministic_edges_are_compacted_without_losing_agent_evidence(self) -> None:
        component = _component(60)
        view = build_adjudication_prompt_view(component)
        prompt = build_adjudication_prompt(component)

        self.assertEqual(view["mustLinkGroups"], [component["memberIds"][:-1]])
        self.assertEqual(
            view["cannotLinkPairs"],
            [[component["memberIds"][-2], component["memberIds"][-1]]],
        )
        self.assertEqual(len(view["ambiguousEdges"]), 1)
        self.assertEqual(
            [member["evidenceBlockIds"] for member in view["members"]],
            [[f"B-{member_id}"] for member_id in component["memberIds"]],
        )
        self.assertEqual(
            view["retrievedEvidence"],
            [{"blockId": "B-extra", "matchedTerms": []}],
        )
        self.assertEqual(
            {row["blockId"] for row in view["evidenceCatalog"]},
            {f"B-{member_id}" for member_id in component["memberIds"]} | {"B-extra"},
        )
        self.assertNotIn('"AUTO_SAME"', prompt)
        self.assertNotIn('"hardConstraints"', prompt)
        self.assertNotIn("relatedCandidatePairs", prompt)
        self.assertNotIn("RELATED_ONLY", prompt)
        self.assertLess(len(prompt), 30_000)

    def test_shared_source_block_is_serialized_once_in_the_evidence_catalog(self) -> None:
        component = _component(3)
        shared = {"blockId": "B-shared", "rawText": "同一段剧本文字"}
        component["members"][0]["evidence"] = [shared]
        component["members"][1]["evidence"] = [shared]
        view = build_adjudication_prompt_view(component)

        self.assertEqual(
            [member["evidenceBlockIds"] for member in view["members"][:2]],
            [["B-shared"], ["B-shared"]],
        )
        self.assertEqual(
            [row for row in view["evidenceCatalog"] if row["blockId"] == "B-shared"],
            [shared],
        )
        self.assertEqual(build_adjudication_prompt(component).count("同一段剧本文字"), 1)

    def test_pending_identity_payload_is_migrated_once_and_committed_item_is_untouched(self) -> None:
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as temporary:
            store = EvidenceStore(Path(temporary))
            try:
                store.initialize()
                component = _component()
                pending = put_stage_item(
                    store,
                    run_id="run-1",
                    stage="identity",
                    item_id="RC-TEST",
                    prompt=json.dumps(component, ensure_ascii=False, indent=2),
                    payload=component,
                )
                committed = put_stage_item(
                    store,
                    run_id="run-1",
                    stage="identity",
                    item_id="RC-COMMITTED",
                    prompt="legacy committed prompt",
                    payload={**component, "componentId": "RC-COMMITTED"},
                )
                store.connection.execute(
                    "UPDATE stage_items SET status = 'COMMITTED' "
                    "WHERE run_id = 'run-1' AND item_id = 'RC-COMMITTED'"
                )

                self.assertEqual(refresh_pending_stage_inputs(store, "run-1", "identity"), 1)
                rows = {item["itemId"]: item for item in stage_items(store, "run-1", "identity")}
                self.assertNotEqual(rows["RC-TEST"]["inputSha256"], pending["inputSha256"])
                self.assertIn("mustLinkGroups", rows["RC-TEST"]["payload"]["prompt"])
                self.assertEqual(
                    rows["RC-COMMITTED"]["inputSha256"], committed["inputSha256"]
                )
                self.assertEqual(
                    rows["RC-COMMITTED"]["payload"]["prompt"],
                    "legacy committed prompt",
                )
                self.assertEqual(refresh_pending_stage_inputs(store, "run-1", "identity"), 0)
            finally:
                store.close()


if __name__ == "__main__":
    unittest.main()
