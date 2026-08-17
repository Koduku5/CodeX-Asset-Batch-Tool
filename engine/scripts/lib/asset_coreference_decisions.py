"""Validate resolver decisions and reconcile identity and visual-form groups."""

from __future__ import annotations

from collections import defaultdict
from typing import Iterable

from asset_coreference_contracts import (
    SUBJECT_CATEGORIES,
    VISUAL_EVIDENCE_MODES,
    clean_string_array,
    fail,
)
from asset_coreference_retrieval import UnionFind
from delivery_validation_support import clean_text


def _strict_string_array(value: object, label: str) -> list[str]:
    result = clean_string_array(value, label)
    if not isinstance(value, list) or len(result) != len(value):
        fail(f"{label} 不得包含空值或重复项")
    return result


def _case_evidence(
    ids: list[str], candidates: dict[str, dict[str, object]],
) -> set[str]:
    return {
        item["blockId"]
        for candidate_id in ids
        for item in candidates[candidate_id].get("evidence", [])
    }


def _validate_partition_group(
    value: object,
    label: str,
    candidates: dict[str, dict[str, object]],
) -> dict[str, object]:
    expected = {"candidateIds", "canonicalCandidateId", "supportingEvidenceIds"}
    if not isinstance(value, dict) or set(value) != expected:
        fail(f"身份与视觉消解回执.{label} 字段无效")
    ids = _strict_string_array(value.get("candidateIds"), f"{label}.candidateIds")
    canonical_id = clean_text(value.get("canonicalCandidateId"))
    evidence_ids = _strict_string_array(
        value.get("supportingEvidenceIds"), f"{label}.supportingEvidenceIds",
    )
    if not ids or any(candidate_id not in candidates for candidate_id in ids):
        fail(f"身份与视觉消解回执.{label}.candidateIds 无效")
    if canonical_id not in ids:
        fail(f"身份与视觉消解回执.{label}.canonicalCandidateId 无效")
    available_evidence = _case_evidence(ids, candidates)
    if not evidence_ids or any(item not in available_evidence for item in evidence_ids):
        fail(f"身份与视觉消解回执.{label} 证据无效")
    return {
        "candidateIds": ids,
        "canonicalCandidateId": canonical_id,
        "supportingEvidenceIds": evidence_ids,
    }


