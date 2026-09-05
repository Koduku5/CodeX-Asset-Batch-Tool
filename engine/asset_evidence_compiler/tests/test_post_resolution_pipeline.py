from __future__ import annotations

import json
import tempfile
import unittest
from engine.asset_evidence_compiler.scoring import LOCAL_PAIR_MODEL_VERSION
from pathlib import Path

from engine.asset_evidence_compiler.exclusion_audit import (
    apply_exclusion_promotions,
    build_exclusion_audit_batch,
    validate_exclusion_audit_receipt,
)
from engine.asset_evidence_compiler.component_builder import (
    build_resolution_components,
    component_requires_agent,
    derive_covisible_actor_constraints,
)
from engine.asset_evidence_compiler.entity_materialization import (
    _deduplicate_related_rows,
    _local_related_rows,
)
from engine.asset_evidence_compiler.form_materialization import materialize_forms
from engine.asset_evidence_compiler.incremental_pairs import (
    MAX_PAIR_CHUNK_SIZE,
    compute_incremental_pair_features,
)
from engine.asset_evidence_compiler.production_decision import (
    build_production_batches,
    build_production_prompt,
    validate_production_receipt,
)
from engine.asset_evidence_compiler.production_materialization import (
    _entity_script_facts,
    _entity_script_facts_by_entity,
    materialize_production_assets,
)
from engine.asset_evidence_compiler.store import EvidenceStore
from engine.asset_evidence_compiler.visual_case_builder import build_visual_cases
from engine.asset_evidence_compiler.review_cases import build_review_cases
from engine.asset_evidence_compiler.visual_form_validation import (
    validate_visual_form_receipt,
)


