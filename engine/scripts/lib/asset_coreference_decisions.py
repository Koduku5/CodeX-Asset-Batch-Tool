"""Validate resolver decisions and reconcile identity and visual-form groups."""

from __future__ import annotations

from collections import defaultdict
from typing import Iterable

from asset_coreference_contracts import (
    SUBJECT_CATEGORIES,
    clean_string_array,
    fail,
    normalized_text,
)
from asset_coreference_retrieval import UnionFind
from delivery_validation_support import clean_text


def _strict_string_array(value: object, label: str) -> list[str]:
    result = clean_string_array(value, label)
    if not isinstance(value, list) or len(result) != len(value):
        fail(f"{label} 不得包含空值或重复项")
    return result


def _case_values(
    ids: list[str], candidates: dict[str, dict[str, object]], field: str,
) -> set[str]:
    if field == "names":
        return {
            normalized_text(value)
            for candidate_id in ids
            for value in (
                candidates[candidate_id]["proposedName"],
                *candidates[candidate_id].get("aliases", []),
            )
            if normalized_text(value)
        }
    return {
        item["blockId"]
        for candidate_id in ids
        for item in candidates[candidate_id].get("evidence", [])
    }


def _is_explicit_different_edge(edge: dict[str, object]) -> bool:
    """Return whether screenplay evidence explicitly says the pair differs."""
    for channel in edge.get("channels", []):
        if not isinstance(channel, dict) or channel.get("channel") != "explicit_identity":
            continue
        if any(
            isinstance(match, dict) and match.get("relation") == "different_from"
            for match in channel.get("matches", [])
        ):
            return True
    return False


def _validate_partition_group(
    value: object,
    label: str,
    candidates: dict[str, dict[str, object]],
) -> dict[str, object]:
    expected = {
        "candidateIds", "canonicalCandidateId", "canonicalName", "supportingEvidenceIds",
    }
    if not isinstance(value, dict) or set(value) != expected:
        fail(f"身份与视觉消解回执.{label} 字段无效")
    ids = _strict_string_array(value.get("candidateIds"), f"{label}.candidateIds")
    canonical_id = clean_text(value.get("canonicalCandidateId"))
    canonical_name = clean_text(value.get("canonicalName"))
    evidence_ids = _strict_string_array(
        value.get("supportingEvidenceIds"), f"{label}.supportingEvidenceIds",
    )
    if not ids or any(candidate_id not in candidates for candidate_id in ids):
        fail(f"身份与视觉消解回执.{label}.candidateIds 无效")
    if canonical_id not in ids or normalized_text(canonical_name) not in _case_values(
        ids, candidates, "names",
    ):
        fail(f"身份与视觉消解回执.{label} 规范候选或名称无效")
    available_evidence = _case_values(ids, candidates, "evidence")
    if not evidence_ids or any(item not in available_evidence for item in evidence_ids):
        fail(f"身份与视觉消解回执.{label} 证据无效")
    return {
        "candidateIds": ids,
        "canonicalCandidateId": canonical_id,
        "canonicalName": canonical_name,
        "supportingEvidenceIds": evidence_ids,
    }


