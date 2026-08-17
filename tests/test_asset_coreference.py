import copy
import json
import sys
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
LIB = ROOT / "engine" / "scripts" / "lib"
if str(LIB) not in sys.path:
    sys.path.insert(0, str(LIB))

from asset_coreference import (  # noqa: E402
    AssetCoreferenceError,
    build_formal_assets,
    build_semantic_bridge_packages,
    load_coreference_rules,
    pending_records,
    prepare_coreference_artifacts,
    resolved_groups,
    semantic_alias_claims,
    semantic_bridge_edges,
    validate_candidate_analysis,
    validate_semantic_bridge_decision,
)
from asset_alias_ledger import build_initial_alias_ledger  # noqa: E402


RULES_PATH = ROOT / "engine" / "assets" / "剧本分析" / "候选召回规则.json"
CATEGORIES = ("characters", "creatures", "extras", "scenes", "props")
UNSPECIFIED_VISUAL_SETTING = "原文未提供当前候选可用于区分视觉形态的具体外观信息。"


def raw(episode, *texts):
    return {
        "source": "长剧.txt", "episode": episode, "title": f"第{episode}集",
        "effectiveParagraphs": len(texts), "paragraphs": list(texts),
        "blocks": [
            {"blockId": f"EP{episode:04d}-B{index:05d}", "paragraphIndex": index, "text": text}
            for index, text in enumerate(texts, start=1)
        ],
    }


def candidate(
    name, episode, *, category="characters", aliases=(), setting=None,
    order=1, visual_mode="explicit",
):
    block_id = f"EP{episode:04d}-B00001"
    if setting is None:
        setting = UNSPECIFIED_VISUAL_SETTING if visual_mode == "unspecified" \
            else f"第{episode}集出现{name}。"
    value = {
        "nameClaims": [
            {"text": name, "role": "primary", "evidenceBlockIds": [block_id]},
            *(
                {"text": alias, "role": "alias", "evidenceBlockIds": [block_id]}
                for alias in aliases
            ),
        ],
        "visualEvidenceMode": visual_mode,
        "scriptSetting": setting,
        "evidenceBlockIds": [block_id],
        "firstRequiredOrder": order,
    }
    if category in {"characters", "creatures", "extras"}:
        value["faction"] = "未明确｜未明确"
    return value


def envelope(episode, raw_value, records):
    groups = {category: [] for category in CATEGORIES}
    for category, record in records:
        groups[category].append(record)
    return {
        "source": raw_value["source"], "episode": episode,
        "scriptAnalysis": [], "candidates": groups, "exclusions": [],
    }


def normalize_all(inputs, rules, raw_values):
    return [validate_candidate_analysis(value, raw_values[episode], episode, rules)
            for episode, value in inputs]


def decision_for(case, entities=None, uncertain=()):
    by_id = {item["candidateId"]: item for item in case["candidates"]}

    def evidence(ids):
        return [next(
            item["blockId"]
            for candidate_id in ids
            for item in by_id[candidate_id]["evidence"]
        )]

    uncertain_ids = set(uncertain)
    specs = entities if entities is not None else [
        {"ids": [candidate_id]}
        for candidate_id in by_id if candidate_id not in uncertain_ids
    ]
    normalized_entities = []
    for spec in specs:
        ids = list(spec["ids"])
        canonical_id = spec.get("canonical", ids[0])
        form_specs = spec.get("forms", [ids])
        normalized_entities.append({
            "candidateIds": ids,
            "canonicalCandidateId": canonical_id,
            "supportingEvidenceIds": evidence(ids),
            "visualForms": [{
                "candidateIds": list(form_ids),
                "canonicalCandidateId": list(form_ids)[0],
                "supportingEvidenceIds": evidence(list(form_ids)),
            } for form_ids in form_specs],
        })
    return {
        "caseId": case["caseId"],
        "entities": normalized_entities,
        "uncertainIdentityCandidates": [{
            "candidateId": candidate_id,
            "supportingEvidenceIds": evidence([candidate_id]),
        } for candidate_id in uncertain],
    }


class AssetCoreferenceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.rules = load_coreference_rules(RULES_PATH)

    def test_long_distance_chain_recall_merge_and_character_statistics(self):
        raws = {
            1: raw(1, "一个右脸有刀疤的旅人走进客栈并开口问路。"),
            18: raw(18, "疤脸男人右面颊的伤痕在火光下清晰可见。"),
            19: raw(19, "众人喊出韩烈的名字：原来疤脸男人就是韩烈。"),
        }
        supplied = [
            (1, envelope(1, raws[1], [("extras", candidate(
                "旅人", 1, category="extras",
            ))])),
            (18, envelope(18, raws[18], [("characters", candidate(
                "疤脸男人", 18,
            ))])),
            (19, envelope(19, raws[19], [("characters", candidate(
                "韩烈", 19, aliases=("疤脸男人", "旅人"),
            ))])),
        ]
        analyses = normalize_all(supplied, self.rules, raws)
        artifacts = prepare_coreference_artifacts(analyses, raws, self.rules)
        self.assertEqual(1, len(artifacts.cases))
        case = artifacts.cases[0]
        ids = [item["candidateId"] for item in case["candidates"]]
        self.assertEqual([1, 18, 19], [item["episode"] for item in case["candidates"]])
        decision = decision_for(case, [{
            "ids": ids, "canonical": ids[-1], "name": "韩烈", "forms": [ids],
        }])
        groups, forms, uncertain, decisions = resolved_groups(
            artifacts.candidates, artifacts.cases, [decision],
        )
        self.assertFalse(uncertain)
        formal, mapping, entity_mapping = build_formal_assets(
            artifacts.candidates, groups, forms, decisions,
        )
        self.assertEqual([], formal["extras"])
        self.assertEqual(1, len(formal["characters"]))
        asset = formal["characters"][0]
        self.assertEqual("ENTITY-000001", asset["entityId"])
        self.assertEqual("CHAR-001-EP1", asset["assetId"])
        self.assertEqual("韩烈", asset["assetName"])
        self.assertEqual({"旅人", "疤脸男人"}, set(asset["aliases"]))
    def test_world_fact_analysis_trace_is_rejected_before_checkpoint_commit(self):
        raw_value = raw(1, "渡魂契约必须由双方自愿签订。")
        supplied = envelope(1, raw_value, [])
        supplied["scriptAnalysis"] = [{
            "item": "渡魂契约｜生效条件",
            "content": "本剧中，渡魂契约必须由双方自愿签订。",
        }]

        with self.assertRaisesRegex(AssetCoreferenceError, "scriptAnalysis.*本集/本剧"):
            validate_candidate_analysis(supplied, raw_value, 1, self.rules)

        supplied["scriptAnalysis"][0]["content"] = "渡魂契约必须由双方自愿签订。"
        normalized = validate_candidate_analysis(supplied, raw_value, 1, self.rules)
        self.assertEqual(supplied["scriptAnalysis"], normalized["scriptAnalysis"])

    def test_name_claim_evidence_drives_retrieval_and_survives_into_the_case(self):
        raws = {
            1: raw(1, "沈砚穿灰色雨斗篷出现。", "众人称沈砚为砚台。"),
            2: raw(2, "砚台穿深蓝工装出现。"),
        }
        first = candidate("沈砚", 1, aliases=("砚台",), setting="穿灰色雨斗篷。")
        first["nameClaims"][1]["evidenceBlockIds"] = ["EP0001-B00002"]
        supplied = [
            (1, envelope(1, raws[1], [("characters", first)])),
            (2, envelope(2, raws[2], [("characters", candidate(
                "砚台", 2, setting="穿深蓝工装。",
            ))])),
        ]

        analyses = normalize_all(supplied, self.rules, raws)
        normalized = analyses[0]["candidates"]["characters"][0]
        self.assertEqual("沈砚", normalized["proposedName"])
        self.assertEqual(["砚台"], normalized["aliases"])
        self.assertEqual("EP0001-B00002", normalized["nameClaims"][1]["evidenceBlockIds"][0])

        artifacts = prepare_coreference_artifacts(analyses, raws, self.rules)
        self.assertEqual(1, len(artifacts.cases))
        first_case_candidate = next(
            item for item in artifacts.cases[0]["candidates"] if item["episode"] == 1
        )
        self.assertIn("砚台", [claim["text"] for claim in first_case_candidate["nameClaims"]])
        self.assertIn(
            "EP0001-B00002",
            {item["blockId"] for item in first_case_candidate["evidence"]},
        )

    def test_pending_identity_record_keeps_peer_comparison_and_evidence(self):
        raws = {
            1: raw(1, "旅人的右脸有一道旧疤。"),
            50: raw(50, "疤脸男人右面颊的伤痕十分醒目。"),
        }
        supplied = [
            (1, envelope(1, raws[1], [("characters", candidate(
                "旅人", 1,
            ))])),
            (50, envelope(50, raws[50], [("characters", candidate(
                "疤脸男人", 50, aliases=("旅人",),
            ))])),
        ]
        analyses = normalize_all(supplied, self.rules, raws)
        artifacts = prepare_coreference_artifacts(analyses, raws, self.rules)
        case = artifacts.cases[0]
        first_id, uncertain_id = [item["candidateId"] for item in case["candidates"]]
        decision = decision_for(case, uncertain=[uncertain_id])
        groups, forms, uncertain, decisions = resolved_groups(
            artifacts.candidates, artifacts.cases, [decision],
        )
        _formal, mapping, _ = build_formal_assets(
            artifacts.candidates, groups, forms, decisions,
        )

        pending = pending_records(
            artifacts.candidates, artifacts.cases, uncertain, mapping,
        )

        self.assertEqual(1, len(pending))
        comparison = pending[0]["comparisons"][0]
        self.assertEqual(first_id, comparison["candidateId"])
        self.assertEqual(mapping[first_id], comparison["assetId"])
        self.assertEqual("旅人", comparison["draftAsset"]["assetName"])
        self.assertEqual("EP0050-B00001", comparison["currentEvidence"][0]["blockId"])
        self.assertEqual("EP0001-B00001", comparison["peerEvidence"][0]["blockId"])
        self.assertTrue(comparison["retrievalChannels"])
        self.assertEqual(mapping[first_id], pending[0]["conflicts"][0]["assetId"])

    def test_all_uncertain_neighbors_remain_pending_without_a_formal_anchor(self):
        raws = {
            1: raw(1, "蒙面人从北门进入。"),
            20: raw(20, "蒙面人从北门离开。"),
        }
        supplied = [
            (episode, envelope(episode, raws[episode], [("characters", candidate(
                "蒙面人", episode,
            ))]))
            for episode in (1, 20)
        ]
        analyses = normalize_all(supplied, self.rules, raws)
        artifacts = prepare_coreference_artifacts(analyses, raws, self.rules)
        case = artifacts.cases[0]
        ids = [item["candidateId"] for item in case["candidates"]]
        groups, forms, uncertain, decisions = resolved_groups(
            artifacts.candidates,
            artifacts.cases,
            [decision_for(case, uncertain=ids)],
        )
        formal, mapping, _ = build_formal_assets(
            artifacts.candidates, groups, forms, decisions,
        )
        pending = pending_records(
            artifacts.candidates, artifacts.cases, uncertain, mapping,
        )

        self.assertEqual(2, len(uncertain))
        self.assertEqual(0, sum(len(records) for records in formal.values()))
        self.assertEqual(2, len(pending))
        self.assertTrue(all(
            item["comparisons"][0]["assetId"] is None for item in pending
        ))

    def test_unrelated_generic_descriptions_do_not_create_broad_case(self):
        raws = {1: raw(1, "成年男人甲。"), 1000: raw(1000, "成年男人乙。")}
        supplied = [
            (episode, envelope(episode, raws[episode], [("characters", candidate(
                name, episode,
            ))]))
            for episode, name in ((1, "路人甲"), (1000, "路人乙"))
        ]
        artifacts = prepare_coreference_artifacts(normalize_all(supplied, self.rules, raws), raws, self.rules)
        self.assertEqual((), artifacts.retrieval_edges)
        self.assertEqual((), artifacts.cases)

        groups, forms, uncertain, decisions = resolved_groups(
            artifacts.candidates, artifacts.cases, [],
        )
        formal, mapping, entity_mapping = build_formal_assets(
            artifacts.candidates, groups, forms, decisions,
        )
        self.assertFalse(uncertain)
        self.assertEqual(2, sum(len(records) for records in formal.values()))
        self.assertEqual(2, len(set(mapping.values())))
        self.assertEqual(2, len(set(entity_mapping.values())))

    def test_unstructured_visual_similarity_does_not_trigger_identity_recall(self):
        raws = {
            1: raw(1, "旅人的右脸有一道旧疤。"),
            900: raw(900, "韩烈右面颊的伤痕十分醒目。"),
        }
        supplied = [
            (1, envelope(1, raws[1], [("characters", candidate(
                "旅人", 1, setting="旅人的右脸有一道旧疤。",
            ))])),
            (900, envelope(900, raws[900], [("characters", candidate(
                "韩烈", 900, setting="韩烈右面颊的伤痕十分醒目。",
            ))])),
        ]

        artifacts = prepare_coreference_artifacts(
            normalize_all(supplied, self.rules, raws), raws, self.rules,
        )

        self.assertEqual((), artifacts.retrieval_edges)
        self.assertEqual((), artifacts.cases)
        self.assertTrue(all(
            "identityAnchors" not in item and "_regexMatches" not in item
            for item in artifacts.candidates
        ))

    def test_exact_name_is_scored_once_without_a_parallel_anchor_channel(self):
        raws = {
            6: raw(6, "陆沉脱掉厚重外套，只穿一件卫衣。"),
            7: raw(7, "陆沉站在女仆咖啡厅的壁炉旁。"),
        }
        supplied = [
            (episode, envelope(episode, raws[episode], [("characters", candidate(
                "陆沉", episode, setting=raws[episode]["paragraphs"][0],
            ))]))
            for episode in (6, 7)
        ]

        artifacts = prepare_coreference_artifacts(
            normalize_all(supplied, self.rules, raws), raws, self.rules,
        )

        self.assertEqual(1, len(artifacts.retrieval_edges))
        edge = artifacts.retrieval_edges[0]
        self.assertEqual(100, edge["score"])
        self.assertEqual(["name_alias"], [
            channel["channel"] for channel in edge["channels"]
        ])

    def test_exact_alias_posting_cap_suppresses_a_generic_high_fanout_label(self):
        count = self.rules["retrieval"]["maxPostingSize"] + 1
        raws = {
            episode: raw(episode, f"路人{episode}右脸有疤。")
            for episode in range(1, count + 1)
        }
        supplied = [
            (episode, envelope(episode, raws[episode], [("characters", candidate(
                f"路人{episode}", episode, aliases=("路人",), setting=f"路人{episode}右脸有疤。",
            ))]))
            for episode in range(1, count + 1)
        ]

        artifacts = prepare_coreference_artifacts(
            normalize_all(supplied, self.rules, raws), raws, self.rules,
        )

        self.assertEqual((), artifacts.retrieval_edges)
        self.assertEqual((), artifacts.cases)

    def test_oversized_component_is_partitioned_without_losing_bridge_edges(self):
        count = self.rules["retrieval"]["maxCaseCandidates"] + 25
        raws = {
            episode: raw(episode, f"链式身份候选{episode}出现。")
            for episode in range(1, count + 1)
        }
        supplied = []
        for episode in range(1, count + 1):
            aliases = []
            if episode > 1:
                aliases.append(f"连接{episode - 1}")
            if episode < count:
                aliases.append(f"连接{episode}")
            supplied.append((episode, envelope(episode, raws[episode], [(
                "characters",
                candidate(f"候选{episode}", episode, aliases=aliases),
            )])))

        artifacts = prepare_coreference_artifacts(
            normalize_all(supplied, self.rules, raws), raws, self.rules,
        )

        maximum = self.rules["retrieval"]["maxCaseCandidates"]
        self.assertGreater(len(artifacts.cases), 1)
        self.assertTrue(all(2 <= len(case["candidates"]) <= maximum for case in artifacts.cases))
        source_edges = {
            (edge["leftCandidateId"], edge["rightCandidateId"])
            for edge in artifacts.retrieval_edges
        }
        packaged_edges = [
            (edge["leftCandidateId"], edge["rightCandidateId"])
            for case in artifacts.cases for edge in case["retrievalEdges"]
        ]
        self.assertEqual(source_edges, set(packaged_edges))
        self.assertEqual(len(source_edges), len(packaged_edges))
        appearances = {}
        for case in artifacts.cases:
            for item in case["candidates"]:
                appearances[item["candidateId"]] = appearances.get(item["candidateId"], 0) + 1
        self.assertTrue(any(value > 1 for value in appearances.values()))

        decisions = []
        for case in artifacts.cases:
            ids = [item["candidateId"] for item in case["candidates"]]
            decisions.append(decision_for(case, [{
                "ids": ids,
                "canonical": ids[-1],
                "name": case["candidates"][-1]["proposedName"],
                "forms": [ids],
            }]))
        groups, forms, uncertain, _ = resolved_groups(
            artifacts.candidates, artifacts.cases, decisions,
        )
        self.assertFalse(uncertain)
        self.assertEqual(1, len(groups))
        self.assertEqual(1, len(forms))
        self.assertEqual(count, len(groups[0]))

    def test_cross_case_same_different_conflict_fails_safe_to_uncertain(self):
        candidate_ids = ["one", "two", "three"]
        candidates = [{
            "candidateId": candidate_id, "visualEvidenceMode": "explicit",
        } for candidate_id in candidate_ids]

        def case(case_id, ids):
            return {
                "caseId": case_id,
                "candidates": [{
                    "candidateId": candidate_id,
                    "category": "characters",
                    "proposedName": candidate_id,
                    "aliases": [],
                    "visualEvidenceMode": "explicit",
                    "evidenceBlockIds": [f"block-{candidate_id}"],
                    "evidence": [{"blockId": f"block-{candidate_id}"}],
                } for candidate_id in ids],
                "retrievalEdges": [{
                    "leftCandidateId": ids[0], "rightCandidateId": ids[1],
                    "score": 100, "channels": [],
                }],
            }

        cases = [case("same-one-two", ["one", "two"]),
                 case("same-two-three", ["two", "three"]),
                 case("different-one-three", ["one", "three"])]
        decisions = [
            decision_for(cases[0], [{"ids": ["one", "two"], "forms": [["one", "two"]]}]),
            decision_for(cases[1], [{"ids": ["two", "three"], "forms": [["two", "three"]]}]),
            decision_for(cases[2]),
        ]

        groups, _forms, uncertain, _ = resolved_groups(candidates, cases, decisions)

        self.assertEqual(3, len(uncertain))
        self.assertEqual(0, len(groups))

    def test_exact_alias_posting_uses_a_linear_chain_without_pairwise_clique(self):
        episodes = (1, 2, 3, 4)
        raws = {episode: raw(episode, f"第{episode}位同名阿明出现。") for episode in episodes}
        supplied = [
            (episode, envelope(episode, raws[episode], [(
                "characters", candidate("阿明", episode),
            )])) for episode in episodes
        ]
        artifacts = prepare_coreference_artifacts(
            normalize_all(supplied, self.rules, raws), raws, self.rules,
        )
        self.assertEqual(1, len(artifacts.cases))
        self.assertEqual(len(episodes) - 1, len(artifacts.retrieval_edges))
        self.assertTrue(all(edge["score"] == 100 for edge in artifacts.retrieval_edges))
        self.assertTrue(all(
            [channel["channel"] for channel in edge["channels"]] == ["name_alias"]
            for edge in artifacts.retrieval_edges
        ))

    def test_uncertain_candidate_is_not_assigned_a_formal_id(self):
        raws = {1: raw(1, "蒙面人走来。"), 50: raw(50, "蒙面人再次出现。")}
        supplied = [
            (episode, envelope(episode, raws[episode], [("characters", candidate(name, episode))]))
            for episode, name in ((1, "蒙面人"), (50, "蒙面人"))
        ]
        artifacts = prepare_coreference_artifacts(normalize_all(supplied, self.rules, raws), raws, self.rules)
        case = artifacts.cases[0]
        uncertain_id = case["candidates"][1]["candidateId"]
        decision = decision_for(case, uncertain=[uncertain_id])
        groups, forms, uncertain, decisions = resolved_groups(
            artifacts.candidates, artifacts.cases, [decision],
        )
        _, mapping, _ = build_formal_assets(
            artifacts.candidates, groups, forms, decisions,
        )
        self.assertEqual({uncertain_id}, uncertain)
        self.assertNotIn(uncertain_id, mapping)

    def test_agent_cannot_supply_ids_or_removed_candidate_fields(self):
        raws = {1: raw(1, "旅人出现。")}
        value = envelope(1, raws[1], [("characters", candidate("旅人", 1))])
        value["candidates"]["characters"][0]["candidateId"] = "AGENT-ID"
        with self.assertRaises(AssetCoreferenceError):
            validate_candidate_analysis(value, raws[1], 1, self.rules)
        value = envelope(1, raws[1], [("characters", candidate("旅人", 1))])
        value["candidates"]["characters"][0]["identityAnchors"] = []
        with self.assertRaises(AssetCoreferenceError):
            validate_candidate_analysis(value, raws[1], 1, self.rules)
        value = envelope(1, raws[1], [("characters", candidate("旅人", 1))])
        value["candidates"]["characters"][0]["explicitIdentityLinks"] = []
        with self.assertRaises(AssetCoreferenceError):
            validate_candidate_analysis(value, raws[1], 1, self.rules)
        value = envelope(1, raws[1], [("characters", candidate("旅人", 1))])
        value["candidates"]["characters"][0]["proposedName"] = "Agent 编名"
        with self.assertRaises(AssetCoreferenceError):
            validate_candidate_analysis(value, raws[1], 1, self.rules)
        value = envelope(1, raws[1], [("characters", candidate("旅人", 1))])
        value["candidates"]["characters"][0]["aliases"] = []
        with self.assertRaises(AssetCoreferenceError):
            validate_candidate_analysis(value, raws[1], 1, self.rules)
        value = envelope(1, raws[1], [("characters", candidate("旅人", 1))])
        value["candidates"]["characters"][0]["productionNotes"] = None
        with self.assertRaises(AssetCoreferenceError):
            validate_candidate_analysis(value, raws[1], 1, self.rules)

    def test_name_claims_require_one_primary_then_unique_evidenced_aliases(self):
        raws = {1: raw(1, "沈砚又被称作砚台。")}
        value = envelope(1, raws[1], [("characters", candidate(
            "沈砚", 1, aliases=("砚台",),
        ))])
        value["candidates"]["characters"][0]["nameClaims"][0]["role"] = "alias"
        with self.assertRaisesRegex(AssetCoreferenceError, "第一项必须是 primary"):
            validate_candidate_analysis(value, raws[1], 1, self.rules)

        value = envelope(1, raws[1], [("characters", candidate(
            "沈砚", 1, aliases=("砚台",),
        ))])
        value["candidates"]["characters"][0]["nameClaims"].append({
            "text": "沈 砚", "role": "alias", "evidenceBlockIds": ["EP0001-B00001"],
        })
        with self.assertRaisesRegex(AssetCoreferenceError, "标准化后重复"):
            validate_candidate_analysis(value, raws[1], 1, self.rules)

        value = envelope(1, raws[1], [("characters", candidate(
            "沈砚", 1, aliases=("砚台",),
        ))])
        value["candidates"]["characters"][0]["nameClaims"][1]["evidenceBlockIds"] = [
            "EP0001-B99999",
        ]
        with self.assertRaisesRegex(AssetCoreferenceError, "必须引用本集原文"):
            validate_candidate_analysis(value, raws[1], 1, self.rules)

    def test_confirmed_same_name_people_keep_shared_alias_after_entity_split(self):
        raws = {1: raw(1, "阿明甲出现。"), 20: raw(20, "另一个阿明出现。")}
        supplied = [
            (episode, envelope(episode, raws[episode], [
                ("characters", candidate("阿明", episode)),
            ]))
            for episode in (1, 20)
        ]
        artifacts = prepare_coreference_artifacts(
            normalize_all(supplied, self.rules, raws), raws, self.rules,
        )
        case = artifacts.cases[0]
        ids = [item["candidateId"] for item in case["candidates"]]
        decision = decision_for(case)
        groups, forms, _, decisions = resolved_groups(
            artifacts.candidates, artifacts.cases, [decision],
        )
        formal, _, _ = build_formal_assets(
            artifacts.candidates, groups, forms, decisions,
        )
        names = [item["assetName"] for item in formal["characters"]]
        self.assertEqual(2, len(set(names)))
        self.assertTrue(all(name.startswith("阿明（第") for name in names))
        self.assertTrue(all("阿明" in item["aliases"] for item in formal["characters"]))

    def test_cross_category_upgrade_recompacts_formal_orders(self):
        raws = {1: raw(1, "旅人与韩烈同时出现。", "另一角色出现。")}
        supplied = [(1, envelope(1, raws[1], [
            ("extras", candidate("旅人", 1, category="extras", aliases=("韩烈",), order=1)),
            ("characters", candidate("韩烈", 1, order=1)),
            ("characters", candidate("林真", 1, order=2)),
        ]))]
        analyses = normalize_all(supplied, self.rules, raws)
        artifacts = prepare_coreference_artifacts(analyses, raws, self.rules)
        case = artifacts.cases[0]
        merge_ids = [
            item["candidateId"] for item in case["candidates"]
            if item["proposedName"] in {"旅人", "韩烈"}
        ]
        decision = decision_for(case, [{
            "ids": merge_ids, "canonical": merge_ids[-1], "name": "韩烈",
            "forms": [merge_ids],
        }])
        groups, forms, _, decisions = resolved_groups(
            artifacts.candidates, artifacts.cases, [decision],
        )
        formal, _, _ = build_formal_assets(
            artifacts.candidates, groups, forms, decisions,
        )
        self.assertEqual([1, 2], [item["firstRequiredOrder"] for item in formal["characters"]])

    def test_decision_cannot_assign_one_candidate_and_mark_it_uncertain(self):
        raws = {1: raw(1, "蒙面人出现。"), 2: raw(2, "蒙面人再次出现。")}
        supplied = [
            (episode, envelope(episode, raws[episode], [
                ("characters", candidate("蒙面人", episode)),
            ])) for episode in (1, 2)
        ]
        artifacts = prepare_coreference_artifacts(
            normalize_all(supplied, self.rules, raws), raws, self.rules,
        )
        case = artifacts.cases[0]
        ids = [item["candidateId"] for item in case["candidates"]]
        decision = decision_for(case, [{"ids": ids, "forms": [ids]}])
        decision["uncertainIdentityCandidates"] = [{
            "candidateId": ids[0],
            "supportingEvidenceIds": [case["candidates"][0]["evidence"][0]["blockId"]],
        }]
        with self.assertRaises(AssetCoreferenceError):
            resolved_groups(artifacts.candidates, artifacts.cases, [decision])

    def test_resolver_rejects_the_removed_canonical_name_field(self):
        raws = {
            1: raw(1, "旅人右脸有一道刀疤。"),
            2: raw(2, "疤脸男人右面颊伤痕清晰可见。"),
        }
        supplied = [
            (episode, envelope(episode, raws[episode], [("characters", candidate(
                name, episode, aliases=("旅人",) if episode == 2 else (),
            ))])) for episode, name in ((1, "旅人"), (2, "疤脸男人"))
        ]
        artifacts = prepare_coreference_artifacts(
            normalize_all(supplied, self.rules, raws), raws, self.rules,
        )
        case = artifacts.cases[0]
        ids = [item["candidateId"] for item in case["candidates"]]
        decision = decision_for(case, [{"ids": ids, "forms": [ids]}])
        decision["entities"][0]["canonicalName"] = "韩烈"
        with self.assertRaises(AssetCoreferenceError):
            resolved_groups(artifacts.candidates, artifacts.cases, [decision])

    def test_same_entity_new_visual_form_gets_two_assets_without_setting_leakage(self):
        raws = {
            1: raw(1, "韩烈穿常服进入客栈。"),
            18: raw(18, "韩烈在爆炸后换上烧损战斗服。"),
        }
        supplied = [
            (1, envelope(1, raws[1], [("characters", candidate(
                "韩烈", 1, setting="韩烈穿常服。",
            ))])),
            (18, envelope(18, raws[18], [("characters", candidate(
                "韩烈（烧损战斗服）", 18, aliases=("韩烈",),
                setting="韩烈穿烧损战斗服。",
            ))])),
        ]
        analyses = normalize_all(supplied, self.rules, raws)
        artifacts = prepare_coreference_artifacts(analyses, raws, self.rules)
        case = artifacts.cases[0]
        ids = [item["candidateId"] for item in case["candidates"]]
        decision = decision_for(case, [{
            "ids": ids, "canonical": ids[0], "name": "韩烈",
            "forms": [[ids[0]], [ids[1]]],
        }])
        groups, forms, uncertain, decisions = resolved_groups(
            artifacts.candidates, artifacts.cases, [decision],
        )
        formal, mapping, entity_mapping = build_formal_assets(
            artifacts.candidates, groups, forms, decisions,
        )
        self.assertFalse(uncertain)
        self.assertEqual(1, len(groups))
        self.assertEqual(2, len(forms))
        self.assertEqual(2, len(formal["characters"]))
        self.assertEqual(1, len({item["entityId"] for item in formal["characters"]}))
        self.assertEqual(2, len({item["assetId"] for item in formal["characters"]}))
        settings = {item["scriptSetting"] for item in formal["characters"]}
        self.assertEqual({"韩烈穿常服。", "韩烈穿烧损战斗服。"}, settings)
        self.assertNotEqual(mapping[ids[0]], mapping[ids[1]])
        self.assertEqual(entity_mapping[ids[0]], entity_mapping[ids[1]])

    def test_unspecified_candidate_reuses_explicit_form_and_placeholder_is_ignored(self):
        raws = {
            1: raw(1, "苏绮穿象牙白长裙出现。"),
            2: raw(2, "苏绮走进档案室。"),
        }
        supplied = [
            (1, envelope(1, raws[1], [("characters", candidate(
                "苏绮", 1, setting="苏绮穿象牙白长裙。",
            ))])),
            (2, envelope(2, raws[2], [("characters", candidate(
                "苏绮", 2, visual_mode="unspecified",
            ))])),
        ]
        analyses = normalize_all(supplied, self.rules, raws)
        artifacts = prepare_coreference_artifacts(analyses, raws, self.rules)
        case = artifacts.cases[0]
        ids = [item["candidateId"] for item in case["candidates"]]

        split = decision_for(case, [{"ids": ids, "forms": [[ids[0]], [ids[1]]]}])
        with self.assertRaisesRegex(AssetCoreferenceError, "unspecified"):
            resolved_groups(artifacts.candidates, artifacts.cases, [split])

        reuse = decision_for(case, [{"ids": ids, "forms": [ids]}])
        groups, forms, uncertain, decisions = resolved_groups(
            artifacts.candidates, artifacts.cases, [reuse],
        )
        formal, mapping, _ = build_formal_assets(
            artifacts.candidates, groups, forms, decisions,
        )
        self.assertFalse(uncertain)
        self.assertEqual(mapping[ids[0]], mapping[ids[1]])
        self.assertEqual(1, len(formal["characters"]))
        self.assertEqual("苏绮穿象牙白长裙。", formal["characters"][0]["scriptSetting"])

    def test_all_unspecified_candidates_can_only_keep_one_baseline_form(self):
        raws = {
            1: raw(1, "苏绮走进大厅。"),
            2: raw(2, "苏绮再次出现。"),
        }
        supplied = [
            (episode, envelope(episode, raws[episode], [("characters", candidate(
                "苏绮", episode, visual_mode="unspecified",
            ))])) for episode in (1, 2)
        ]
        analyses = normalize_all(supplied, self.rules, raws)
        artifacts = prepare_coreference_artifacts(analyses, raws, self.rules)
        case = artifacts.cases[0]
        ids = [item["candidateId"] for item in case["candidates"]]
        split = decision_for(case, [{"ids": ids, "forms": [[ids[0]], [ids[1]]]}])
        with self.assertRaisesRegex(AssetCoreferenceError, "基准"):
            resolved_groups(artifacts.candidates, artifacts.cases, [split])

        reuse = decision_for(case, [{"ids": ids, "forms": [ids]}])
        groups, forms, uncertain, decisions = resolved_groups(
            artifacts.candidates, artifacts.cases, [reuse],
        )
        formal, _, _ = build_formal_assets(
            artifacts.candidates, groups, forms, decisions,
        )
        self.assertFalse(uncertain)
        self.assertEqual(1, len(formal["characters"]))
        self.assertEqual(
            UNSPECIFIED_VISUAL_SETTING, formal["characters"][0]["scriptSetting"],
        )

    def test_visual_partition_must_exactly_cover_entity(self):
        raws = {1: raw(1, "韩烈出现。"), 2: raw(2, "韩烈再次出现。")}
        supplied = [
            (episode, envelope(episode, raws[episode], [
                ("characters", candidate("韩烈", episode)),
            ])) for episode in (1, 2)
        ]
        artifacts = prepare_coreference_artifacts(
            normalize_all(supplied, self.rules, raws), raws, self.rules,
        )
        case = artifacts.cases[0]
        ids = [item["candidateId"] for item in case["candidates"]]
        decision = decision_for(case, [{"ids": ids, "forms": [[ids[0]]]}])
        with self.assertRaisesRegex(AssetCoreferenceError, "精确覆盖"):
            resolved_groups(artifacts.candidates, artifacts.cases, [decision])

    def test_cross_case_visual_conflict_keeps_identity_and_splits_forms(self):
        candidates = [
            {"candidateId": "one", "visualEvidenceMode": "explicit"},
            {"candidateId": "two", "visualEvidenceMode": "explicit"},
        ]

        def make_case(case_id):
            return {
                "caseId": case_id,
                "candidates": [{
                    "candidateId": candidate_id,
                    "category": "characters",
                    "proposedName": "韩烈",
                    "aliases": [],
                    "visualEvidenceMode": "explicit",
                    "evidenceBlockIds": [f"block-{candidate_id}"],
                    "evidence": [{"blockId": f"block-{candidate_id}"}],
                } for candidate_id in ("one", "two")],
                "retrievalEdges": [{
                    "leftCandidateId": "one", "rightCandidateId": "two",
                    "score": 100, "channels": [],
                }],
            }

        reuse_case = make_case("reuse")
        split_case = make_case("split")
        reuse = decision_for(reuse_case, [{
            "ids": ["one", "two"], "forms": [["one", "two"]],
        }])
        split = decision_for(split_case, [{
            "ids": ["one", "two"], "forms": [["one"], ["two"]],
        }])

        groups, forms, uncertain, _ = resolved_groups(
            candidates, [reuse_case, split_case], [reuse, split],
        )

        self.assertFalse(uncertain)
        self.assertEqual(1, len(groups))
        self.assertEqual({"one", "two"}, set(groups[0]))
        self.assertEqual({("one",), ("two",)}, {tuple(group) for group in forms})

    def test_semantic_bridge_only_adds_a_resolver_case_without_merging(self):
        raws = {
            1: raw(1, "黄铜钥匙被收进左靴。"),
            2: raw(2, "十三号钥匙从左靴边露出。"),
            3: raw(3, "仓库管理员拿着备用钥匙。"),
        }
        supplied = [
            (1, envelope(1, raws[1], [("props", candidate(
                "黄铜钥匙", 1, category="props", setting="刻有十三，收进左靴。",
            ))])),
            (2, envelope(2, raws[2], [("props", candidate(
                "十三号钥匙", 2, category="props", setting="黄铜钥匙，从左靴边露出。",
            ))])),
            (3, envelope(3, raws[3], [("props", candidate(
                "备用钥匙", 3, category="props", setting="仓库管理员持有的另一把钥匙。",
            ))])),
        ]
        analyses = normalize_all(supplied, self.rules, raws)
        exact = prepare_coreference_artifacts(analyses, raws, self.rules)
        self.assertEqual(0, len(exact.retrieval_edges))
        self.assertEqual(0, len(exact.cases))
        packages = build_semantic_bridge_packages(
            exact.candidates, exact.retrieval_edges, self.rules,
        )
        self.assertEqual(1, len(packages))
        package = packages[0]
        component_by_name = {
            component["candidates"][0]["proposedName"]: component["componentId"]
            for component in package["components"]
        }
        decision = {
            "bridgeId": package["bridgeId"],
            "bridgeGroups": [{"componentIds": [
                component_by_name["黄铜钥匙"], component_by_name["十三号钥匙"],
            ]}],
            "aliasClaims": [],
        }

        bridged = prepare_coreference_artifacts(
            analyses, raws, self.rules, [decision],
        )

        self.assertEqual(1, len(bridged.retrieval_edges))
        self.assertEqual("semantic_bridge", bridged.retrieval_edges[0]["channels"][0]["channel"])
        self.assertEqual(1, len(bridged.cases))
        self.assertEqual(
            {"黄铜钥匙", "十三号钥匙"},
            {item["proposedName"] for item in bridged.cases[0]["candidates"]},
        )
        self.assertNotIn(
            "备用钥匙",
            {item["proposedName"] for item in bridged.cases[0]["candidates"]},
        )

    def test_semantic_alias_is_mapped_after_resolver_split_and_may_have_two_owners(self):
        raws = {
            1: raw(1, "沈砚在码头被人称作鸦先生。"),
            2: raw(2, "顾长川在地下交易时也使用密名鸦先生。"),
        }
        supplied = [
            (1, envelope(1, raws[1], [("characters", candidate(
                "沈砚", 1, aliases=("鸦先生",),
            ))])),
            (2, envelope(2, raws[2], [("characters", candidate(
                "顾长川", 2,
            ))])),
        ]
        analyses = normalize_all(supplied, self.rules, raws)
        exact = prepare_coreference_artifacts(analyses, raws, self.rules)
        package = build_semantic_bridge_packages(
            exact.candidates, exact.retrieval_edges, self.rules, analyses, raws,
        )[0]
        components = {
            component["candidates"][0]["proposedName"]: component
            for component in package["components"]
        }
        gu = components["顾长川"]["candidates"][0]
        decision = {
            "bridgeId": package["bridgeId"],
            "bridgeGroups": [{"componentIds": [
                components["沈砚"]["componentId"],
                components["顾长川"]["componentId"],
            ]}],
            "aliasClaims": [{
                "targetCandidateId": gu["candidateId"],
                "alias": "鸦先生",
                "claimType": "attested",
                "context": "顾长川在地下交易中使用该密名",
                "evidenceRefs": [gu["identityEvidence"][0]["refId"]],
            }],
        }

        bridged = prepare_coreference_artifacts(
            analyses, raws, self.rules, [decision],
        )
        self.assertEqual(1, len(bridged.cases))
        case = bridged.cases[0]
        resolver_decision = decision_for(case)  # 明确拆成两个主体
        entity_groups, visual_groups, uncertain, normalized = resolved_groups(
            bridged.candidates, bridged.cases, [resolver_decision],
        )
        formal, _, candidate_to_entity = build_formal_assets(
            bridged.candidates, entity_groups, visual_groups, normalized,
            bridged.alias_claims,
        )

        self.assertFalse(uncertain)
        self.assertEqual(2, len(formal["characters"]))
        self.assertTrue(all(
            "鸦先生" in record["aliases"] for record in formal["characters"]
        ))
        ledger = build_initial_alias_ledger(
            bridged.candidates, bridged.alias_claims, candidate_to_entity,
            uncertain, [],
        )
        owners = {
            claim["entityId"] for claim in ledger["claims"]
            if claim["alias"] == "鸦先生"
        }
        self.assertEqual(2, len(owners))

    def test_attested_semantic_alias_must_occur_in_its_evidence(self):
        raws = {
            1: raw(1, "沈砚出现。"),
            2: raw(2, "顾长川出现。"),
        }
        supplied = [
            (episode, envelope(episode, raws[episode], [("characters", candidate(
                name, episode,
            ))]))
            for episode, name in ((1, "沈砚"), (2, "顾长川"))
        ]
        analyses = normalize_all(supplied, self.rules, raws)
        exact = prepare_coreference_artifacts(analyses, raws, self.rules)
        package = build_semantic_bridge_packages(
            exact.candidates, exact.retrieval_edges, self.rules, analyses, raws,
        )[0]
        gu = next(
            candidate
            for component in package["components"]
            for candidate in component["candidates"]
            if candidate["proposedName"] == "顾长川"
        )
        with self.assertRaisesRegex(AssetCoreferenceError, "未在所引证据中出现"):
            semantic_alias_claims([package], [{
                "bridgeId": package["bridgeId"],
                "bridgeGroups": [],
                "aliasClaims": [{
                    "targetCandidateId": gu["candidateId"],
                    "alias": "鸦先生",
                    "claimType": "attested",
                    "context": "无直接证据的错误声明",
                    "evidenceRefs": [gu["identityEvidence"][0]["refId"]],
                }],
            }])

    def test_semantic_bridge_keeps_overlapping_anchor_groups_connected(self):
        raws = {episode: raw(episode, f"角色{episode}出现。") for episode in (1, 2, 3)}
        supplied = [
            (episode, envelope(episode, raws[episode], [
                ("characters", candidate(f"角色{episode}", episode)),
            ])) for episode in raws
        ]
        exact = prepare_coreference_artifacts(
            normalize_all(supplied, self.rules, raws), raws, self.rules,
        )
        package = build_semantic_bridge_packages(
            exact.candidates, exact.retrieval_edges, self.rules,
        )[0]
        ids = [component["componentId"] for component in package["components"]]
        decision = {
            "bridgeId": package["bridgeId"],
            "bridgeGroups": [
                {"componentIds": ids[:2]},
                {"componentIds": ids[1:]},
            ],
            "aliasClaims": [],
        }
        self.assertEqual(
            decision, validate_semantic_bridge_decision(decision, package),
        )
        edges = semantic_bridge_edges([package], [decision])
        self.assertEqual(2, len(edges))
        self.assertEqual({
            tuple(sorted((
                component["candidates"][0]["candidateId"],
                next_component["candidates"][0]["candidateId"],
            )))
            for component, next_component in zip(
                package["components"], package["components"][1:],
            )
        }, {
            (edge["leftCandidateId"], edge["rightCandidateId"])
            for edge in edges
        })


if __name__ == "__main__":
    unittest.main()