def validate_case_decision(decision: object, case: dict[str, object]) -> dict[str, object]:
    expected = {"caseId", "entities", "uncertainIdentityCandidates"}
    if not isinstance(decision, dict) or set(decision) != expected \
            or decision.get("caseId") != case.get("caseId"):
        fail("身份与视觉消解回执字段或 caseId 无效")
    candidates = {item["candidateId"]: item for item in case["candidates"]}
    if len(candidates) != len(case["candidates"]):
        fail("身份案件包含重复 candidateId")
    if any(candidate.get("visualEvidenceMode") not in VISUAL_EVIDENCE_MODES
           for candidate in candidates.values()):
        fail("身份案件包含无效 visualEvidenceMode")
    entities = decision.get("entities")
    if not isinstance(entities, list):
        fail("身份与视觉消解回执.entities 必须是数组")
    assigned: set[str] = set()
    normalized_entities = []
    for index, entity in enumerate(entities, start=1):
        label = f"entities[{index}]"
        expected_entity = {
            "candidateIds", "canonicalCandidateId", "supportingEvidenceIds", "visualForms",
        }
        if not isinstance(entity, dict) or set(entity) != expected_entity:
            fail(f"身份与视觉消解回执.{label} 字段无效")
        normalized_entity = _validate_partition_group(
            {key: entity[key] for key in expected_entity if key != "visualForms"},
            label,
            candidates,
        )
        ids = normalized_entity["candidateIds"]
        categories = {candidates[candidate_id]["category"] for candidate_id in ids}
        if len(categories) > 1 and not categories.issubset(SUBJECT_CATEGORIES):
            fail(f"身份与视觉消解回执.{label} 不得跨场景或道具类别")
        if assigned.intersection(ids):
            fail("身份与视觉消解回执.entities 不得重复使用候选")
        forms = entity.get("visualForms")
        if not isinstance(forms, list) or not forms:
            fail(f"身份与视觉消解回执.{label}.visualForms 必须是非空数组")
        entity_explicit_ids = {
            candidate_id for candidate_id in ids
            if candidates[candidate_id]["visualEvidenceMode"] == "explicit"
        }
        if not entity_explicit_ids and len(forms) != 1:
            fail(f"身份与视觉消解回执.{label} 没有明确视觉证据时只能保留一个基准 visualForm")
        form_assigned: set[str] = set()
        normalized_forms = []
        for form_index, form in enumerate(forms, start=1):
            form_label = f"{label}.visualForms[{form_index}]"
            normalized_form = _validate_partition_group(form, form_label, candidates)
            form_ids = set(normalized_form["candidateIds"])
            if not form_ids.issubset(ids) or form_assigned.intersection(form_ids):
                fail(f"身份与视觉消解回执.{form_label} 越界或重复使用候选")
            form_explicit_ids = form_ids.intersection(entity_explicit_ids)
            if entity_explicit_ids and not form_explicit_ids:
                fail(
                    f"身份与视觉消解回执.{form_label} "
                    "不能由 unspecified 候选单独建立视觉形态"
                )
            if form_explicit_ids:
                if normalized_form["canonicalCandidateId"] not in form_explicit_ids:
                    fail(
                        f"身份与视觉消解回执.{form_label}.canonicalCandidateId "
                        "必须选择有明确视觉证据的候选"
                    )
                explicit_evidence = {
                    evidence_id
                    for candidate_id in form_explicit_ids
                    for evidence_id in candidates[candidate_id].get("evidenceBlockIds", [])
                }
                if not explicit_evidence.intersection(normalized_form["supportingEvidenceIds"]):
                    fail(
                        f"身份与视觉消解回执.{form_label}.supportingEvidenceIds "
                        "必须包含明确视觉证据"
                    )
            form_assigned.update(form_ids)
            normalized_forms.append(normalized_form)
        if form_assigned != set(ids):
            fail(f"身份与视觉消解回执.{label}.visualForms 必须精确覆盖实体候选")
        assigned.update(ids)
        normalized_entities.append({**normalized_entity, "visualForms": normalized_forms})

    uncertain = decision.get("uncertainIdentityCandidates")
    if not isinstance(uncertain, list):
        fail("身份与视觉消解回执.uncertainIdentityCandidates 必须是数组")
    normalized_uncertain, uncertain_ids = [], set()
    for index, item in enumerate(uncertain, start=1):
        label = f"uncertainIdentityCandidates[{index}]"
        if not isinstance(item, dict) or set(item) != {"candidateId", "supportingEvidenceIds"}:
            fail(f"身份与视觉消解回执.{label} 字段无效")
        candidate_id = clean_text(item.get("candidateId"))
        evidence_ids = _strict_string_array(
            item.get("supportingEvidenceIds"), f"{label}.supportingEvidenceIds",
        )
        if candidate_id not in candidates or candidate_id in assigned or candidate_id in uncertain_ids:
            fail(f"身份与视觉消解回执.{label}.candidateId 未知或重复")
        available = _case_evidence([candidate_id], candidates)
        if not evidence_ids or any(evidence_id not in available for evidence_id in evidence_ids):
            fail(f"身份与视觉消解回执.{label} 证据无效")
        uncertain_ids.add(candidate_id)
        normalized_uncertain.append({
            "candidateId": candidate_id, "supportingEvidenceIds": evidence_ids,
        })
    if assigned | uncertain_ids != set(candidates):
        fail("身份与视觉消解回执必须无遗漏覆盖案件全部候选")
    return {
        "caseId": case["caseId"],
        "entities": normalized_entities,
        "uncertainIdentityCandidates": normalized_uncertain,
    }


