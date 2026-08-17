import json
import sys
import time
import unittest
from collections import defaultdict
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
LIB = ROOT / "engine" / "scripts" / "lib"
if str(LIB) not in sys.path:
    sys.path.insert(0, str(LIB))

from asset_coreference import (  # noqa: E402
    build_formal_assets,
    build_residual_target_artifacts,
    build_semantic_bridge_packages,
    load_coreference_rules,
    prepare_coreference_artifacts,
    resolved_groups,
    validate_candidate_analysis,
)


RULES = ROOT / "engine" / "assets" / "剧本分析" / "候选召回规则.json"
CATEGORIES = ("characters", "creatures", "extras", "scenes", "props")


def case_decision(case, entity_groups, uncertain=(), visual_groups=None):
    by_id = {item["candidateId"]: item for item in case["candidates"]}
    visual_groups = visual_groups or entity_groups

    def evidence(ids):
        return [next(
            item["blockId"]
            for candidate_id in ids
            for item in by_id[candidate_id]["evidence"]
        )]

    entities = []
    for ids in entity_groups:
        entity_forms = [form for form in visual_groups if set(form).issubset(ids)]
        entities.append({
            "candidateIds": ids,
            "canonicalCandidateId": ids[-1],
            "supportingEvidenceIds": evidence(ids),
            "visualForms": [{
                "candidateIds": form,
                "canonicalCandidateId": form[-1],
                "supportingEvidenceIds": evidence(form),
            } for form in entity_forms],
        })

    return {
        "caseId": case["caseId"],
        "entities": entities,
        "uncertainIdentityCandidates": [{
            "candidateId": candidate_id,
            "supportingEvidenceIds": evidence([candidate_id]),
        } for candidate_id in uncertain],
    }


