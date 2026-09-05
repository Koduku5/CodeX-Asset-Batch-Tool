from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from engine.asset_evidence_compiler.exclusion_audit import validate_exclusion_audit_receipt
from engine.asset_evidence_compiler.local_decisions import (
    build_local_exclusion_receipt,
    build_local_production_receipt,
    build_local_visual_receipt,
)
from engine.asset_evidence_compiler.component_builder import (
    build_resolution_components,
    component_requires_agent,
)
from engine.asset_evidence_compiler.production_decision import validate_production_receipt
from engine.asset_evidence_compiler.scoring import LOCAL_PAIR_MODEL_VERSION, score_all_pairs
from engine.asset_evidence_compiler.store import EvidenceStore
from engine.asset_evidence_compiler.visual_form_validation import validate_visual_form_receipt


class LocalDecisionTest(unittest.TestCase):
    def test_extra_alias_can_reach_identity_resolution_but_same_job_is_not_hard_merged(self):
        from engine.asset_evidence_compiler.contracts import LocalSubjectRecord, PairTerminalState
        from engine.asset_evidence_compiler.pairwise import build_pair_feature, score_local_pair

        guard = LocalSubjectRecord("early", "P1", 1, "S1", "actor", "守卫", source_category="extra")
        chen = LocalSubjectRecord("late", "P5", 5, "S5", "actor", "陈七",
                                  aliases=("守卫",), source_category="character")
        another = LocalSubjectRecord("another", "P6", 6, "S6", "actor", "守卫", source_category="extra")
        self.assertEqual(score_local_pair(build_pair_feature(guard, chen), guard, chen)[2], PairTerminalState.AMBIGUOUS)
        self.assertEqual(score_local_pair(build_pair_feature(guard, another), guard, another)[2], PairTerminalState.AMBIGUOUS)

    def test_exclusion_audit_promotes_visible_action_but_not_dialogue_name(self) -> None:
        batch = {
            "schemaVersion": 1,
            "batchId": "EXCLUSION-AUDIT-001",
            "exclusions": [
                {
                    "exclusionId": "EX-1", "packetId": "P1", "item": "道具：铜哨",
                    "originalReason": "仅作为非视觉审计项；证据见原文。",
                    "evidence": [{
                        "blockId": "B1", "episode": 1, "sceneId": "S1",
                        "blockType": "stage_direction", "speaker": None,
                        "rawText": "△他把铜哨放在桌上。",
                    }],
                },
                {
                    "exclusionId": "EX-2", "packetId": "P1", "item": "别名：沈先生",
                    "originalReason": "称呼",
                    "evidence": [{
                        "blockId": "B2", "episode": 1, "sceneId": "S1",
                        "blockType": "dialogue", "speaker": "甲", "rawText": "沈先生？",
                    }],
                },
            ],
        }
        receipt = build_local_exclusion_receipt(batch)
        report = validate_exclusion_audit_receipt(receipt, batch)
        self.assertEqual(report.promotion_count, 1)
        self.assertEqual(receipt["promotions"][0]["preferredSurface"], "铜哨")
        self.assertEqual(receipt["decisions"][1]["status"], "CONFIRMED")

    def test_visual_state_machine_splits_conflicting_stable_wardrobe_locally(self) -> None:
        case = {
            "schemaVersion": 1, "caseId": "VF-1", "entityId": "ENT-1",
            "canonicalSurface": "沈砚", "appearances": [
                {
                    "appearanceId": "A1", "episode": 1, "orderInEpisode": 1,
                    "presenceMode": "direct", "visualFacts": ["灰斗篷"],
                    "visualCues": [{
                        "dimension": "wardrobe", "formRelevant": True,
                        "statement": "灰斗篷", "evidenceBlockIds": ["B1"],
                    }], "evidenceBlockIds": ["B1"],
                },
                {
                    "appearanceId": "A2", "episode": 2, "orderInEpisode": 1,
                    "presenceMode": "direct", "visualFacts": ["深蓝工装"],
                    "visualCues": [{
                        "dimension": "wardrobe", "formRelevant": True,
                        "statement": "深蓝工装", "evidenceBlockIds": ["B2"],
                    }], "evidenceBlockIds": ["B2"],
                },
                {
                    "appearanceId": "A3", "episode": 2, "orderInEpisode": 2,
                    "presenceMode": "voice_only", "visualFacts": [],
                    "visualCues": [], "evidenceBlockIds": ["B3"],
                },
            ],
            "changeEvents": [], "evidence": [
                {"blockId": "B1", "episode": 1, "sceneId": "S1", "ordinal": 1},
                {"blockId": "B2", "episode": 2, "sceneId": "S2", "ordinal": 1},
                {"blockId": "B3", "episode": 2, "sceneId": "S2", "ordinal": 2},
            ],
        }
        receipt = build_local_visual_receipt(case)
        report = validate_visual_form_receipt(receipt, case)
        self.assertEqual(report.form_count, 2)
        self.assertEqual(report.nonvisual_appearance_count, 1)

    def test_visual_state_machine_does_not_merge_costumes_via_shared_accessory(self) -> None:
        case = {
            "schemaVersion": 1, "caseId": "VF-ACCESSORY", "entityId": "ENT-1",
            "canonicalSurface": "沈砚", "appearances": [
                {
                    "appearanceId": "A1", "episode": 5, "orderInEpisode": 1,
                    "presenceMode": "direct", "visualFacts": [],
                    "visualCues": [
                        {"dimension": "wardrobe", "formRelevant": True,
                         "statement": "铁路信号员工装", "evidenceBlockIds": ["B1"]},
                        {"dimension": "wardrobe", "formRelevant": True,
                         "statement": "白围巾", "evidenceBlockIds": ["B1"]},
                    ], "evidenceBlockIds": ["B1"],
                },
                {
                    "appearanceId": "A2", "episode": 7, "orderInEpisode": 1,
                    "presenceMode": "direct", "visualFacts": [],
                    "visualCues": [
                        {"dimension": "wardrobe", "formRelevant": True,
                         "statement": "深蓝夜航制服", "evidenceBlockIds": ["B2"]},
                        {"dimension": "wardrobe", "formRelevant": True,
                         "statement": "白围巾", "evidenceBlockIds": ["B2"]},
                    ], "evidenceBlockIds": ["B2"],
                },
            ], "changeEvents": [], "evidence": [
                {"blockId": "B1", "episode": 5, "sceneId": "S1", "ordinal": 1},
                {"blockId": "B2", "episode": 7, "sceneId": "S2", "ordinal": 1},
            ],
        }
        receipt = build_local_visual_receipt(case)
        self.assertEqual(2, 1 + len(receipt["additionalForms"]))

    def test_change_event_alone_does_not_invent_a_visual_form(self) -> None:
        case = {
            "schemaVersion": 1, "caseId": "VF-EVENT", "entityId": "ENT-1",
            "canonicalSurface": "白蔷薇", "appearances": [
                {
                    "appearanceId": "A1", "episode": 1, "orderInEpisode": 1,
                    "presenceMode": "direct", "visualFacts": [],
                    "visualCues": [{"dimension": "body", "formRelevant": True,
                                    "statement": "齐耳黑发", "evidenceBlockIds": ["B1"]}],
                    "evidenceBlockIds": ["B1"],
                },
                {
                    "appearanceId": "A2", "episode": 2, "orderInEpisode": 1,
                    "presenceMode": "direct", "visualFacts": [],
                    "visualCues": [{"dimension": "body", "formRelevant": True,
                                    "statement": "齐耳黑发", "evidenceBlockIds": ["B2"]}],
                    "evidenceBlockIds": ["B2"],
                },
            ], "changeEvents": [{
                "eventId": "E1", "changeKind": "transformation",
                "statement": "灯光变化", "evidenceBlockIds": ["B1"],
            }], "evidence": [
                {"blockId": "B1", "episode": 1, "sceneId": "S1", "ordinal": 1},
                {"blockId": "B2", "episode": 2, "sceneId": "S2", "ordinal": 1},
            ],
        }
        receipt = build_local_visual_receipt(case)
        self.assertEqual([], receipt["additionalForms"])
        self.assertEqual("state_only", receipt["transitions"][0]["productionImpact"])

    def test_same_scene_place_facets_and_equivalent_colors_do_not_split_forms(self) -> None:
        place_case = {
            "schemaVersion": 1, "caseId": "VF-PLACE", "entityId": "ENT-P",
            "canonicalSurface": "渡船棚", "domain": "place", "appearances": [
                {
                    "appearanceId": "P1", "episode": 1, "sceneId": "S1",
                    "orderInEpisode": 1, "presenceMode": "direct",
                    "visualFacts": ["棚顶"], "visualCues": [{
                        "dimension": "fixed_structure", "formRelevant": True,
                        "statement": "棚顶", "evidenceBlockIds": ["B1"],
                    }], "evidenceBlockIds": ["B1"],
                },
                {
                    "appearanceId": "P2", "episode": 1, "sceneId": "S1",
                    "orderInEpisode": 2, "presenceMode": "direct",
                    "visualFacts": ["棚后的窄巷"], "visualCues": [{
                        "dimension": "fixed_structure", "formRelevant": True,
                        "statement": "棚后的窄巷", "evidenceBlockIds": ["B2"],
                    }], "evidenceBlockIds": ["B2"],
                },
            ], "changeEvents": [], "evidence": [
                {"blockId": "B1", "episode": 1, "sceneId": "S1", "ordinal": 1},
                {"blockId": "B2", "episode": 1, "sceneId": "S1", "ordinal": 2},
            ],
        }
        self.assertEqual([], build_local_visual_receipt(place_case)["additionalForms"])

        color_case = {
            "schemaVersion": 1, "caseId": "VF-COLOR", "entityId": "ENT-C",
            "canonicalSurface": "红线", "domain": "object", "appearances": [
                {
                    "appearanceId": "C1", "episode": 1, "sceneId": "S1",
                    "orderInEpisode": 1, "presenceMode": "direct",
                    "visualFacts": ["红线"], "visualCues": [{
                        "dimension": "color", "formRelevant": True,
                        "statement": "红线", "evidenceBlockIds": ["B1"],
                    }], "evidenceBlockIds": ["B1"],
                },
                {
                    "appearanceId": "C2", "episode": 2, "sceneId": "S2",
                    "orderInEpisode": 1, "presenceMode": "direct",
                    "visualFacts": ["红色"], "visualCues": [{
                        "dimension": "color", "formRelevant": True,
                        "statement": "红色", "evidenceBlockIds": ["B2"],
                    }], "evidenceBlockIds": ["B2"],
                },
            ], "changeEvents": [], "evidence": [
                {"blockId": "B1", "episode": 1, "sceneId": "S1", "ordinal": 1},
                {"blockId": "B2", "episode": 2, "sceneId": "S2", "ordinal": 1},
            ],
        }
        self.assertEqual([], build_local_visual_receipt(color_case)["additionalForms"])

    def test_handling_verb_does_not_split_a_package_visual_form(self) -> None:
        case = {
            "schemaVersion": 1, "caseId": "VF-PACK", "entityId": "ENT-PACK",
            "canonicalSurface": "蓝片包", "domain": "object", "appearances": [
                {
                    "appearanceId": "A1", "episode": 5, "sceneId": "S1",
                    "orderInEpisode": 1, "presenceMode": "direct",
                    "visualFacts": ["包好"], "visualCues": [{
                        "dimension": "functional_form", "formRelevant": True,
                        "statement": "包好", "evidenceBlockIds": ["B1"],
                    }], "evidenceBlockIds": ["B1"],
                },
                {
                    "appearanceId": "A2", "episode": 5, "sceneId": "S1",
                    "orderInEpisode": 2, "presenceMode": "direct",
                    "visualFacts": ["小包"], "visualCues": [{
                        "dimension": "functional_form", "formRelevant": True,
                        "statement": "小包", "evidenceBlockIds": ["B2"],
                    }], "evidenceBlockIds": ["B2"],
                },
            ], "changeEvents": [], "evidence": [
                {"blockId": "B1", "episode": 5, "sceneId": "S1", "ordinal": 1},
                {"blockId": "B2", "episode": 5, "sceneId": "S1", "ordinal": 2},
            ],
        }
        self.assertEqual([], build_local_visual_receipt(case)["additionalForms"])

    def test_empty_container_shorthand_does_not_erase_marking_or_split_form(self) -> None:
        case = {
            "schemaVersion": 1, "caseId": "VF-EMPTY-BAG", "entityId": "ENT-BAG",
            "canonicalSurface": "空包", "domain": "object", "appearances": [
                {
                    "appearanceId": "A1", "episode": 5, "sceneId": "S1",
                    "orderInEpisode": 1, "presenceMode": "direct", "visualFacts": [],
                    "visualCues": [
                        {"dimension": "marking", "formRelevant": True,
                         "statement": "写有黑字", "evidenceBlockIds": ["B1"]},
                        {"dimension": "functional_form", "formRelevant": True,
                         "statement": "第三个小包仍为空", "evidenceBlockIds": ["B1"]},
                    ], "evidenceBlockIds": ["B1"],
                },
                {
                    "appearanceId": "A2", "episode": 6, "sceneId": "S2",
                    "orderInEpisode": 1, "presenceMode": "direct", "visualFacts": ["空包"],
                    "visualCues": [{"dimension": "functional_form", "formRelevant": True,
                                    "statement": "空包", "evidenceBlockIds": ["B2"]}],
                    "evidenceBlockIds": ["B2"],
                },
            ], "changeEvents": [], "evidence": [
                {"blockId": "B1", "episode": 5, "sceneId": "S1", "ordinal": 1},
                {"blockId": "B2", "episode": 6, "sceneId": "S2", "ordinal": 1},
            ],
        }
        receipt = build_local_visual_receipt(case)
        self.assertEqual(receipt["additionalForms"], [])
        self.assertTrue(any(
            row["statement"] == "写有黑字" for row in receipt["primaryForm"]["visualFacts"]
        ))

    def test_production_router_is_local_and_never_drops_visible_entity(self) -> None:
        batch = {
            "schemaVersion": 1, "batchId": "PRODUCTION-001", "entityIds": ["ENT-A"],
            "entities": [{
                "entityId": "ENT-A", "canonicalSurface": "沈砚", "domain": "actor",
                "members": [{"sourceCategory": "character"}],
                "forms": [{"formId": "FORM-A", "formKind": "explicit"}],
                "entityRelations": [],
                "evidence": [{"evidenceIndex": 1, "blockId": "B1"}],
            }],
        }
        receipt = build_local_production_receipt(batch)
        report = validate_production_receipt(receipt, batch)
        self.assertEqual(report.included_count, 1)
        self.assertEqual(receipt["decisions"][0]["route"], "character")

    def test_production_uses_structured_category_and_relations_not_asset_names(self) -> None:
        relation_part = {
            "relationId": "R-PART", "sourceEntityId": "ENT-PART",
            "targetEntityId": "ENT-WHOLE", "relation": "part_of",
            "evidenceBlockIds": ["B1"],
        }
        relation_subpart = {
            "relationId": "R-SUBPART", "sourceEntityId": "ENT-SUBPART",
            "targetEntityId": "ENT-PART", "relation": "part_of",
            "evidenceBlockIds": ["B1"],
        }

        def entity(entity_id: str, domain: str, category: str, relations: list[dict]) -> dict:
            return {
                "entityId": entity_id, "canonicalSurface": f"任意名称-{entity_id}",
                "domain": domain, "members": [{"sourceCategory": category}],
                "appearances": [{"preliminaryRequiresIndependentReference": False}],
                "forms": [{"formId": f"FORM-{entity_id}", "formKind": "explicit"}],
                "entityRelations": relations,
                "evidence": [{"evidenceIndex": 1, "blockId": "B1",
                              "blockType": "action"}],
            }

        entities = [
            entity("ENT-WHOLE", "object", "prop", [relation_part]),
            entity("ENT-PART", "object", "prop", [relation_part, relation_subpart]),
            entity("ENT-SUBPART", "object", "prop", [relation_subpart]),
            entity("ENT-FIXTURE", "object", "scene", []),
        ]
        entities[0]["appearances"][0]["preliminaryRequiresIndependentReference"] = True
        batch = {
            "schemaVersion": 1, "batchId": "PRODUCTION-RELATIONS",
            "entityIds": [row["entityId"] for row in entities], "entities": entities,
        }
        receipt = build_local_production_receipt(batch)
        decisions = {row["entityId"]: row for row in receipt["decisions"]}
        self.assertTrue(decisions["ENT-WHOLE"]["include"])
        self.assertEqual(decisions["ENT-PART"]["suppressIntoEntityId"], "ENT-WHOLE")
        self.assertEqual(decisions["ENT-SUBPART"]["suppressIntoEntityId"], "ENT-WHOLE")
        self.assertEqual(decisions["ENT-FIXTURE"]["suppressionMode"], "scene_fixture")

    def test_character_evidence_beats_one_extra_alias_vote(self) -> None:
        batch = {
            "schemaVersion": 1, "batchId": "PRODUCTION-CHAR", "entityIds": ["ENT-A"],
            "entities": [{
                "entityId": "ENT-A", "canonicalSurface": "角色甲", "domain": "actor",
                "members": [{"sourceCategory": "extra"}, {"sourceCategory": "character"}],
                "appearances": [],
                "forms": [{"formId": "FORM-A", "formKind": "explicit"}],
                "entityRelations": [],
                "evidence": [{"evidenceIndex": 1, "blockId": "B1"}],
            }],
        }
        receipt = build_local_production_receipt(batch)
        self.assertEqual(receipt["decisions"][0]["route"], "character")

    def test_placed_on_support_is_not_mistaken_for_interacted_prop(self) -> None:
        relation = {
            "relationId": "R-PLACED", "sourceEntityId": "ENT-WATCH",
            "targetEntityId": "ENT-TABLE", "relation": "placed_on",
            "evidenceBlockIds": ["B1"],
        }

        def entity(entity_id: str) -> dict:
            return {
                "entityId": entity_id, "canonicalSurface": entity_id,
                "domain": "object", "members": [{"sourceCategory": "prop"}],
                "appearances": [{"preliminaryRequiresIndependentReference": False}],
                "forms": [{"formId": f"FORM-{entity_id}", "formKind": "explicit"}],
                "entityRelations": [relation],
                "evidence": [{"evidenceIndex": 1, "blockId": "B1", "blockType": "action"}],
            }

        batch = {
            "schemaVersion": 1, "batchId": "PRODUCTION-DIRECTION",
            "entityIds": ["ENT-WATCH", "ENT-TABLE"],
            "entities": [entity("ENT-WATCH"), entity("ENT-TABLE")],
        }
        decisions = {
            row["entityId"]: row
            for row in build_local_production_receipt(batch)["decisions"]
        }
        self.assertTrue(decisions["ENT-WATCH"]["include"])
        self.assertFalse(decisions["ENT-TABLE"]["include"])
        self.assertEqual(decisions["ENT-TABLE"]["reasonCode"], "ordinary_object")

    def test_plot_container_and_readable_marking_are_independent_props(self) -> None:
        contains = {
            "relationId": "R-CONTAINS", "sourceEntityId": "ENT-BAG",
            "targetEntityId": "ENT-TICKET", "relation": "contains",
            "evidenceBlockIds": ["B1"],
        }

        def entity(entity_id: str, *, cues: list[dict] | None = None) -> dict:
            return {
                "entityId": entity_id, "canonicalSurface": entity_id,
                "domain": "object", "members": [{"sourceCategory": "prop"}],
                "appearances": [{
                    "preliminaryRequiresIndependentReference": False,
                    "visualCues": cues or [],
                }],
                "forms": [{"formId": f"FORM-{entity_id}", "formKind": "explicit"}],
                "entityRelations": [contains] if entity_id in {"ENT-BAG", "ENT-TICKET"} else [],
                "evidence": [{"evidenceIndex": 1, "blockId": "B1", "blockType": "action"}],
            }

        marking = [{
            "dimension": "marking", "formRelevant": True,
            "statement": "通缉告示上的签发文字", "evidenceBlockIds": ["B1"],
        }]
        entities = [entity("ENT-BAG"), entity("ENT-TICKET"), entity("ENT-NOTICE", cues=marking)]
        batch = {
            "schemaVersion": 1, "batchId": "PRODUCTION-MARKING-CONTAINER",
            "entityIds": [row["entityId"] for row in entities], "entities": entities,
        }
        decisions = {
            row["entityId"]: row
            for row in build_local_production_receipt(batch)["decisions"]
        }
        self.assertTrue(decisions["ENT-BAG"]["include"])
        self.assertFalse(decisions["ENT-TICKET"]["include"])
        self.assertTrue(decisions["ENT-NOTICE"]["include"])

    def test_strong_object_surface_containment_reaches_agent_component(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            store = EvidenceStore(Path(temporary))
            store.initialize()
            for index, surface in enumerate(["蓝片", "蓝色镜片碎片"], 1):
                store.connection.execute(
                    "INSERT INTO local_subjects VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    [f"S{index}", f"P{index}", index, f"SC{index}", "object", surface,
                     surface, [surface], [], [], [f"B{index}"], "prop", "{}", index],
                )
            score_all_pairs(store)
            components, _ = build_resolution_components(store)
            matching = [row for row in components if set(row["memberIds"]) == {"S1", "S2"}]
            self.assertEqual(len(matching), 1)
            self.assertTrue(component_requires_agent(matching[0]))
            self.assertEqual(matching[0]["scoredEdges"][0]["terminalState"], "AMBIGUOUS")
            self.assertLess(
                matching[0]["scoredEdges"][0]["leftId"],
                matching[0]["scoredEdges"][0]["rightId"],
            )
            store.close()

    def test_nearby_descriptive_actor_reaches_small_identity_adjudication(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            store = EvidenceStore(Path(temporary))
            store.initialize()
            for subject_id, surface, block_id in [
                ("S1", "沈砚", "EP001-S001-B0018"),
                ("S2", "穿过它的人", "EP001-S001-B0019"),
            ]:
                store.connection.execute(
                    "INSERT INTO local_subjects VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    [subject_id, "EP001-P001", 1, "EP001-S001", "actor", surface,
                     surface, [surface], [], [], [block_id], "character", "{}", 1],
                )
            score_all_pairs(store)
            self.assertEqual(
                store.connection.execute(
                    "SELECT terminal_state FROM pair_scores WHERE left_id = 'S1' AND right_id = 'S2'"
                ).fetchone()[0],
                "AMBIGUOUS",
            )
            store.close()

    def test_agent_alias_overlap_is_ambiguous_and_bare_actor_label_is_not_same(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            store = EvidenceStore(Path(temporary))
            store.initialize()
            rows = [
                ("S1", "男人", ["男人", "灰雀"], "EP001-S001-B0001"),
                ("S2", "周小满", ["周小满", "灰雀"], "EP002-S001-B0001"),
                ("S3", "男人", ["男人"], "EP003-S001-B0001"),
            ]
            for index, (subject_id, surface, aliases, block_id) in enumerate(rows, 1):
                store.connection.execute(
                    "INSERT INTO local_subjects VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    [subject_id, f"P{index}", index, f"EP{index:03d}-S001", "actor",
                     surface, surface, aliases, [], [], [block_id], "character", "{}", index],
                )
            score_all_pairs(store)
            states = {
                (row[0], row[1]): row[2]
                for row in store.connection.execute(
                    "SELECT left_id, right_id, terminal_state FROM pair_scores"
                ).fetchall()
            }
            self.assertEqual(states[("S1", "S2")], "AMBIGUOUS")
            self.assertEqual(states[("S1", "S3")], "AMBIGUOUS")
            store.close()

    def test_exact_non_actor_surface_never_creates_an_automatic_identity_clique(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            store = EvidenceStore(Path(temporary))
            store.initialize()
            rows = [
                ("O1", "钥匙", "EP001-S001-B0001"),
                ("O2", "钥匙", "EP002-S001-B0001"),
                ("O3", "银狐面具", "EP003-S001-B0001"),
                ("O4", "银狐面具", "EP004-S001-B0001"),
            ]
            for index, (subject_id, surface, block_id) in enumerate(rows, 1):
                store.connection.execute(
                    "INSERT INTO local_subjects VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    [subject_id, f"P{index}", index, f"EP{index:03d}-S001", "object",
                     surface, surface, [surface], [], [], [block_id], "prop", "{}", index],
                )
            score_all_pairs(store)
            states = {
                (row[0], row[1]): row[2]
                for row in store.connection.execute(
                    "SELECT left_id, right_id, terminal_state FROM pair_scores"
                ).fetchall()
            }
            self.assertEqual(states[("O1", "O2")], "AUTO_DIFFERENT")
            self.assertEqual(states[("O3", "O4")], "AMBIGUOUS")
            self.assertNotIn("AUTO_SAME", states.values())
            store.close()

    def test_online_pair_scoring_never_runs_splink(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            store = EvidenceStore(Path(temporary))
            store.initialize()
            for index, (subject_id, surface, category) in enumerate([
                ("S1", "沈砚", "character"),
                ("S2", "沈砚", "character"),
                ("S3", "巡灯员", "extra"),
                ("S4", "巡灯员", "extra"),
            ], 1):
                store.connection.execute(
                    "INSERT INTO local_subjects VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    [subject_id, f"P{index}", index, f"SC{index}", "actor", surface,
                     surface, [surface], [], [], [f"B{index}"], category, "{}", index],
                )
            report = score_all_pairs(store)
            self.assertEqual(report.local_prediction_count, 6)
            states = {
                (row[0], row[1]): row[2]
                for row in store.connection.execute(
                    "SELECT left_id, right_id, terminal_state FROM pair_scores WHERE model_version = ?",
                    [LOCAL_PAIR_MODEL_VERSION],
                ).fetchall()
            }
            self.assertEqual(states[("S1", "S2")], "AUTO_SAME")
            self.assertEqual(states[("S3", "S4")], "AMBIGUOUS", "同岗位不能证明同一个人或同一群体")
            store.close()


if __name__ == "__main__":
    unittest.main()
