from __future__ import annotations

import unittest

from engine.asset_evidence_compiler.identity_decision import (
    IDENTITY_PROMPT_HARD_MAX_UTF8_BYTES,
    aggregate_identity_decisions,
    build_identity_decision_items,
    build_identity_decision_prompt,
    validate_identity_decision_receipt,
)


def _member(index: int, *, visual: bool = True) -> dict:
    subject_id = f"EP{index + 1:03d}-P001:seed_actor_1"
    block_id = f"EP{index + 1:04d}-B00001"
    mode = "direct" if visual else "mentioned"
    return {
        "subjectId": subject_id,
        "surface": f"角色{index}",
        "aliases": [],
        "identityAnchors": [],
        "sourceCategory": "character",
        "visibilityClass": "visual_candidate" if visual else "reference_only",
        "presences": [{
            "episode": index + 1,
            "presenceMode": mode,
            "evidenceBlockIds": [block_id],
        }],
        "facts": [],
        "relations": [],
        "evidence": [{
            "blockId": block_id,
            "blockType": "action",
            "speaker": None,
            "rawText": f"角色{index}在画面中出现。",
        }],
    }


def _component(*, visual: bool = True) -> dict:
    members = [_member(index, visual=visual) for index in range(69)]
    left_ids = [row["subjectId"] for row in members[:68]]
    right_id = members[68]["subjectId"]
    constraints = [{
        "leftId": left_ids[index - 1],
        "rightId": left_ids[index],
        "kind": "MUST_LINK",
        "reason": "reliable anchor",
        "evidenceBlockIds": [],
    } for index in range(1, len(left_ids))]
    return {
        "schemaVersion": 1,
        "componentId": "RC-0011",
        "modelVersion": "test",
        "memberIds": [row["subjectId"] for row in members],
        "members": members,
        "retrievedEvidence": [],
        "hardConstraints": constraints,
        "scoredEdges": [{
            "edgeId": f"{left_ids[0]}::{right_id}",
            "leftId": left_ids[0],
            "rightId": right_id,
            "terminalState": "AMBIGUOUS",
            "matchProbability": 0.62,
            "matchWeight": 0.49,
            "features": {"exact_surface": False, "domain": "actor"},
        }],
    }


class IdentityDecisionTest(unittest.TestCase):
    def test_large_must_link_closure_becomes_one_bounded_pair_item(self) -> None:
        items = build_identity_decision_items(_component())
        self.assertEqual(len(items), 1)
        self.assertEqual(len(items[0].payload["leftSupernode"]["memberIds"]), 68)
        self.assertLessEqual(
            len(build_identity_decision_prompt(items[0].payload).encode("utf-8")),
            IDENTITY_PROMPT_HARD_MAX_UTF8_BYTES,
        )
        self.assertNotIn("entityGroups", build_identity_decision_prompt(items[0].payload))

    def test_receipt_is_pair_scoped_and_evidence_bound(self) -> None:
        item = build_identity_decision_items(_component())[0].payload
        block_id = item["evidenceCatalog"][0]["blockId"]
        report = validate_identity_decision_receipt({
            "decisionId": item["decisionId"],
            "decision": "SAME",
            "evidenceBlockIds": [block_id],
            "reasonCode": "ALIAS_CONTINUITY",
        }, item)
        self.assertEqual(report["decision"], "SAME")
        with self.assertRaisesRegex(ValueError, "unknown evidenceBlockIds"):
            validate_identity_decision_receipt({
                "decisionId": item["decisionId"],
                "decision": "DIFFERENT",
                "evidenceBlockIds": ["EP9999-B99999"],
                "reasonCode": "DISTINCT_INSTANCE",
            }, item)

    def test_reference_only_insufficient_never_creates_human_work(self) -> None:
        component = _component(visual=False)
        item = build_identity_decision_items(component, attempt_ordinal=1)[0].payload
        aggregation = aggregate_identity_decisions(component, [item], {
            item["decisionId"]: {
                "decisionId": item["decisionId"],
                "decision": "INSUFFICIENT",
                "evidenceBlockIds": [],
                "reasonCode": "EVIDENCE_INSUFFICIENT",
            },
        })
        self.assertEqual(aggregation.unresolved_decisions, ())

    def test_visual_insufficient_is_one_review_decision_after_expansion(self) -> None:
        component = _component()
        item = build_identity_decision_items(component, attempt_ordinal=1)[0].payload
        aggregation = aggregate_identity_decisions(component, [item], {
            item["decisionId"]: {
                "decisionId": item["decisionId"],
                "decision": "INSUFFICIENT",
                "evidenceBlockIds": [],
                "reasonCode": "EVIDENCE_INSUFFICIENT",
            },
        })
        self.assertEqual(len(aggregation.unresolved_decisions), 1)
        self.assertEqual(len(aggregation.unresolved_decisions[0].member_ids), 69)


if __name__ == "__main__":
    unittest.main()