class AssetCoreferenceStressTests(unittest.TestCase):
    def test_indexed_retrieval_long_range_merge_nonmerge_and_uncertain_load(self):
        rules = load_coreference_rules(RULES)
        raws, analyses = {}, []
        truth_by_candidate = {}
        identity_count = 500
        occurrences = 3
        for identity in range(identity_count):
            canonical = f"身份{identity:04d}"
            episodes = (identity + 1, identity + 1001, identity + 2001)
            for offset, episode in enumerate(episodes):
                surface = canonical if offset == 2 else f"代号{identity:04d}-{offset}"
                alias = canonical
                block_id = f"EP{episode:04d}-B00001"
                text = f"{surface}佩戴序号{identity:04d}徽章，右脸有刀疤。"
                raw = {
                    "source": "压力剧.txt", "episode": episode, "title": "",
                    "effectiveParagraphs": 1, "paragraphs": [text],
                    "blocks": [{"blockId": block_id, "paragraphIndex": 1, "text": text}],
                }
                raws[episode] = raw
                category = "extras" if offset == 0 and identity % 5 == 0 else "characters"
                record = {
                    "nameClaims": [
                        {"text": surface, "role": "primary", "evidenceBlockIds": [block_id]},
                        *([{"text": alias, "role": "alias", "evidenceBlockIds": [block_id]}]
                          if alias != surface else []),
                    ],
                    "visualEvidenceMode": "explicit",
                    "scriptSetting": text,
                    "evidenceBlockIds": [block_id],
                    "firstRequiredOrder": 1,
                    "faction": "压力测试｜主体",
                }
                groups = {item: [] for item in CATEGORIES}
                groups[category].append(record)
                normalized = validate_candidate_analysis({
                    "source": "压力剧.txt", "episode": episode,
                    "scriptAnalysis": [], "candidates": groups, "exclusions": [],
                }, raw, episode, rules)
                analyses.append(normalized)
                candidate_id = normalized["candidates"][category][0]["candidateId"]
                truth_by_candidate[candidate_id] = canonical

        started = time.perf_counter()
        artifacts = prepare_coreference_artifacts(analyses, raws, rules)
        retrieval_seconds = time.perf_counter() - started
        self.assertEqual(identity_count, len(artifacts.cases))
        bridge_started = time.perf_counter()
        bridge_packages = build_semantic_bridge_packages(
            artifacts.candidates, artifacts.retrieval_edges, rules, analyses, raws,
        )
        bridge_preparation_seconds = time.perf_counter() - bridge_started
        covered_components = {
            component["componentId"]
            for package in bridge_packages for component in package["components"]
        }
        self.assertEqual(identity_count, len(covered_components))
        self.assertTrue(all(
            len(package["components"]) <= rules["semanticBridge"]["maxComponentsPerPackage"]
            for package in bridge_packages
        ))
        retrieved_truths = {
            truth_by_candidate[item["candidateId"]]
            for case in artifacts.cases for item in case["candidates"]
            if len({truth_by_candidate[peer["candidateId"]] for peer in case["candidates"]}) == 1
        }
        retrieval_recall = len(retrieved_truths) / identity_count
        correct_edges = sum(
            truth_by_candidate[edge["leftCandidateId"]]
            == truth_by_candidate[edge["rightCandidateId"]]
            for edge in artifacts.retrieval_edges
        )
        retrieval_edge_precision = correct_edges / max(len(artifacts.retrieval_edges), 1)
        expected_connections = identity_count * (occurrences - 1)
        retrieval_connection_recall = correct_edges / expected_connections

        decisions = []
        deliberately_uncertain = set()
        deliberately_different = 0
        deliberately_new_form = set()
        for index, case in enumerate(artifacts.cases):
            ids = [item["candidateId"] for item in case["candidates"]]
            if index % 113 == 0:
                deliberately_uncertain.add(ids[-1])
                decisions.append(case_decision(case, [ids[:-1]], uncertain=[ids[-1]]))
                continue
            if index % 97 == 0:
                deliberately_different += 1
                decisions.append(case_decision(case, [[candidate_id] for candidate_id in ids]))
                continue
            if index % 89 == 0:
                truth = truth_by_candidate[ids[0]]
                deliberately_new_form.add(truth)
                decisions.append(case_decision(
                    case,
                    [ids],
                    visual_groups=[ids[:-1], [ids[-1]]],
                ))
                continue
            decisions.append(case_decision(case, [ids]))

        resolution_started = time.perf_counter()
        groups, forms, uncertain, normalized_decisions = resolved_groups(
            artifacts.candidates, artifacts.cases, decisions,
        )
        residual_started = time.perf_counter()
        residual_artifacts = build_residual_target_artifacts(
            artifacts.candidates, artifacts.cases, decisions, [], rules, analyses, raws,
        )
        residual_preparation_seconds = time.perf_counter() - residual_started
        self.assertEqual(deliberately_uncertain, set(residual_artifacts.residual_candidate_ids))
        targets_by_candidate = defaultdict(int)
        for target in residual_artifacts.targets:
            targets_by_candidate[target["residualCandidateId"]] += 1
        maximum_targets = rules["residualTargeting"]["maxTargetsPerCandidate"]
        self.assertTrue(
            set(targets_by_candidate).issubset(residual_artifacts.residual_candidate_ids),
        )
        self.assertTrue(all(
            targets_by_candidate[candidate_id] <= maximum_targets
            for candidate_id in residual_artifacts.residual_candidate_ids
        ))
        self.assertLessEqual(
            len(residual_artifacts.targets),
            len(residual_artifacts.residual_candidate_ids) * maximum_targets,
        )
        formal, mapping, entity_mapping = build_formal_assets(
            artifacts.candidates, groups, forms, normalized_decisions,
        )
        resolution_seconds = time.perf_counter() - resolution_started
        grouped_assets = defaultdict(set)
        grouped_entities = defaultdict(set)
        for candidate_id, asset_id in mapping.items():
            grouped_assets[truth_by_candidate[candidate_id]].add(asset_id)
            grouped_entities[truth_by_candidate[candidate_id]].add(entity_mapping[candidate_id])
        uncertain_truths = {truth_by_candidate[item] for item in deliberately_uncertain}
        different_truths = {
            truth_by_candidate[case["candidates"][0]["candidateId"]]
            for index, case in enumerate(artifacts.cases) if index % 97 == 0 and index % 113 != 0
        }
        normal_truths = set(truth_by_candidate.values()).difference(
            uncertain_truths, different_truths, deliberately_new_form,
        )
        correctly_applied = (
            sum(len(grouped_assets[truth]) == 1 for truth in normal_truths)
            + sum(len(grouped_assets[truth]) == 3 for truth in different_truths)
            + sum(len(grouped_assets[truth]) == 1 for truth in uncertain_truths)
            + sum(
                len(grouped_assets[truth]) == 2 and len(grouped_entities[truth]) == 1
                for truth in deliberately_new_form
            )
        )
        receipt_application_accuracy = correctly_applied / identity_count
        automatic_merge_coverage = len(normal_truths | deliberately_new_form) / identity_count
        metrics = {
            "episodes": len(analyses), "candidates": len(artifacts.candidates),
            "cases": len(artifacts.cases), "edges": len(artifacts.retrieval_edges),
            "formalAssets": sum(len(items) for items in formal.values()),
            "uncertainIdentityCandidates": len(uncertain), "differentCaseReceipts": deliberately_different,
            "newVisualFormReceipts": len(deliberately_new_form),
            "retrievalSeconds": round(retrieval_seconds, 4),
            "semanticBridgePackages": len(bridge_packages),
            "semanticBridgePreparationSeconds": round(bridge_preparation_seconds, 4),
            "residualCandidates": len(residual_artifacts.residual_candidate_ids),
            "residualTargetCount": len(residual_artifacts.targets),
            "residualPreparationSeconds": round(residual_preparation_seconds, 4),
            "resolutionSeconds": round(resolution_seconds, 4),
            "throughputCandidatesPerSecond": round(
                len(artifacts.candidates) / max(retrieval_seconds + resolution_seconds, 0.000001), 1
            ),
            "retrievalIdentityRecall": round(retrieval_recall, 6),
            "retrievalConnectionRecall": round(retrieval_connection_recall, 6),
            "retrievalEdgePrecision": round(retrieval_edge_precision, 6),
            "receiptApplicationAccuracy": round(receipt_application_accuracy, 6),
            "automaticMergeCoverage": round(automatic_merge_coverage, 6),
        }
        print("COREFERENCE_STRESS_METRICS " + json.dumps(metrics, ensure_ascii=False))
        self.assertEqual(deliberately_uncertain, uncertain)
        self.assertEqual(1.0, retrieval_recall)
        self.assertEqual(1.0, retrieval_connection_recall)
        self.assertEqual(1.0, retrieval_edge_precision)
        self.assertEqual(1.0, receipt_application_accuracy)
        self.assertEqual(0.98, automatic_merge_coverage)
        self.assertLess(
            retrieval_seconds + bridge_preparation_seconds
            + residual_preparation_seconds + resolution_seconds,
            8.0,
        )


if __name__ == "__main__":
    unittest.main()
