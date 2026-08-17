import copy
import sys
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
LIB = ROOT / "engine" / "scripts" / "lib"
if str(LIB) not in sys.path:
    sys.path.insert(0, str(LIB))

from asset_coreference_contracts import load_coreference_rules  # noqa: E402
from asset_coreference_decisions import (  # noqa: E402
    resolved_groups,
    validate_case_decision,
)
from asset_coreference_residual_cases import (  # noqa: E402
    build_residual_case_artifacts,
    combine_replaced_cases_and_decisions,
    residual_case_manifest,
)
from asset_coreference_residual_targeting import (  # noqa: E402
    build_residual_target_artifacts,
)


RULES_PATH = ROOT / "engine" / "assets" / "剧本分析" / "候选召回规则.json"


def candidate(candidate_id, episode, name=None, *, order=1, category="props"):
    block_id = f"EP{episode:04d}-B00001"
    display_name = name or candidate_id
    value = {
        "candidateId": candidate_id,
        "category": category,
        "episode": episode,
        "proposedName": display_name,
        "aliases": [],
        "nameClaims": [{
            "text": display_name,
            "role": "primary",
            "evidenceBlockIds": [block_id],
        }],
        "visualEvidenceMode": "explicit",
        "scriptSetting": f"{display_name}以第{episode}集的明确造型出现。",
        "evidenceBlockIds": [block_id],
        "firstRequiredEpisode": episode,
        "firstRequiredOrder": order,
    }
    if category in {"characters", "creatures", "extras"}:
        value["faction"] = "测试阵营｜测试身份"
    return value


def source_context(candidates):
    raw_by_episode = {}
    for item in candidates:
        episode = int(item["episode"])
        evidence_text = {}
        ordered_ids = []
        for claim in item.get("nameClaims", []):
            for block_id in claim.get("evidenceBlockIds", []):
                if block_id not in evidence_text:
                    ordered_ids.append(block_id)
                evidence_text[block_id] = f"原文称其为{claim['text']}。"
        for block_id in item.get("evidenceBlockIds", []):
            if block_id not in evidence_text:
                ordered_ids.append(block_id)
                evidence_text[block_id] = str(item["scriptSetting"])
        blocks = [{
            "blockId": block_id,
            "paragraphIndex": index,
            "text": evidence_text[block_id],
        } for index, block_id in enumerate(ordered_ids, start=1)]
        paragraphs = [block["text"] for block in blocks]
        raw_by_episode[episode] = {
            "source": "残余目标测试剧本.txt",
            "episode": episode,
            "title": f"第{episode}集",
            "effectiveParagraphs": len(blocks),
            "paragraphs": paragraphs,
            "blocks": blocks,
        }
    analyses = [{
        "episode": episode,
        "scriptAnalysis": [],
    } for episode in sorted(raw_by_episode)]
    evidence = {
        block["blockId"]: block["text"]
        for raw in raw_by_episode.values()
        for block in raw["blocks"]
    }
    return analyses, raw_by_episode, evidence


def retrieval_edge(left_id, right_id):
    left, right = sorted((left_id, right_id))
    return {
        "leftCandidateId": left,
        "rightCandidateId": right,
        "score": 100,
        "channels": [{
            "channel": "name_alias",
            "score": 100,
            "matches": [[f"{left}-{right}"]],
        }],
    }


def coreference_case(case_id, members):
    case_candidates = []
    for item in members:
        record = copy.deepcopy(item)
        record["evidence"] = [{
            "blockId": item["evidenceBlockIds"][0],
            "text": f"{item['proposedName']}的案件证据。",
        }]
        case_candidates.append(record)
    return {
        "schemaVersion": 5,
        "caseId": case_id,
        "category": members[0]["category"],
        "candidates": case_candidates,
        "aliasClaims": [],
        "retrievalEdges": [
            retrieval_edge(left["candidateId"], right["candidateId"])
            for left, right in zip(members, members[1:])
        ],
    }