def validate_case_decision(decision: object, case: dict[str, object]) -> dict[str, object]:
    expected = {"caseId", "entities", "uncertainCandidates"}
    if not isinstance(decision, dict) or set(decision) != expected \
            or decision.get("caseId") != case.get("caseId"):
        fail("身份与视觉消解回执字段或 caseId 无效")
    candidates = {item["candidateId"]: item for item in case["candidates"]}
    if len(candidates) != len(case["candidates"]):
        fail("身份案件包含重复 candidateId")
    entities = decision.get("entities")
    if not isinstance(entities, list):
        fail("身份与视觉消解回执.entities 必须是数组")
    assigned: set[str] = set()
    normalized_entities = []
    for index, entity in enumerate(entities, start=1):
        label = f"entities[{index}]"
        expected_entity = {
            "candidateIds", "canonicalCandidateId", "canonicalName",
            "supportingEvidenceIds", "visualForms",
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
        form_assigned: set[str] = set()
        normalized_forms = []
        for form_index, form in enumerate(forms, start=1):
            form_label = f"{label}.visualForms[{form_index}]"
            normalized_form = _validate_partition_group(form, form_label, candidates)
            form_ids = set(normalized_form["candidateIds"])
            if not form_ids.issubset(ids) or form_assigned.intersection(form_ids):
                fail(f"身份与视觉消解回执.{form_label} 越界或重复使用候选")
            form_assigned.update(form_ids)
            normalized_forms.append(normalized_form)
        if form_assigned != set(ids):
            fail(f"身份与视觉消解回执.{label}.visualForms 必须精确覆盖实体候选")
        assigned.update(ids)
        normalized_entities.append({**normalized_entity, "visualForms": normalized_forms})

    uncertain = decision.get("uncertainCandidates")
    if not isinstance(uncertain, list):
        fail("身份与视觉消解回执.uncertainCandidates 必须是数组")
    normalized_uncertain, uncertain_ids = [], set()
    for index, item in enumerate(uncertain, start=1):
        label = f"uncertainCandidates[{index}]"
        if not isinstance(item, dict) or set(item) != {"candidateId", "supportingEvidenceIds"}:
            fail(f"身份与视觉消解回执.{label} 字段无效")
        candidate_id = clean_text(item.get("candidateId"))
        evidence_ids = _strict_string_array(
            item.get("supportingEvidenceIds"), f"{label}.supportingEvidenceIds",
        )
        if candidate_id not in candidates or candidate_id in assigned or candidate_id in uncertain_ids:
            fail(f"身份与视觉消解回执.{label}.candidateId 未知或重复")
        available = _case_values([candidate_id], candidates, "evidence")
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
        "uncertainCandidates": normalized_uncertain,
    }


def resolved_groups(
    candidates: Iterable[dict[str, object]],
    cases: Iterable[dict[str, object]],
    decisions: Iterable[dict[str, object]],
) -> tuple[list[list[str]], list[list[str]], set[str], list[dict[str, object]]]:
    records = list(candidates)
    candidate_ids = {candidate["candidateId"] for candidate in records}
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
        for item in decision["uncertainCandidates"]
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
    for case_id, decision in normalized.items():
        case = case_by_id[case_id]
        entity_index = {
            candidate_id: index
            for index, entity in enumerate(decision["entities"])
            for candidate_id in entity["candidateIds"]
        }
        for entity in decision["entities"]:
            for left_index, left_form in enumerate(entity["visualForms"]):
                for right_form in entity["visualForms"][left_index + 1:]:
                    visual_different_pairs.update(
                        tuple(sorted((left, right)))
                        for left in left_form["candidateIds"]
                        for right in right_form["candidateIds"]
                    )
        for edge in case.get("retrievalEdges", []):
            left, right = edge["leftCandidateId"], edge["rightCandidateId"]
            pair = tuple(sorted((left, right)))
            # This relation comes from explicit screenplay evidence, so an
            # Agent receipt may not override it by grouping both endpoints as
            # the same identity. The existing conflict pass below will defer
            # the full affected identity component instead of publishing IDs.
            if _is_explicit_different_edge(edge):
                different_pairs.add(pair)
            if left not in entity_index or right not in entity_index:
                continue
            if entity_index[left] != entity_index[right]:
                different_pairs.add(pair)

    # First reconcile stable identity. An explicit identity contradiction makes
    # the whole affected identity component unsafe for automatic publication.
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

    # Then reconcile visual reuse inside the stable identity components. A
    # visual contradiction only defers the affected visual component; it does
    # not erase an otherwise stable identity decision.
    visual_union = UnionFind(candidate_ids)
    for group in visual_groups:
        eligible = [candidate_id for candidate_id in group if candidate_id not in uncertain]
        for candidate_id in eligible[1:]:
            visual_union.union(eligible[0], candidate_id)
    visual_members = defaultdict(set)
    for candidate_id in candidate_ids.difference(uncertain):
        visual_members[visual_union.find(candidate_id)].add(candidate_id)
    visual_conflicting_roots = {
        visual_union.find(left)
        for left, right in visual_different_pairs
        if left not in uncertain and right not in uncertain
        and visual_union.find(left) == visual_union.find(right)
    }
    for root in visual_conflicting_roots:
        uncertain.update(visual_members[root])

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
    return (
        entity_groups,
        form_groups,
        uncertain,
        [normalized[key] for key in sorted(normalized)],
    )