def resolved_groups(
    candidates: Iterable[dict[str, object]],
    cases: Iterable[dict[str, object]],
    decisions: Iterable[dict[str, object]],
) -> tuple[list[list[str]], list[list[str]], set[str], list[dict[str, object]]]:
    records = list(candidates)
    by_id = {candidate["candidateId"]: candidate for candidate in records}
    candidate_ids = set(by_id)
    case_by_id = {case["caseId"]: case for case in cases}
    normalized = {}
    for decision in decisions:
        case_id = clean_text(decision.get("caseId")) if isinstance(decision, dict) else ""
        if case_id not in case_by_id or case_id in normalized:
            fail("身份消解回执引用未知或重复案件")
        normalized[case_id] = validate_case_decision(decision, case_by_id[case_id])
    if set(normalized) != set(case_by_id):
        fail("身份案件与消解回执数量不一致")
    uncertain = {
        item["candidateId"]
        for decision in normalized.values()
        for item in decision["uncertainIdentityCandidates"]
    }
    positive_groups = [
        entity["candidateIds"]
        for decision in normalized.values()
        for entity in decision["entities"]
    ]
    visual_groups = [
        form["candidateIds"]
        for decision in normalized.values()
        for entity in decision["entities"]
        for form in entity["visualForms"]
    ]
    different_pairs = set()
    visual_different_pairs = set()
    for decision in normalized.values():
        for left_index, left_entity in enumerate(decision["entities"]):
            for right_entity in decision["entities"][left_index + 1:]:
                different_pairs.update(
                    tuple(sorted((left, right)))
                    for left in left_entity["candidateIds"]
                    for right in right_entity["candidateIds"]
                )
        for entity in decision["entities"]:
            for left_index, left_form in enumerate(entity["visualForms"]):
                for right_form in entity["visualForms"][left_index + 1:]:
                    visual_different_pairs.update(
                        tuple(sorted((left, right)))
                        for left in left_form["candidateIds"]
                        for right in right_form["candidateIds"]
                    )

    # First reconcile identity across potentially overlapping bounded cases.
    # If two receipts disagree about identity, defer that identity component.
    tentative = UnionFind(candidate_ids)
    for group in positive_groups:
        eligible = [candidate_id for candidate_id in group if candidate_id not in uncertain]
        for candidate_id in eligible[1:]:
            tentative.union(eligible[0], candidate_id)
    tentative_members = defaultdict(set)
    for candidate_id in candidate_ids.difference(uncertain):
        tentative_members[tentative.find(candidate_id)].add(candidate_id)
    conflicting_roots = {
        tentative.find(left)
        for left, right in different_pairs
        if left not in uncertain and right not in uncertain
        and tentative.find(left) == tentative.find(right)
    }
    for root in conflicting_roots:
        uncertain.update(tentative_members[root])

    identity_union = UnionFind(candidate_ids)
    for group in positive_groups:
        eligible = [candidate_id for candidate_id in group if candidate_id not in uncertain]
        for candidate_id in eligible[1:]:
            identity_union.union(eligible[0], candidate_id)

    # Then reconcile visual reuse inside stable identity components. Equality
    # edges are only applied when they do not violate an explicit difference.
    # This preserves as much proven reuse as possible without resetting a whole
    # conflicting component to singleton forms.
    visual_union = UnionFind(candidate_ids)
    visual_component_members = {
        candidate_id: {candidate_id} for candidate_id in candidate_ids
    }

    def union_visual(left: str, right: str) -> None:
        left_root, right_root = visual_union.find(left), visual_union.find(right)
        if left_root == right_root:
            return
        left_members = visual_component_members[left_root]
        right_members = visual_component_members[right_root]
        if any(tuple(sorted((left_id, right_id))) in visual_different_pairs
               for left_id in left_members for right_id in right_members):
            return
        visual_union.union(left_root, right_root)
        merged_root = visual_union.find(left_root)
        removed_root = right_root if merged_root == left_root else left_root
        visual_component_members[merged_root] = left_members | right_members
        visual_component_members.pop(removed_root, None)

    for group in sorted(visual_groups, key=lambda values: tuple(sorted(values))):
        eligible = [candidate_id for candidate_id in group if candidate_id not in uncertain]
        by_identity: dict[str, list[str]] = defaultdict(list)
        for candidate_id in eligible:
            by_identity[identity_union.find(candidate_id)].append(candidate_id)
        for members in by_identity.values():
            ordered = sorted(members)
            for left, right in zip(ordered, ordered[1:]):
                union_visual(left, right)

    entities = defaultdict(list)
    forms = defaultdict(list)
    for candidate_id in sorted(candidate_ids.difference(uncertain)):
        entities[identity_union.find(candidate_id)].append(candidate_id)
        forms[visual_union.find(candidate_id)].append(candidate_id)
    entity_groups = list(entities.values())
    form_groups = list(forms.values())
    entity_by_candidate = {
        candidate_id: index
        for index, group in enumerate(entity_groups)
        for candidate_id in group
    }
    if any(len({entity_by_candidate[candidate_id] for candidate_id in group}) != 1 for group in form_groups):
        fail("视觉形态分组跨越了不同正式实体")
    forms_by_entity: dict[int, list[list[str]]] = defaultdict(list)
    for group in form_groups:
        forms_by_entity[entity_by_candidate[group[0]]].append(group)
    for entity_index, group in enumerate(entity_groups):
        explicit_ids = {
            candidate_id for candidate_id in group
            if by_id[candidate_id].get("visualEvidenceMode") == "explicit"
        }
        entity_forms = forms_by_entity[entity_index]
        if not explicit_ids and len(entity_forms) != 1:
            fail("没有明确视觉证据的正式实体只能保留一个基准视觉形态")
        if explicit_ids and any(not explicit_ids.intersection(form) for form in entity_forms):
            fail("正式视觉形态不能由 unspecified 候选单独建立")
    return (
        entity_groups,
        form_groups,
        uncertain,
        [normalized[key] for key in sorted(normalized)],
    )