def case_decision(case, entity_groups=(), *, uncertain=(), visual_groups=None):
    by_id = {item["candidateId"]: item for item in case["candidates"]}
    visual_groups = list(visual_groups) if visual_groups is not None else [
        list(group) for group in entity_groups
    ]

    def evidence(ids):
        return [by_id[ids[0]]["evidence"][0]["blockId"]]

    entities = []
    for group in entity_groups:
        ids = list(group)
        forms = [
            list(form) for form in visual_groups
            if set(form).issubset(set(ids))
        ]
        entities.append({
            "candidateIds": ids,
            "canonicalCandidateId": ids[0],
            "supportingEvidenceIds": evidence(ids),
            "visualForms": [{
                "candidateIds": form,
                "canonicalCandidateId": form[0],
                "supportingEvidenceIds": evidence(form),
            } for form in forms],
        })
    return {
        "caseId": case["caseId"],
        "entities": entities,
        "uncertainIdentityCandidates": [{
            "candidateId": candidate_id,
            "supportingEvidenceIds": evidence([candidate_id]),
        } for candidate_id in uncertain],
    }


def build_targets(records, cases, decisions, rules):
    analyses, raws, evidence = source_context(records)
    artifacts = build_residual_target_artifacts(
        records, cases, decisions, [], rules, analyses, raws,
    )
    return artifacts, evidence


class AssetCoreferenceResidualTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.rules = load_coreference_rules(RULES_PATH)

    def test_only_true_isolates_and_first_round_uncertain_are_target_eligible(self):
        records = [
            candidate("a", 1, "黄铜十三号钥匙"),
            candidate("b", 2, "黄铜十三号钥匙旧称"),
            candidate("c", 3, "黄铜十四号钥匙"),
            candidate("d", 4, "黄铜十四号钥匙待定"),
            candidate("e", 5, "刻着十三的黄铜钥匙"),
            candidate("f", 6, "白银十五号钥匙"),
            candidate("g", 7, "白银十五号钥匙复制品"),
        ]
        by_id = {item["candidateId"]: item for item in records}
        cases = [
            coreference_case("CASE-AB", [by_id["a"], by_id["b"]]),
            coreference_case("CASE-CD", [by_id["c"], by_id["d"]]),
            coreference_case("CASE-FG", [by_id["f"], by_id["g"]]),
        ]
        decisions = [
            case_decision(cases[0], [["a", "b"]]),
            case_decision(cases[1], [["c"]], uncertain=["d"]),
            case_decision(cases[2], [["f"], ["g"]]),
        ]

        artifacts, _evidence = build_targets(records, cases, decisions, self.rules)

        self.assertEqual({"d", "e"}, set(artifacts.residual_candidate_ids))
        self.assertNotIn("f", artifacts.residual_candidate_ids)
        self.assertNotIn("g", artifacts.residual_candidate_ids)
        entity_c = next(
            entity for entity in artifacts.provisional_entities
            if "c" in entity["candidateIds"]
        )
        self.assertFalse(any(
            target["residualCandidateId"] == "d"
            and target["provisionalEntityId"] == entity_c["provisionalEntityId"]
            for target in artifacts.targets
        ))
        self.assertTrue(all(
            "entityId" not in entity and "assetId" not in entity
            for entity in artifacts.provisional_entities
        ))

        first_entities, first_forms, first_uncertain, _normalized = resolved_groups(
            records, cases, decisions,
        )
        self.assertEqual(
            {
                frozenset({"a", "b"}), frozenset({"c"}), frozenset({"e"}),
                frozenset({"f"}), frozenset({"g"}),
            },
            {frozenset(group) for group in first_entities},
        )
        self.assertEqual(
            {
                frozenset({"a", "b"}), frozenset({"c"}), frozenset({"e"}),
                frozenset({"f"}), frozenset({"g"}),
            },
            {frozenset(group) for group in first_forms},
        )
        self.assertEqual({"d"}, first_uncertain)

    def test_target_retrieval_is_deterministic_and_capped_per_candidate(self):
        query = candidate("query", 1, "黄铜十三号钥匙")
        records = [query]
        cases, decisions = [], []
        labels = "甲乙丙丁戊己庚辛"
        for index in range(8):
            left = candidate(
                f"target-{index}-a", 10 + index * 2,
                f"黄铜十三号钥匙{labels[index]}",
            )
            right = candidate(
                f"target-{index}-b", 11 + index * 2,
                f"十三号黄铜钥匙{labels[index]}",
            )
            records.extend((left, right))
            case = coreference_case(f"CASE-TARGET-{index}", [left, right])
            cases.append(case)
            decisions.append(case_decision(case, [[left["candidateId"], right["candidateId"]]]))
        rules = copy.deepcopy(self.rules)
        rules["residualTargeting"]["maxTargetsPerCandidate"] = 3

        forward, _evidence = build_targets(records, cases, decisions, rules)
        reversed_artifacts, _evidence = build_targets(
            list(reversed(records)), list(reversed(cases)), list(reversed(decisions)), rules,
        )

        query_targets = [
            target for target in forward.targets
            if target["residualCandidateId"] == "query"
        ]
        self.assertEqual(3, len(query_targets))
        self.assertTrue(all(
            target["retrievalScore"] >= rules["residualTargeting"]["minRetrievalScore"]
            for target in query_targets
        ))

        def projection(values):
            return [(
                item["residualCandidateId"],
                item["provisionalEntityId"],
                item["retrievalScore"],
                tuple(item["channels"]),
            ) for item in values]

        self.assertEqual(projection(forward.targets), projection(reversed_artifacts.targets))

    def test_uncertain_candidate_can_target_expanded_entity_through_an_unseen_member(self):
        records = [
            candidate("b", 1, "库房备用钥匙"),
            candidate("c", 2, "黄铜十三号钥匙"),
            candidate("d", 3, "刻着十三的黄铜钥匙"),
        ]
        by_id = {item["candidateId"]: item for item in records}
        cases = [
            coreference_case("CASE-BD", [by_id["b"], by_id["d"]]),
            coreference_case("CASE-BC", [by_id["b"], by_id["c"]]),
        ]
        decisions = [
            case_decision(cases[0], [["b"]], uncertain=["d"]),
            case_decision(cases[1], [["b", "c"]]),
        ]

        targets, evidence = build_targets(records, cases, decisions, self.rules)
        expanded = next(
            entity for entity in targets.provisional_entities
            if set(entity["candidateIds"]) == {"b", "c"}
        )
        self.assertTrue(any(
            target["residualCandidateId"] == "d"
            and target["provisionalEntityId"] == expanded["provisionalEntityId"]
            and "黄铜十三号钥匙" in target["matchedNames"]
            for target in targets.targets
        ))

        residual = build_residual_case_artifacts(
            records,
            cases,
            [edge for case in cases for edge in case["retrievalEdges"]],
            decisions,
            [],
            targets,
            evidence,
            self.rules,
        )
        self.assertEqual({"CASE-BD", "CASE-BC"}, set(residual.affected_first_case_ids))
        self.assertEqual({"b", "c", "d"}, set(residual.affected_candidate_ids))
        self.assertEqual(1, len(residual.cases))
        self.assertEqual({"b", "c", "d"}, {
            item["candidateId"] for item in residual.cases[0]["candidates"]
        })

    def test_deep_name_claim_that_triggers_targeting_survives_into_rcase(self):
        query = candidate("query", 1, "封袋中的旧物")
        irrelevant_aliases = [f"无关旧称{i}" for i in range(1, 9)]
        matching_alias = "刻着十三的黄铜钥匙"
        all_aliases = [*irrelevant_aliases, matching_alias]
        query["aliases"] = list(all_aliases)
        query["nameClaims"] = [
            query["nameClaims"][0],
            *({
                "text": alias,
                "role": "alias",
                "evidenceBlockIds": [f"EP0001-B{index:05d}"],
            } for index, alias in enumerate(all_aliases, start=2)),
        ]
        matching_evidence_id = "EP0001-B00010"
        target = candidate("target", 2, "黄铜十三号钥匙")
        peer = candidate("peer", 3, "黄铜十三号钥匙旧档名")
        records = [query, target, peer]
        first_case = coreference_case("CASE-TARGET", [target, peer])
        first_decision = case_decision(first_case, [["target", "peer"]])

        targets, evidence = build_targets(
            records, [first_case], [first_decision], self.rules,
        )
        self.assertTrue(any(
            item["residualCandidateId"] == "query"
            and matching_alias in item["matchedNames"]
            for item in targets.targets
        ))
        residual = build_residual_case_artifacts(
            records,
            [first_case],
            first_case["retrievalEdges"],
            [first_decision],
            [],
            targets,
            evidence,
            self.rules,
        )

        self.assertEqual(1, len(residual.cases))
        packed_query = next(
            item for item in residual.cases[0]["candidates"]
            if item["candidateId"] == "query"
        )
        packed_claim = next(
            claim for claim in packed_query["nameClaims"]
            if claim["text"] == matching_alias
        )
        self.assertIn(matching_alias, packed_query["aliases"])
        self.assertEqual([matching_evidence_id], packed_claim["evidenceBlockIds"])
        self.assertIn(
            matching_evidence_id,
            {item["blockId"] for item in packed_query["evidence"]},
        )

    def test_no_deterministic_target_means_no_residual_case(self):
        records = [
            candidate("red-umbrella", 1, "红纸伞"),
            candidate("blue-key", 2, "蓝铁钥匙"),
        ]
        targets, evidence = build_targets(records, [], [], self.rules)

        self.assertEqual((), targets.targets)
        result = build_residual_case_artifacts(
            records, [], [], [], [], targets, evidence, self.rules,
        )
        self.assertEqual((), result.cases)
        self.assertEqual((), result.affected_first_case_ids)
        self.assertEqual((), result.affected_candidate_ids)

    def test_targets_only_invite_and_rcase_resolver_still_owns_entity_and_visual_forms(self):
        records = [
            candidate("left", 1, "刻着十三的黄铜钥匙"),
            candidate("right", 2, "黄铜十三号钥匙"),
        ]
        targets, evidence = build_targets(records, [], [], self.rules)

        self.assertTrue(targets.targets)
        self.assertEqual(
            {frozenset({"left"}), frozenset({"right"})},
            {
                frozenset(entity["candidateIds"])
                for entity in targets.provisional_entities
            },
        )
        result = build_residual_case_artifacts(
            records, [], [], [], [], targets, evidence, self.rules,
        )
        self.assertEqual(1, len(result.cases))
        residual_case = result.cases[0]
        self.assertEqual(1, residual_case["round"])
        self.assertTrue(residual_case["caseId"].startswith("RCASE-"))
        self.assertTrue(any(
            channel["channel"] == "residual_target"
            for edge in residual_case["retrievalEdges"]
            for channel in edge["channels"]
        ))

        resolver_decision = case_decision(
            residual_case,
            [["left", "right"]],
            visual_groups=[["left"], ["right"]],
        )
        normalized = validate_case_decision(resolver_decision, residual_case)
        self.assertEqual(1, len(normalized["entities"]))
        self.assertEqual(2, len(normalized["entities"][0]["visualForms"]))

        combined_cases, combined_decisions = combine_replaced_cases_and_decisions(
            [], [], result.cases, [resolver_decision], [],
        )
        entity_groups, visual_groups, uncertain, _normalized = resolved_groups(
            records, combined_cases, combined_decisions,
        )
        self.assertFalse(uncertain)
        self.assertEqual([{"left", "right"}], [set(group) for group in entity_groups])
        self.assertEqual(
            {frozenset({"left"}), frozenset({"right"})},
            {frozenset(group) for group in visual_groups},
        )

        # A resolved RCASE covers both candidates, so rebuilding targeting from
        # that stable result cannot create another residual round.
        second_targets, second_evidence = build_targets(
            records, [residual_case], [resolver_decision], self.rules,
        )
        self.assertEqual((), second_targets.residual_candidate_ids)
        self.assertEqual((), second_targets.targets)
        second_cases = build_residual_case_artifacts(
            records,
            [residual_case],
            residual_case["retrievalEdges"],
            [resolver_decision],
            [],
            second_targets,
            second_evidence,
            self.rules,
        )
        self.assertEqual((), second_cases.cases)

    def test_affected_case_overlap_closes_transitively_and_replaces_first_receipts(self):
        records = [
            candidate("a", 1, "黄铜十三号钥匙"),
            candidate("b", 2, "十三号黄铜钥匙旧称"),
            candidate("c", 3, "黄铜钥匙十三号档案名"),
            candidate("x", 4, "刻着十三的黄铜钥匙"),
            candidate("d", 5, "红纸伞"),
            candidate("e", 6, "旧红纸伞"),
        ]
        by_id = {item["candidateId"]: item for item in records}
        first_cases = [
            coreference_case("CASE-AB", [by_id["a"], by_id["b"]]),
            coreference_case("CASE-BC", [by_id["b"], by_id["c"]]),
            coreference_case("CASE-DE", [by_id["d"], by_id["e"]]),
        ]
        first_decisions = [
            case_decision(first_cases[0], [["a", "b"]]),
            case_decision(first_cases[1], [["b", "c"]]),
            case_decision(first_cases[2], [["d", "e"]]),
        ]
        targets, evidence = build_targets(
            records, first_cases, first_decisions, self.rules,
        )
        self.assertEqual(("x",), targets.residual_candidate_ids)
        abc_entity = next(
            entity for entity in targets.provisional_entities
            if "a" in entity["candidateIds"]
        )
        self.assertTrue(any(
            target["residualCandidateId"] == "x"
            and target["provisionalEntityId"] == abc_entity["provisionalEntityId"]
            for target in targets.targets
        ))
        result = build_residual_case_artifacts(
            records,
            first_cases,
            [edge for case in first_cases for edge in case["retrievalEdges"]],
            first_decisions,
            [],
            targets,
            evidence,
            self.rules,
        )

        self.assertEqual({"CASE-AB", "CASE-BC"}, set(result.affected_first_case_ids))
        self.assertEqual({"a", "b", "c", "x"}, set(result.affected_candidate_ids))
        self.assertEqual(1, len(result.cases))
        residual_case = result.cases[0]
        self.assertEqual({"a", "b", "c", "x"}, {
            item["candidateId"] for item in residual_case["candidates"]
        })

        residual_decision = case_decision(
            residual_case, [["a", "b", "c", "x"]],
        )
        combined_cases, combined_decisions = combine_replaced_cases_and_decisions(
            first_cases,
            first_decisions,
            result.cases,
            [residual_decision],
            result.affected_first_case_ids,
        )
        self.assertEqual(
            {"CASE-DE", residual_case["caseId"]},
            {case["caseId"] for case in combined_cases},
        )
        self.assertEqual(
            {"CASE-DE", residual_case["caseId"]},
            {decision["caseId"] for decision in combined_decisions},
        )
        groups, _forms, uncertain, _normalized = resolved_groups(
            records, combined_cases, combined_decisions,
        )
        self.assertFalse(uncertain)
        self.assertEqual(
            {frozenset({"a", "b", "c", "x"}), frozenset({"d", "e"})},
            {frozenset(group) for group in groups},
        )

    def test_rcase_manifest_is_the_single_round_checkpoint_for_hits_and_zero_hits(self):
        records = [
            candidate("left", 1, "刻着十三的黄铜钥匙"),
            candidate("right", 2, "黄铜十三号钥匙"),
        ]
        targets, evidence = build_targets(records, [], [], self.rules)
        cases = build_residual_case_artifacts(
            records, [], [], [], [], targets, evidence, self.rules,
        )
        case_manifest = residual_case_manifest(cases)

        self.assertEqual(1, case_manifest["round"])
        self.assertEqual(targets.first_round_fingerprint, case_manifest["firstRoundFingerprint"])
        self.assertEqual(len(targets.residual_candidate_ids), case_manifest["residualCandidateCount"])
        self.assertEqual(len(targets.targets), case_manifest["targetCount"])
        self.assertEqual(len(cases.cases), len(case_manifest["cases"]))

        zero_records = [
            candidate("zero-left", 1, "黄铜钥匙"),
            candidate("zero-right", 2, "红色雨伞"),
        ]
        zero_targets, zero_evidence = build_targets(zero_records, [], [], self.rules)
        zero_cases = build_residual_case_artifacts(
            zero_records, [], [], [], [], zero_targets, zero_evidence, self.rules,
        )
        zero_manifest = residual_case_manifest(zero_cases)
        self.assertEqual(2, zero_manifest["residualCandidateCount"])
        self.assertEqual(0, zero_manifest["targetCount"])
        self.assertEqual([], zero_manifest["affectedFirstCaseIds"])
        self.assertEqual([], zero_manifest["affectedCandidateIds"])
        self.assertEqual([], zero_manifest["cases"])


if __name__ == "__main__":
    unittest.main()