class PostResolutionPipelineTest(unittest.TestCase):
    def _seed_entity_store(self, root: Path) -> EvidenceStore:
        store = EvidenceStore(root)
        store.initialize()
        connection = store.connection
        connection.execute(
            "INSERT INTO blocks VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            ["EP001-S001-B0001", 1, "EP001-S001", 1, "action", None, "沈砚脱下灰斗篷。", 1],
        )
        connection.execute(
            "INSERT INTO local_subjects VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [
                "EP001-P001:shen", "EP001-P001", 1, "EP001-S001", "actor", "沈砚", "沈砚",
                ["沈砚"], [], [], ["EP001-S001-B0001"], "character", "{}", 1,
            ],
        )
        connection.executemany(
            "INSERT INTO appearances VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [
                [
                    "EP001-P001:shen-visible", "EP001-P001:shen", 1, "EP001-S001", 1,
                    "direct", True, "固定身份角色", ["灰斗篷"], ["EP001-S001-B0001"], 1,
                ],
                [
                    "EP001-P001:shen-voice", "EP001-P001:shen", 1, "EP001-S001", 2,
                    "voice_only", False, None, [], ["EP001-S001-B0001"], 1,
                ],
            ],
        )
        connection.execute(
            "INSERT INTO change_events VALUES (?, ?, ?, ?, ?, ?)",
            ["EP001-P001:change-1", "EP001-P001:shen", "wardrobe", "脱下灰斗篷", ["EP001-S001-B0001"], 1],
        )
        connection.execute(
            "INSERT INTO facts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [
                "EP001-P001:fact-1", "EP001-P001:shen", "identity", "identity", "沈砚是调查员",
                ["EP001-S001-B0001"], 1, None, 1,
            ],
        )
        connection.execute(
            "INSERT INTO entities VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [
                "entity-run", "ENT-1", "actor", "沈砚", ["沈砚"], 1, 1, True, True,
                "cp-sat-v1",
            ],
        )
        connection.execute(
            "INSERT INTO entity_memberships VALUES (?, ?, ?, ?)",
            ["entity-run", "ENT-1", "EP001-P001:shen", "cp-sat-v1"],
        )
        return store

    def test_exclusion_promotion_is_validated_and_idempotent(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            store = EvidenceStore(Path(temporary))
            store.initialize()
            store.connection.execute(
                "INSERT INTO blocks VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                ["EP001-S001-B0001", 1, "EP001-S001", 1, "action", None, "桌上有一只怀表。", 1],
            )
            store.connection.execute(
                "INSERT INTO exclusions VALUES (?, ?, ?, ?, ?, ?)",
                ["EX-1", "EP001-P001", "怀表", "普通物件", ["EP001-S001-B0001"], 1],
            )
            batch = build_exclusion_audit_batch(store)
            receipt = {
                "schemaVersion": 1,
                "batchId": batch["batchId"],
                "decisions": [{
                    "exclusionId": "EX-1", "status": "PROMOTE", "reason": "有明确可见本体",
                    "evidenceBlockIds": ["EP001-S001-B0001"],
                }],
                "promotions": [{
                    "exclusionId": "EX-1", "promotionKey": "pocket-watch", "preferredSurface": "怀表",
                    "domain": "object", "sourceCategory": "prop", "presenceMode": "direct",
                    "visualFacts": ["桌上有一只怀表"], "evidenceBlockIds": ["EP001-S001-B0001"],
                }],
                "unresolved": [],
            }
            report = validate_exclusion_audit_receipt(receipt, batch)
            self.assertEqual(report.promotion_count, 1)
            first = apply_exclusion_promotions(store, receipt=receipt, batch=batch)
            second = apply_exclusion_promotions(store, receipt=receipt, batch=batch)
            self.assertFalse(first[0]["skipped"])
            self.assertTrue(second[0]["skipped"])
            self.assertEqual(
                store.connection.execute("SELECT count(*) FROM local_subjects").fetchone()[0], 1,
            )
            store.close()

    def test_dialogue_only_vocative_cannot_promote_a_duplicate_direct_actor(self) -> None:
        batch = {
            "schemaVersion": 1,
            "batchId": "EXCLUSION-AUDIT-001",
            "exclusions": [{
                "exclusionId": "EX-1",
                "packetId": "EP001-P001",
                "item": "梁师傅",
                "originalReason": "称呼",
                "evidence": [
                    {
                        "blockId": "EP001-S001-B0001", "episode": 1,
                        "sceneId": "EP001-S001", "blockType": "dialogue",
                        "speaker": "闻骁", "rawText": "闻骁：梁师傅，你迟了。",
                    },
                    {
                        "blockId": "EP001-S001-B0002", "episode": 1,
                        "sceneId": "EP001-S001", "blockType": "dialogue",
                        "speaker": "男人", "rawText": "男人：我不姓梁。",
                    },
                ],
            }],
        }
        receipt = {
            "schemaVersion": 1,
            "batchId": "EXCLUSION-AUDIT-001",
            "decisions": [{
                "exclusionId": "EX-1", "status": "PROMOTE", "reason": "称呼有目标",
                "evidenceBlockIds": ["EP001-S001-B0001", "EP001-S001-B0002"],
            }],
            "promotions": [{
                "exclusionId": "EX-1", "promotionKey": "liang", "preferredSurface": "男人",
                "domain": "actor", "sourceCategory": "character", "presenceMode": "direct",
                "visualFacts": [],
                "evidenceBlockIds": ["EP001-S001-B0001", "EP001-S001-B0002"],
            }],
            "unresolved": [],
        }
        with self.assertRaisesRegex(ValueError, "Direct actor promotion needs action/stage evidence"):
            validate_exclusion_audit_receipt(receipt, batch)

    def test_component_statistics_keep_must_and_cannot_separate(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            store = EvidenceStore(Path(temporary))
            store.initialize()
            connection = store.connection
            connection.execute(
                "INSERT INTO blocks VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                ["EP001-S001-B0001", 1, "EP001-S001", 1, "action", None, "周炎出现。", 1],
            )
            for subject_id, packet_id, surface in [
                ("original", "EP001-P001", "周炎"),
                ("recovery", "RECOVERY:EX-1", "灰周炎"),
            ]:
                connection.execute(
                    "INSERT INTO local_subjects VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    [
                        subject_id, packet_id, 1, "EP001-S001", "actor", surface, surface,
                        [surface], [], [], ["EP001-S001-B0001"], "character", "{}", 1,
                    ],
                )
                connection.execute(
                    "INSERT INTO appearances VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    [
                        f"{subject_id}:appearance", subject_id, 1, "EP001-S001", 1,
                        "direct", True, "角色", [], ["EP001-S001-B0001"], 1,
                    ],
                )
            _, report = build_resolution_components(store)
            self.assertEqual(report.hard_must_count, 1)
            self.assertEqual(report.hard_cannot_count, 0)
            store.close()

    def test_explicit_same_as_overrides_same_scene_covisibility(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            store = EvidenceStore(Path(temporary))
            store.initialize()
            connection = store.connection
            connection.executemany(
                "INSERT INTO blocks VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                [
                    ["EP001-S001-B0001", 1, "EP001-S001", 1, "dialogue", "男人", "男人：沈砚。", 1],
                    ["EP001-S001-B0002", 1, "EP001-S001", 2, "action", None, "沈砚走到灯座前。", 1],
                ],
            )
            for subject_id, surface, evidence_id in [
                ("man", "男人", "EP001-S001-B0001"),
                ("shen", "沈砚", "EP001-S001-B0002"),
            ]:
                connection.execute(
                    "INSERT INTO local_subjects VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    [
                        subject_id, "EP001-P001", 1, "EP001-S001", "actor", surface,
                        surface, [surface], [], [], [evidence_id], "character", "{}", 1,
                    ],
                )
                connection.execute(
                    "INSERT INTO appearances VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    [
                        f"{subject_id}:appearance", subject_id, 1, "EP001-S001", 1,
                        "direct", False, None, [], [evidence_id], 1,
                    ],
                )
            connection.execute(
                "INSERT INTO relations VALUES (?, ?, ?, ?, ?, ?, ?)",
                [
                    "same-as", "man", "same_as", "shen", "男人自报姓名为沈砚。",
                    ["EP001-S001-B0001", "EP001-S001-B0002"], 1,
                ],
            )
            constraints = derive_covisible_actor_constraints(store)
            matching = [
                constraint for constraint in constraints
                if {constraint.left_id, constraint.right_id} == {"man", "shen"}
            ]
            self.assertEqual(len(matching), 1)
            self.assertEqual(matching[0].kind.value, "MUST_LINK")
            self.assertIn("显式关系", matching[0].reason)
            store.close()

    def test_same_scene_different_beats_are_not_a_hard_cannot_link(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            store = EvidenceStore(Path(temporary))
            store.initialize()
            connection = store.connection
            connection.executemany(
                "INSERT INTO blocks VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                [
                    ["EP001-S001-B0001", 1, "EP001-S001", 1, "action", None, "沈砚走入。", 1],
                    ["EP001-S001-B0002", 1, "EP001-S001", 2, "action", None, "穿斗篷的人离开。", 1],
                ],
            )
            for subject_id, surface, evidence_id in [
                ("named", "沈砚", "EP001-S001-B0001"),
                ("described", "穿斗篷的人", "EP001-S001-B0002"),
            ]:
                connection.execute(
                    "INSERT INTO local_subjects VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    [subject_id, "EP001-P001", 1, "EP001-S001", "actor", surface,
                     surface, [surface], [], [], [evidence_id], "character", "{}", 1],
                )
                connection.execute(
                    "INSERT INTO appearances VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    [f"{subject_id}:appearance", subject_id, 1, "EP001-S001", 1,
                     "direct", False, None, [], [evidence_id], 1],
                )
            constraints = derive_covisible_actor_constraints(store)
            self.assertFalse(any(
                {row.left_id, row.right_id} == {"named", "described"}
                for row in constraints
            ))
            store.close()

    def test_incremental_pairs_compare_new_subject_with_every_compatible_prior_subject(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            store = EvidenceStore(Path(temporary))
            store.initialize()
            def insert_subject(subject_id: str, packet_id: str, episode: int, surface: str) -> None:
                store.connection.execute(
                    "INSERT INTO local_subjects VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    [
                        subject_id, packet_id, episode, f"EP{episode:03d}-S001", "actor", surface, surface,
                        [surface], [], [], [f"EP{episode:03d}-S001-B0001"], "character", "{}", episode,
                    ],
                )
            insert_subject("one", "EP001-P001", 1, "老周")
            first = compute_incremental_pair_features(store, packet_id="EP001-P001")
            insert_subject("two", "EP002-P001", 2, "周炎")
            insert_subject("three", "EP002-P001", 2, "铁血侠")
            second = compute_incremental_pair_features(store, packet_id="EP002-P001")
            self.assertEqual(first.inserted_pair_count, 0)
            self.assertEqual(second.inserted_pair_count, 3)
            self.assertEqual(
                store.connection.execute("SELECT count(*) FROM pair_audit WHERE state = 'FEATURE_READY'").fetchone()[0],
                3,
            )
            self.assertEqual(
                store.connection.execute("SELECT count(*) FROM pair_features_v4").fetchone()[0],
                3,
            )
            self.assertEqual(
                store.connection.execute(
                    "SELECT count(*) FROM pair_scores WHERE model_version = ?", [LOCAL_PAIR_MODEL_VERSION]
                ).fetchone()[0],
                3,
            )
            self.assertEqual(
                store.connection.execute(
                    """
                    SELECT count(*)
                    FROM pair_features_v4 v
                    JOIN pair_features_compat f
                      ON f.left_id = v.left_id AND f.right_id = v.right_id
                     AND f.model_input_version = v.model_input_version
                    JOIN pair_audit a
                      ON a.left_id = v.left_id AND a.right_id = v.right_id
                     AND a.model_input_version = v.model_input_version
                    """
                ).fetchone()[0],
                3,
            )
            store.close()

    def test_incremental_pair_chunk_size_cannot_exceed_v4_memory_guard(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            store = EvidenceStore(Path(temporary))
            store.initialize()
            with self.assertRaisesRegex(ValueError, "memory-safety limit"):
                compute_incremental_pair_features(
                    store,
                    packet_id="EP001-P001",
                    chunk_size=MAX_PAIR_CHUNK_SIZE + 1,
                )
            store.close()

    def test_related_only_component_is_deterministic_not_an_agent_identity_case(self) -> None:
        component = {
            "componentId": "RC-RELATED",
            "scoredEdges": [{
                "edgeId": "cloak::rain-cloak",
                "terminalState": "RELATED_ONLY",
            }],
        }
        self.assertFalse(component_requires_agent(component))
        self.assertTrue(component_requires_agent({
            "componentId": "RC-AMBIGUOUS",
            "scoredEdges": [{"edgeId": "a::b", "terminalState": "AMBIGUOUS"}],
        }))

    def test_related_only_edge_writes_local_related_audit_without_agent(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            store = EvidenceStore(Path(temporary))
            store.initialize()
            store.connection.executemany(
                "INSERT INTO local_subjects VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [
                    [
                        "left", "EP001-P001", 1, "EP001-S001", "object", "旧雨披", "旧雨披",
                        ["旧雨披"], [], [], ["EP001-S001-B0001"], "prop", "{}", 1,
                    ],
                    [
                        "right", "EP002-P001", 2, "EP002-S001", "object", "灰斗篷", "灰斗篷",
                        ["灰斗篷"], [], [], ["EP002-S001-B0002"], "prop", "{}", 2,
                    ],
                ],
            )
            rows, judgements = _local_related_rows(
                store,
                run_id="entity-run",
                component_id="RC-RELATED",
                component={"scoredEdges": [{
                    "edgeId": "left::right", "leftId": "left", "rightId": "right",
                    "terminalState": "RELATED_ONLY",
                }]},
                entity_by_member={"left": "ENT-LEFT", "right": "ENT-RIGHT"},
            )
            self.assertEqual(rows[0]["relation"], "local_related_object_candidate")
            self.assertEqual(rows[0]["evidenceBlockIds"], ["EP001-S001-B0001", "EP002-S001-B0002"])
            self.assertEqual(judgements[0][3], "RELATED")
            store.close()

    def test_repeated_identical_related_relation_is_one_ledger_row(self) -> None:
        relation = {
            "relationId": "REL-same",
            "sourceEntityId": "ENT-LEFT",
            "targetEntityId": "ENT-RIGHT",
            "relation": "local_related_object_candidate",
            "evidenceBlockIds": ["EP001-S001-B0001", "EP002-S001-B0002"],
        }
        self.assertEqual(
            _deduplicate_related_rows([relation, {**relation}]),
            [relation],
        )

    def test_duplicate_relation_id_with_different_evidence_is_rejected(self) -> None:
        relation = {
            "relationId": "REL-same",
            "sourceEntityId": "ENT-LEFT",
            "targetEntityId": "ENT-RIGHT",
            "relation": "local_related_object_candidate",
            "evidenceBlockIds": ["EP001-S001-B0001"],
        }
        with self.assertRaisesRegex(ValueError, "different audit payload"):
            _deduplicate_related_rows([
                relation,
                {**relation, "evidenceBlockIds": ["EP002-S001-B0002"]},
            ])

    def test_visual_form_materialization_covers_visual_and_nonvisual_appearances(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            store = self._seed_entity_store(root / "store")
            case = {
                "caseId": "VF-1", "entityId": "ENT-1",
                "appearances": [
                    {"appearanceId": "EP001-P001:shen-visible", "presenceMode": "direct"},
                    {"appearanceId": "EP001-P001:shen-voice", "presenceMode": "voice_only"},
                ],
                "changeEvents": [{"eventId": "EP001-P001:change-1"}],
                "evidence": [{"blockId": "EP001-S001-B0001"}],
            }
            receipt = {
                "schemaVersion": 1, "caseId": "VF-1", "entityId": "ENT-1",
                "primaryForm": {
                    "formKey": "cloak-off", "label": "脱斗篷后", "requiresSeparateProductionAsset": True,
                    "appearanceIds": ["EP001-P001:shen-visible"], "eventIds": ["EP001-P001:change-1"],
                    "visualFacts": [{"statement": "灰斗篷", "evidenceBlockIds": ["EP001-S001-B0001"]}],
                    "evidenceBlockIds": ["EP001-S001-B0001"],
                }, "additionalForms": [],
                "neutralAppearanceIds": [],
                "nonVisualAppearanceIds": ["EP001-P001:shen-voice"],
                "transitions": [{
                    "eventId": "EP001-P001:change-1", "fromFormKey": None, "toFormKey": "cloak-off",
                    "productionImpact": "new_form", "evidenceBlockIds": ["EP001-S001-B0001"],
                }],
                "unresolved": [],
            }
            validation = validate_visual_form_receipt(receipt, case)
            self.assertEqual(validation.nonvisual_appearance_count, 1)
            cases, adjudications = root / "cases", root / "adjudications"
            cases.mkdir()
            adjudications.mkdir()
            (cases / "VF-1.json").write_text(json.dumps(case), encoding="utf-8")
            (adjudications / "VF-1.json").write_text(json.dumps(receipt), encoding="utf-8")
            forms, report = materialize_forms(
                store, entity_run_id="entity-run", cases_directory=cases,
                adjudications_directory=adjudications, run_id="form-run",
            )
            self.assertEqual(report.appearance_count, 2)
            self.assertEqual(report.form_count, 2)
            self.assertEqual(report.transition_count, 1)
            self.assertEqual({row["formKind"] for row in forms}, {"explicit", "nonvisual"})
            store.close()

    def test_visual_case_uses_appearance_fact_variation_without_change_event(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            store = self._seed_entity_store(Path(temporary) / "store")
            store.connection.execute("DELETE FROM change_events")
            store.connection.execute(
                "INSERT INTO blocks VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                [
                    "EP001-S001-B0002", 1, "EP001-S001", 2, "dialogue", "叶蘅",
                    "左眉的疤。", 1,
                ],
            )
            store.connection.execute(
                "INSERT INTO appearances VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [
                    "EP002-P001:shen-visible", "EP001-P001:shen", 2, "EP002-S001", 1,
                    "direct", False, None, ["深蓝工装"], ["EP001-S001-B0001"], 2,
                ],
            )
            store.connection.execute(
                "INSERT INTO appearance_visual_cues VALUES (?, ?, ?, ?, ?, ?, ?)",
                [
                    "EP001-P001:shen-visible", 1, "wardrobe", True,
                    "灰斗篷", ["EP001-S001-B0002"], 1,
                ],
            )
            store.connection.execute(
                "INSERT INTO appearance_visual_cues VALUES (?, ?, ?, ?, ?, ?, ?)",
                [
                    "EP002-P001:shen-visible", 1, "wardrobe", True,
                    "深蓝工装", ["EP001-S001-B0001"], 2,
                ],
            )
            cases, report = build_visual_cases(store, entity_run_id="entity-run")
            self.assertEqual(len(cases), 1)
            self.assertEqual(report.visual_fact_variation_case_count, 1)
            self.assertEqual(
                {row["appearanceId"] for row in cases[0]["appearances"]},
                {"EP001-P001:shen-visible", "EP001-P001:shen-voice", "EP002-P001:shen-visible"},
            )
            self.assertIn(
                "EP001-S001-B0002",
                {row["blockId"] for row in cases[0]["evidence"]},
            )
            store.close()

    def test_visual_case_uses_only_form_relevant_cue_variation(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            store = self._seed_entity_store(Path(temporary) / "store")
            store.connection.execute("DELETE FROM change_events")
            store.connection.execute(
                "INSERT INTO appearance_visual_cues VALUES (?, ?, ?, ?, ?, ?, ?)",
                [
                    "EP001-P001:shen-visible", 1, "staging_location", False,
                    "柜台上", ["EP001-S001-B0001"], 1,
                ],
            )
            store.connection.execute(
                "INSERT INTO appearances VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [
                    "EP002-P001:shen-visible", "EP001-P001:shen", 2, "EP002-S001", 1,
                    "direct", False, None, ["拿起钥匙"], ["EP001-S001-B0001"], 2,
                ],
            )
            store.connection.execute(
                "INSERT INTO appearance_visual_cues VALUES (?, ?, ?, ?, ?, ?, ?)",
                [
                    "EP002-P001:shen-visible", 1, "interaction", False,
                    "拿起钥匙", ["EP001-S001-B0001"], 2,
                ],
            )
            cases, report = build_visual_cases(store, entity_run_id="entity-run")
            self.assertEqual(cases, [])
            self.assertEqual(report.visual_fact_variation_case_count, 0)
            store.close()

    def test_review_cases_are_client_decision_cards_not_pair_rows(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            store = EvidenceStore(Path(temporary))
            store.initialize()
            store.connection.execute(
                "INSERT INTO human_components VALUES (?, ?, ?)",
                ["entity-run", "RC-0001", json.dumps([{
                    "leftId": "EP001:gray-man", "rightId": "EP003:man",
                    "relation": "ambiguous", "evidenceBlockIds": ["B1"],
                    "memberIds": ["EP001:gray-man", "EP003:man"],
                    "affectedMemberIds": ["EP001:gray-man", "EP003:man"],
                    "visualMemberIds": ["EP001:gray-man"],
                    "partitionAlternatives": [
                        {"caseOptionId": "keep_partition", "label": "保留全局最优分区",
                         "partition": [["EP001:gray-man", "EP003:man"]],
                         "objectiveDelta": 0, "productionImpact": {
                             "visualEntityCount": 1, "changesVisualEntityCount": False,
                             "affectedVisualMemberCount": 1,
                         }},
                        {"caseOptionId": "different", "label": "拆分这组身份链",
                         "partition": [["EP001:gray-man"], ["EP003:man"]],
                         "objectiveDelta": 500, "productionImpact": {
                             "visualEntityCount": 1, "changesVisualEntityCount": False,
                             "affectedVisualMemberCount": 1,
                         }},
                    ],
                }])],
            )
            store.connection.execute(
                "INSERT INTO visual_human_components VALUES (?, ?, ?)",
                ["form-run", "VF-1", json.dumps([{
                    "itemId": "appearance-group", "reason": "服装事实冲突", "evidenceBlockIds": ["B2"],
                }])],
            )
            cases, report = build_review_cases(store, entity_run_id="entity-run", form_run_id="form-run")
            self.assertEqual(report.case_count, 2)
            # Review cards are ordered by production impact, not by component id or
            # model confidence.  The visual-form split changes the production set
            # directly, so it must precede the identity card in this fixture.
            self.assertEqual(cases[0]["question"], "这些外观差异需要拆成独立制作形态吗？")
            self.assertEqual(cases[0]["options"][1]["caseOptionId"], "new_form")
            identity_case = next(case for case in cases if case["kind"] == "identity")
            self.assertEqual(identity_case["question"], "这些跨集出现和称呼，指的是同一个对象吗？")
            self.assertEqual(identity_case["options"][0]["caseOptionId"], "keep_partition")
            self.assertEqual(identity_case["options"][1]["partition"], [
                ["EP001:gray-man"], ["EP003:man"],
            ])
            self.assertEqual(identity_case["affectedMemberIds"], [
                "EP001:gray-man", "EP003:man",
            ])
            self.assertEqual(identity_case["actualVisualMemberIds"], ["EP001:gray-man"])
            self.assertEqual(len(identity_case["partitionAlternatives"]), 2)
            store.close()

    def test_production_materialization_keeps_design_proposals_out_of_facts(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            store = self._seed_entity_store(root)
            case = {
                "caseId": "VF-1", "entityId": "ENT-1",
                "appearances": [
                    {"appearanceId": "EP001-P001:shen-visible", "presenceMode": "direct"},
                    {"appearanceId": "EP001-P001:shen-voice", "presenceMode": "voice_only"},
                ], "changeEvents": [{"eventId": "EP001-P001:change-1"}],
                "evidence": [{"blockId": "EP001-S001-B0001"}],
            }
            visual_receipt = {
                "schemaVersion": 1, "caseId": "VF-1", "entityId": "ENT-1",
                "primaryForm": {
                    "formKey": "cloak-off", "label": "脱斗篷后", "requiresSeparateProductionAsset": True,
                    "appearanceIds": ["EP001-P001:shen-visible"], "eventIds": ["EP001-P001:change-1"],
                    "visualFacts": [{"statement": "灰斗篷", "evidenceBlockIds": ["EP001-S001-B0001"]}],
                    "evidenceBlockIds": ["EP001-S001-B0001"],
                }, "additionalForms": [], "neutralAppearanceIds": [], "nonVisualAppearanceIds": ["EP001-P001:shen-voice"],
                "transitions": [{
                    "eventId": "EP001-P001:change-1", "fromFormKey": None, "toFormKey": "cloak-off",
                    "productionImpact": "new_form", "evidenceBlockIds": ["EP001-S001-B0001"],
                }], "unresolved": [],
            }
            forms, _ = materialize_forms(
                store, entity_run_id="entity-run",
                case_payloads={"VF-1": case},
                adjudication_payloads={"VF-1": visual_receipt},
                run_id="form-run",
            )
            form_id = next(row["formId"] for row in forms if row["formKind"] == "explicit")
            generated_batches = build_production_batches(
                store, entity_run_id="entity-run", form_run_id="form-run", max_estimated_tokens=500,
            )
            self.assertEqual(
                _entity_script_facts_by_entity(
                    store, entity_run_id="entity-run",
                )["ENT-1"],
                _entity_script_facts(
                    store, entity_run_id="entity-run", entity_id="ENT-1",
                ),
            )
            self.assertEqual(
                [entity["entityId"] for batch in generated_batches for entity in batch["entities"]],
                ["ENT-1"],
            )
            self.assertLessEqual(generated_batches[0]["estimatedTokens"], 500)
            batch = {
                "schemaVersion": 1, "batchId": "PRODUCTION-001", "entities": [{
                    "entityId": "ENT-1", "evidence": [{"evidenceIndex": 1, "blockId": "EP001-S001-B0001"}],
                    "forms": [{"formId": form_id, "formKind": "explicit"}],
                }],
            }
            receipt = {
                "schemaVersion": 1, "batchId": "PRODUCTION-001", "decisions": [{
                    "entityId": "ENT-1", "include": True, "route": "character",
                    "productionFormIds": [form_id], "suppressIntoEntityId": None, "suppressionMode": None,
                    "reasonCode": "specific_identity_continuity", "reason": "固定身份",
                    "evidenceIndexes": [1],
                }], "unresolved": [],
            }
            prompt = build_production_prompt(batch)
            self.assertIn('"evidenceIndex": 1', prompt)
            self.assertNotIn("EP001-S001-B0001", prompt)
            self.assertEqual(validate_production_receipt(receipt, batch).included_count, 1)
            invalid_index_receipt = json.loads(json.dumps(receipt))
            invalid_index_receipt["decisions"][0]["evidenceIndexes"] = [99]
            with self.assertRaisesRegex(ValueError, "unknown evidence indexes"):
                validate_production_receipt(invalid_index_receipt, batch)
            assets, report = materialize_production_assets(
                store, entity_run_id="entity-run", form_run_id="form-run",
                batch_payloads={"PRODUCTION-001": batch},
                receipt_payloads={"PRODUCTION-001": receipt},
                run_id="production-run",
            )
            self.assertEqual(report.asset_count, 1)
            self.assertEqual(report.design_proposal_count, 0)
            self.assertEqual(assets[0]["route"], "character")
            self.assertEqual(assets[0]["designProposals"], [])
            self.assertIn("scriptFacts", assets[0])
            self.assertIn("baseDesignInput", assets[0])
            self.assertIn("formDesignInput", assets[0])
            store.close()

    def test_visible_group_instances_can_merge_to_one_extra_without_losing_membership_evidence(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            store = self._seed_entity_store(root / "store")
            connection = store.connection
            connection.execute(
                "INSERT INTO local_subjects VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [
                    "EP001-P001:lantern-system", "EP001-P001", 1, "EP001-S001", "actor",
                    "夜航局巡灯员体系", "夜航局巡灯员体系", ["夜航局巡灯员体系"], [], [],
                    ["EP001-S001-B0001"], "extra", "{}", 1,
                ],
            )
            connection.execute(
                "INSERT INTO appearances VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [
                    "EP001-P001:lantern-system-visible", "EP001-P001:lantern-system", 1,
                    "EP001-S001", 1, "direct", False, None, ["统一巡灯制服"],
                    ["EP001-S001-B0001"], 1,
                ],
            )
            connection.execute(
                "INSERT INTO relations VALUES (?, ?, ?, ?, ?, ?, ?)",
                [
                    "EP001-P001:member-of", "EP001-P001:shen", "member_of",
                    "EP001-P001:lantern-system", "巡灯员甲属于夜航局巡灯员体系。",
                    ["EP001-S001-B0001"], 1,
                ],
            )
            connection.execute(
                "INSERT INTO entities VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [
                    "entity-run", "ENT-GROUP", "actor", "夜航局巡灯员体系", ["巡灯员体系"],
                    1, 1, True, True, "cp-sat-v1",
                ],
            )
            connection.execute(
                "INSERT INTO entity_memberships VALUES (?, ?, ?, ?)",
                ["entity-run", "ENT-GROUP", "EP001-P001:lantern-system", "cp-sat-v1"],
            )
            connection.execute(
                "INSERT INTO forms VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [
                    "form-run", "ENT-GROUP", "FORM-GROUP", "巡灯员统一制服", "explicit", True,
                    json.dumps([{"statement": "统一巡灯制服"}]), ["EP001-S001-B0001"], "visual-v1",
                ],
            )
            batches, receipts = root / "batches", root / "receipts"
            batches.mkdir()
            receipts.mkdir()
            batch = {
                "schemaVersion": 1, "batchId": "PRODUCTION-001", "entities": [
                    {"entityId": "ENT-GROUP", "evidence": [{"evidenceIndex": 1, "blockId": "EP001-S001-B0001"}],
                     "forms": [{"formId": "FORM-GROUP", "formKind": "explicit"}]},
                    {"entityId": "ENT-1", "evidence": [{"evidenceIndex": 1, "blockId": "EP001-S001-B0001"}], "forms": []},
                ],
            }
            receipt = {
                "schemaVersion": 1, "batchId": "PRODUCTION-001", "decisions": [
                    {
                        "entityId": "ENT-GROUP", "include": True, "route": "extra",
                        "productionFormIds": ["FORM-GROUP"], "suppressIntoEntityId": None,
                        "suppressionMode": None, "reasonCode": "replaceable_extra_system",
                        "reason": "成员共用统一巡灯制服体系", "evidenceIndexes": [1],
                    },
                    {
                        "entityId": "ENT-1", "include": False, "route": None,
                        "productionFormIds": [], "suppressIntoEntityId": "ENT-GROUP",
                        "suppressionMode": "duplicate_observation", "reasonCode": "aggregate_only",
                        "reason": "作为体系中的可见实例，未出现独立制作差异", "evidenceIndexes": [1],
                    },
                ], "unresolved": [],
            }
            validate_production_receipt(receipt, batch)
            (batches / "PRODUCTION-001.json").write_text(json.dumps(batch), encoding="utf-8")
            (receipts / "PRODUCTION-001.json").write_text(json.dumps(receipt), encoding="utf-8")
            assets, report = materialize_production_assets(
                store, entity_run_id="entity-run", form_run_id="form-run",
                batches_directory=batches, receipts_directory=receipts, run_id="production-group-run",
            )
            self.assertEqual(report.asset_count, 1)
            self.assertEqual(assets[0]["canonicalEntityId"], "ENT-GROUP")
            self.assertEqual(assets[0]["route"], "extra")
            self.assertIn(
                "巡灯员甲属于夜航局巡灯员体系。",
                [fact["statement"] for fact in assets[0]["scriptFacts"]],
            )
            self.assertEqual(
                connection.execute("SELECT count(*) FROM relations WHERE predicate = 'member_of'").fetchone()[0],
                1,
            )
            store.close()

    def test_production_prompt_catalogues_shared_evidence_once(self) -> None:
        batch = {
            "schemaVersion": 1,
            "batchId": "PRODUCTION-001",
            "entities": [
                {
                    "entityId": "ENT-A",
                    "evidence": [{
                        "evidenceIndex": 1, "blockId": "EP001-S001-B0001",
                        "episode": 1, "sceneId": "EP001-S001", "ordinal": 1,
                        "blockType": "action", "speaker": None, "rawText": "甲递出钥匙。",
                    }],
                },
                {
                    "entityId": "ENT-B",
                    "evidence": [{
                        "evidenceIndex": 1, "blockId": "EP001-S001-B0001",
                        "episode": 1, "sceneId": "EP001-S001", "ordinal": 1,
                        "blockType": "action", "speaker": None, "rawText": "甲递出钥匙。",
                    }],
                },
            ],
        }
        prompt = build_production_prompt(batch)
        payload = json.loads(prompt.split("输入批次：\n", 1)[1])
        self.assertEqual(payload["entities"][0]["evidenceIndexes"], [1])
        self.assertEqual(payload["entities"][1]["evidenceIndexes"], [1])
        self.assertEqual(len(payload["evidenceCatalog"]), 1)
        self.assertNotIn("blockId", payload["evidenceCatalog"][0])
        # The immutable business payload remains suitable for later semantic
        # validation and index-to-block rehydration.
        self.assertEqual(batch["entities"][0]["evidence"][0]["blockId"], "EP001-S001-B0001")


if __name__ == "__main__":
    unittest.main()
