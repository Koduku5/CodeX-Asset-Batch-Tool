"""Deterministic post-Observation decisions for the online asset pipeline.

These functions deliberately produce the same validated receipt shapes used by
the materializers, but they do not call a model.  That keeps one set of strict
coverage/foreign-key validators while making the execution boundary explicit:
only Observation and genuinely ambiguous identity components are Agent work.
"""

from __future__ import annotations

import json
import re
from collections import Counter
from typing import Any

from rapidfuzz import fuzz

from .normalization import normalize_surface
from .visual_case_builder import SIGNIFICANT_FORM_CHANGE_KINDS


_NONVISUAL_EXCLUSION_MARKERS = (
    "别名：", "视觉出现：", "称呼", "声音", "画外", "仅支持声音", "非视觉",
    "照片中的名字", "未实际出现",
)
_PROMOTABLE_EXCLUSION_PREFIX = re.compile(r"^(?:物件|道具|主体|场景)\s*[：:]\s*")
_INDEPENDENT_INTERACTION_RELATIONS = {
    "holding", "held_by", "transfers_or_places", "transferred_to", "used_by",
    "inserts_into", "inserted_into", "forces_open", "pressed_onto", "pressed_against",
    "hidden_in_layer_of", "placed_in", "placed_on", "tied_with", "loops_around",
    "grabs_wrist_of", "operates", "adjusts", "blocks", "extinguished_by", "lands_on",
    "pulls", "presses_onto", "wrapped_around", "wraps_joint_of",
    "seal_halves_form_complete_raven_with",
    "contains",
}
_DEPENDENT_WARDROBE_RELATIONS = {"wears", "worn_by", "previously_worn_by"}
_DEPENDENT_PART_RELATIONS = {"fixed_in", "part_of", "scene_fixture"}
_HARD_VISUAL_DIMENSIONS = {
    "wardrobe", "body", "anatomy", "structure", "functional_form", "layout",
    "fixed_structure",
}
_COLOR_TERMS = (
    "红", "橙", "黄", "绿", "青", "蓝", "紫", "黑", "白", "灰",
    "棕", "褐", "金", "银",
)
_SOURCE_ONLY_INTERACTION_RELATIONS = {
    "placed_on", "placed_in", "inserted_into", "inserts_into", "lands_on",
    "hidden_in_layer_of", "pressed_onto", "pressed_against", "tied_with",
    "wrapped_around", "wraps_joint_of",
    "contains",
}
_TARGET_ONLY_INTERACTION_RELATIONS = {
    "holding", "transfers_or_places", "transferred_to", "grabs_wrist_of",
}
_LOW_INFORMATION_FORM_CUES = {
    "包好", "装好", "收好", "放好", "摆好", "折好", "叠好",
}


def build_local_exclusion_receipt(batch: dict[str, Any]) -> dict[str, Any]:
    """Fail closed for nonvisual exclusions and promote explicit visible nouns.

    The Observation Agent supplies only an item plus evidence.  Local promotion
    therefore requires action/stage-direction evidence and a noun-like item;
    dialogue-only names and compiler-generated nonvisual audit rows can never
    create a visual subject.
    """

    decisions: list[dict[str, Any]] = []
    promotions: list[dict[str, Any]] = []
    for row in batch.get("exclusions", []):
        item = str(row.get("item") or "").strip()
        evidence = list(row.get("evidence") or [])
        evidence_ids = [str(value["blockId"]) for value in evidence]
        visible_evidence = [
            value for value in evidence
            if value.get("blockType") in {"action", "stage_direction"}
        ]
        typed_visual_item = bool(_PROMOTABLE_EXCLUSION_PREFIX.match(item))
        blocked = any(marker in item for marker in _NONVISUAL_EXCLUSION_MARKERS)
        # An untyped free-form exclusion is not enough to manufacture a new
        # subject. The Observation contract must identify the excluded visual
        # item class explicitly for deterministic promotion.
        surface = _PROMOTABLE_EXCLUSION_PREFIX.sub("", item).strip()
        noun_like = 1 <= len(normalize_surface(surface)) <= 32
        promote = bool(typed_visual_item and visible_evidence and noun_like and not blocked)
        decisions.append({
            "exclusionId": row["exclusionId"],
            "status": "PROMOTE" if promote else "CONFIRMED",
            "reason": (
                "本地反审计发现动作/演绎块中的明确可见本体，恢复到高召回事实账本。"
                if promote else
                "本地结构证据不足以建立新的视觉主体；保留为排除审计事实。"
            ),
            "evidenceBlockIds": evidence_ids,
        })
        if promote:
            promotions.append({
                "exclusionId": row["exclusionId"],
                "promotionKey": f"local-{row['exclusionId']}",
                "preferredSurface": surface,
                "domain": "object",
                "sourceCategory": "prop",
                "presenceMode": "direct",
                "visualFacts": [str(value.get("rawText") or "") for value in visible_evidence
                                if str(value.get("rawText") or "").strip()],
                "evidenceBlockIds": [str(value["blockId"]) for value in visible_evidence],
            })
    return {
        "schemaVersion": 1,
        "batchId": batch["batchId"],
        "decisions": decisions,
        "promotions": promotions,
        "unresolved": [],
    }


def _cue_map(appearance: dict[str, Any]) -> dict[str, list[dict[str, Any]]]:
    result: dict[str, list[dict[str, Any]]] = {}
    for cue in appearance.get("visualCues", []):
        if cue.get("formRelevant"):
            # These are completion/handling verbs, not descriptions of a new
            # manufacturable shape.  Treating “蓝片包已包好” and “蓝片小包”
            # as conflicting functional forms created duplicate assets without
            # any change event or actual visual difference.
            if (
                cue.get("dimension") == "functional_form"
                and normalize_surface(str(cue.get("statement") or ""))
                in _LOW_INFORMATION_FORM_CUES
            ):
                continue
            result.setdefault(str(cue["dimension"]), []).append(cue)
    return result


def _cue_core(value: str) -> str:
    normalized = normalize_surface(value)
    for token in ("刻着", "印着", "写着", "编号", "材质", "形制", "呈现", "显示"):
        normalized = normalized.replace(token, "")
    return re.sub(
        r"^(?:身穿|穿着|穿上|换上|戴着|戴上|披着|披上)", "", normalized,
    )


def _statements_compatible(left: str, right: str, *, dimension: str) -> bool:
    left_normal = normalize_surface(left)
    right_normal = normalize_surface(right)
    literal = (
        left_normal == right_normal
        or left_normal in right_normal
        or right_normal in left_normal
    )
    if literal:
        return True
    if dimension == "color":
        left_colors = {value for value in _COLOR_TERMS if value in left_normal}
        right_colors = {value for value in _COLOR_TERMS if value in right_normal}
        if left_colors and right_colors:
            return bool(left_colors & right_colors)
    if dimension == "functional_form":
        # "第三个小包仍为空" and the later shorthand "空包" describe the
        # same container state. Word order differs, but neither statement is a
        # structural change and missing repetition of a marking must not create
        # a duplicate production form.
        container_terms = ("包", "袋")
        if (
            "空" in left_normal and "空" in right_normal
            and any(value in left_normal for value in container_terms)
            and any(value in right_normal for value in container_terms)
        ):
            return True
    left_core = _cue_core(left)
    right_core = _cue_core(right)
    if left_core == right_core or left_core in right_core or right_core in left_core:
        return True
    return fuzz.WRatio(left_core, right_core) >= 86


def _minimal_cues(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Remove compound restatements while retaining their atomic cue rows."""

    unique: list[dict[str, Any]] = []
    for row in sorted(rows, key=lambda value: len(_cue_core(str(value["statement"])))):
        core = _cue_core(str(row["statement"]))
        if not core or any(core == _cue_core(str(value["statement"])) for value in unique):
            continue
        unique.append(row)
    return [
        row for row in unique
        if not any(
            _cue_core(str(other["statement"])) in _cue_core(str(row["statement"]))
            and _cue_core(str(other["statement"])) != _cue_core(str(row["statement"]))
            for other in unique
        )
    ]


def _dimension_compatible(
    left_rows: list[dict[str, Any]],
    right_rows: list[dict[str, Any]],
    *,
    dimension: str,
) -> bool:
    left = _minimal_cues(left_rows)
    right = _minimal_cues(right_rows)
    if not left or not right:
        return True
    matched_right: set[int] = set()
    matches = 0
    for left_row in left:
        for index, right_row in enumerate(right):
            if index in matched_right:
                continue
            if _statements_compatible(
                str(left_row["statement"]), str(right_row["statement"]),
                dimension=dimension,
            ):
                matched_right.add(index)
                matches += 1
                break
    if dimension not in _HARD_VISUAL_DIMENSIONS:
        return matches > 0
    # Sparse descriptions are allowed to match a richer description. Two
    # equally detailed states, however, cannot collapse merely because they
    # share one accessory or one generic structural cue.
    return matches / min(len(left), len(right)) >= 0.6


def _appearance_compatible(
    cluster_cues: dict[str, list[dict[str, Any]]],
    candidate_cues: dict[str, list[dict[str, Any]]],
) -> bool:
    for dimension in set(cluster_cues) & set(candidate_cues):
        if not _dimension_compatible(
            cluster_cues[dimension], candidate_cues[dimension], dimension=dimension,
        ):
            return False
    return True


def _merge_cues(
    target: dict[str, list[dict[str, Any]]],
    source: dict[str, list[dict[str, Any]]],
) -> None:
    for dimension, rows in source.items():
        existing = target.setdefault(dimension, [])
        for row in rows:
            if not any(
                normalize_surface(value["statement"]) == normalize_surface(row["statement"])
                for value in existing
            ):
                existing.append(row)


def _evidence_positions(case: dict[str, Any]) -> dict[str, tuple[int, str, int]]:
    return {
        str(row["blockId"]): (int(row.get("episode", 0)), str(row.get("sceneId", "")), int(row.get("ordinal", 0)))
        for row in case.get("evidence", [])
    }


def _first_position(ids: list[str], positions: dict[str, tuple[int, str, int]]) -> tuple[int, str, int]:
    values = [positions[value] for value in ids if value in positions]
    return min(values) if values else (10**9, "", 10**9)


def build_local_visual_receipt(case: dict[str, Any]) -> dict[str, Any]:
    visual = [
        row for row in case.get("appearances", [])
        if row.get("presenceMode") in {"direct", "clear_media"}
    ]
    nonvisual = [
        row for row in case.get("appearances", [])
        if row.get("presenceMode") in {"mentioned", "voice_only"}
    ]
    visual.sort(key=lambda row: (
        int(row.get("episode", 0)), int(row.get("orderInEpisode", 0)), str(row["appearanceId"])
    ))
    clusters: list[dict[str, Any]] = []
    for appearance in visual:
        cues = _cue_map(appearance)
        compatible = next((
            cluster for cluster in reversed(clusters)
            if (
                case.get("domain") == "place"
                and any(
                    row.get("sceneId") == appearance.get("sceneId")
                    for row in cluster["appearances"]
                )
            ) or _appearance_compatible(cluster["cues"], cues)
        ), None)
        if compatible is None:
            compatible = {"appearances": [], "cues": {}}
            clusters.append(compatible)
        compatible["appearances"].append(appearance)
        _merge_cues(compatible["cues"], cues)

    significant_events = [
        row for row in case.get("changeEvents", [])
        if row.get("changeKind") in SIGNIFICANT_FORM_CHANGE_KINDS
    ]
    positions = _evidence_positions(case)
    if not clusters:
        raise ValueError(f"Local visual case has no visual appearance: {case['caseId']}")

    event_form_index: dict[str, int] = {}
    for event in case.get("changeEvents", []):
        if event.get("changeKind") in SIGNIFICANT_FORM_CHANGE_KINDS and len(clusters) > 1:
            event_position = _first_position(event.get("evidenceBlockIds", []), positions)
            candidates = [
                (index, _first_position(
                    [block_id for row in cluster["appearances"] for block_id in row.get("evidenceBlockIds", [])],
                    positions,
                ))
                for index, cluster in enumerate(clusters)
            ]
            after = [value for value in candidates if value[1] >= event_position]
            event_form_index[event["eventId"]] = max(
                1, after[0][0] if after else len(clusters) - 1
            )
        else:
            event_form_index[event["eventId"]] = 0

    forms: list[dict[str, Any]] = []
    for index, cluster in enumerate(clusters):
        appearances = cluster["appearances"]
        event_ids = [event_id for event_id, form_index in event_form_index.items() if form_index == index]
        cue_rows = [row for rows in cluster["cues"].values() for row in rows]
        evidence_ids = sorted({
            *[block_id for row in appearances for block_id in row.get("evidenceBlockIds", [])],
            *[block_id for event in case.get("changeEvents", []) if event["eventId"] in event_ids
              for block_id in event.get("evidenceBlockIds", [])],
            *[block_id for row in cue_rows for block_id in row.get("evidenceBlockIds", [])],
        })
        visual_facts = [
            {"statement": str(row["statement"]), "evidenceBlockIds": list(row.get("evidenceBlockIds", []))}
            for row in cue_rows
        ]
        if not visual_facts:
            visual_facts = [
                {"statement": str(statement), "evidenceBlockIds": list(row.get("evidenceBlockIds", []))}
                for row in appearances for statement in row.get("visualFacts", [])
                if str(statement).strip() and row.get("evidenceBlockIds")
            ]
        if not visual_facts and event_ids:
            visual_facts = [
                {"statement": str(event["statement"]), "evidenceBlockIds": list(event.get("evidenceBlockIds", []))}
                for event in case.get("changeEvents", []) if event["eventId"] in event_ids
            ]
        if not evidence_ids:
            raise ValueError(f"Local visual form lacks evidence: {case['caseId']}#{index + 1}")
        label_hint = next((row["statement"] for row in cue_rows), None)
        forms.append({
            "formKey": f"local-form-{index + 1}",
            "label": str(label_hint or f"{case['canonicalSurface']}·形态{index + 1}"),
            "requiresSeparateProductionAsset": True,
            "appearanceIds": [row["appearanceId"] for row in appearances],
            "eventIds": event_ids,
            "visualFacts": visual_facts,
            "evidenceBlockIds": evidence_ids,
        })

    transitions = []
    for event in case.get("changeEvents", []):
        target_index = event_form_index[event["eventId"]]
        significant = event.get("changeKind") in SIGNIFICANT_FORM_CHANGE_KINDS and len(forms) > 1
        transitions.append({
            "eventId": event["eventId"],
            "fromFormKey": forms[max(0, target_index - 1)]["formKey"],
            "toFormKey": forms[target_index]["formKey"],
            "productionImpact": "new_form" if significant else "state_only",
            "evidenceBlockIds": list(event.get("evidenceBlockIds", [])),
        })
    return {
        "schemaVersion": 1,
        "caseId": case["caseId"],
        "entityId": case["entityId"],
        "primaryForm": forms[0],
        "additionalForms": forms[1:],
        "neutralAppearanceIds": [],
        "nonVisualAppearanceIds": [row["appearanceId"] for row in nonvisual],
        "transitions": transitions,
        "unresolved": [],
    }


def _route(entity: dict[str, Any]) -> tuple[str, str]:
    domain = entity.get("domain")
    categories = Counter(str(row.get("sourceCategory") or "unknown") for row in entity.get("members", []))
    if domain == "place":
        return "scene", "stable_scene_space"
    if domain == "object":
        return "prop", "independent_prop_reference"
    if categories["creature"]:
        return "creature", "nonhuman_anatomy"
    if categories["character"]:
        return "character", "specific_identity_continuity"
    if categories["extra"]:
        return "extra", "replaceable_extra_system"
    return "character", "specific_identity_continuity"


def build_local_production_receipt(batch: dict[str, Any]) -> dict[str, Any]:
    entities = {row["entityId"]: row for row in batch.get("entities", [])}
    route_by_entity = {entity_id: _route(entity) for entity_id, entity in entities.items()}
    member_targets: dict[str, str] = {}
    dependent_targets: dict[str, tuple[str, str]] = {}
    independently_interacted_objects: set[str] = set()
    predicates_by_entity: dict[str, set[str]] = {entity_id: set() for entity_id in entities}
    relations: dict[str, dict[str, Any]] = {}
    for entity in entities.values():
        for relation in entity.get("entityRelations", []):
            relation_key = str(relation.get("relationId") or "") or json.dumps(
                [relation.get("sourceEntityId"), relation.get("relation"), relation.get("targetEntityId")],
                ensure_ascii=False,
            )
            relations[relation_key] = relation
    for relation in relations.values():
        source = str(relation.get("sourceEntityId") or "")
        target = str(relation.get("targetEntityId") or "")
        predicate = str(relation.get("relation") or "")
        if source in predicates_by_entity:
            predicates_by_entity[source].add(predicate)
        if target in predicates_by_entity:
            predicates_by_entity[target].add(predicate)
        if predicate in _INDEPENDENT_INTERACTION_RELATIONS:
            if (
                predicate not in _TARGET_ONLY_INTERACTION_RELATIONS
                and source in entities
                and entities[source].get("domain") == "object"
            ):
                independently_interacted_objects.add(source)
            if (
                predicate not in _SOURCE_ONLY_INTERACTION_RELATIONS
                and target in entities
                and entities[target].get("domain") == "object"
            ):
                independently_interacted_objects.add(target)
        if predicate == "member_of" and source in entities and target in entities:
            member_targets[source] = target
        elif predicate == "wears" and target in entities and source in entities:
            if entities[target].get("domain") == "object":
                dependent_targets[target] = (source, "dependent_element")
        elif predicate in {"worn_by", "previously_worn_by"} and source in entities and target in entities:
            if entities[source].get("domain") == "object":
                dependent_targets[source] = (target, "dependent_element")
        elif predicate in _DEPENDENT_PART_RELATIONS and source in entities and target in entities:
            if entities[source].get("domain") == "object":
                dependent_targets[source] = (
                    target,
                    "scene_fixture" if entities[target].get("domain") == "place" else "dependent_element",
                )

    decisions: list[dict[str, Any]] = []
    for entity_id, entity in entities.items():
        explicit_forms = [row["formId"] for row in entity.get("forms", []) if row.get("formKind") == "explicit"]
        indexes = sorted({int(row["evidenceIndex"]) for row in entity.get("evidence", [])})
        domain = str(entity.get("domain") or "")
        source_categories = {
            str(row.get("sourceCategory") or "unknown")
            for row in entity.get("members", [])
        }
        predicates = predicates_by_entity[entity_id]
        has_scene_heading = any(row.get("blockType") == "scene_heading" for row in entity.get("evidence", []))
        independently_interacted = entity_id in independently_interacted_objects
        preliminary_reference_signal = any(
            bool(row.get("preliminaryRequiresIndependentReference"))
            for row in entity.get("appearances", [])
        )
        stable_marking_signal = any(
            cue.get("formRelevant") and cue.get("dimension") == "marking"
            for appearance in entity.get("appearances", [])
            for cue in appearance.get("visualCues", [])
        )
        target = member_targets.get(entity_id)
        dependent = dependent_targets.get(entity_id)
        if not explicit_forms:
            decision = {
                "entityId": entity_id, "include": False, "route": None,
                "productionFormIds": [], "suppressIntoEntityId": None,
                "suppressionMode": "nonvisual_only", "reasonCode": "nonvisual_presence",
                "reason": "仅有 mentioned/voice-only 或中性哨兵形态，不创建制作资产。",
                "evidenceIndexes": indexes,
            }
        elif domain == "place" and not has_scene_heading:
            decision = {
                "entityId": entity_id, "include": False, "route": None,
                "productionFormIds": [], "suppressIntoEntityId": None,
                "suppressionMode": "scene_fixture", "reasonCode": "fixed_scene_element",
                "reason": "不是场景标题确立的独立空间，作为主场景内部区域保留事实。",
                "evidenceIndexes": indexes,
            }
        elif domain == "object" and source_categories == {"scene"}:
            decision = {
                "entityId": entity_id, "include": False, "route": None,
                "productionFormIds": [], "suppressIntoEntityId": None,
                "suppressionMode": "scene_fixture", "reasonCode": "fixed_scene_element",
                "reason": "Observation 将其记录为场景固定组成；事实保留但不重复建立独立道具资产。",
                "evidenceIndexes": indexes,
            }
        elif target and target in entities and entities[target].get("forms"):
            decision = {
                "entityId": entity_id, "include": False, "route": None,
                "productionFormIds": [], "suppressIntoEntityId": target,
                "suppressionMode": "duplicate_observation", "reasonCode": "aggregate_only",
                "reason": "可见群体实例保留事实，但制作投影压入其群演体系。",
                "evidenceIndexes": indexes,
            }
        elif dependent and not independently_interacted:
            target_id, mode = dependent
            decision = {
                "entityId": entity_id, "include": False, "route": None,
                "productionFormIds": [], "suppressIntoEntityId": target_id,
                "suppressionMode": mode,
                "reasonCode": "fixed_scene_element" if mode == "scene_fixture" else "dependent_visual_element",
                "reason": "该可见实体作为主体形态或场景的依赖组成保留，不重复建立独立制作资产。",
                "evidenceIndexes": indexes,
            }
        elif domain == "object" and not (
            independently_interacted
            or preliminary_reference_signal
            or stable_marking_signal
            or len(explicit_forms) > 1
        ):
            decision = {
                "entityId": entity_id, "include": False, "route": None,
                "productionFormIds": [], "suppressIntoEntityId": None,
                "suppressionMode": "not_production_required", "reasonCode": "ordinary_object",
                "reason": "可见事实已保留，但没有独立交互、制作信号或稳定形态差异。",
                "evidenceIndexes": indexes,
            }
        else:
            route, reason_code = route_by_entity[entity_id]
            decision = {
                "entityId": entity_id, "include": True, "route": route,
                "productionFormIds": explicit_forms, "suppressIntoEntityId": None,
                "suppressionMode": None, "reasonCode": reason_code,
                "reason": "本地事实、可见形态与实体域满足确定性制作投影规则。",
                "evidenceIndexes": indexes,
            }
        decisions.append(decision)

    # A suppression target must itself be included. If a relation points to a
    # nonvisual/otherwise suppressed target, retain the source independently;
    # never lose a visible asset because of an invalid aggregate chain.
    decisions_by_id = {row["entityId"]: row for row in decisions}
    included = {row["entityId"] for row in decisions if row["include"]}
    for decision in decisions:
        target = decision["suppressIntoEntityId"]
        visited = {decision["entityId"]}
        while target is not None and target not in included and target not in visited:
            visited.add(target)
            target_decision = decisions_by_id.get(target)
            target = None if target_decision is None else target_decision["suppressIntoEntityId"]
        if target in included:
            decision["suppressIntoEntityId"] = target
            continue
        if decision["suppressIntoEntityId"] is not None:
            entity = entities[decision["entityId"]]
            explicit_forms = [row["formId"] for row in entity.get("forms", []) if row.get("formKind") == "explicit"]
            route, reason_code = route_by_entity[decision["entityId"]]
            decision.update({
                "include": True, "route": route, "productionFormIds": explicit_forms,
                "suppressIntoEntityId": None, "suppressionMode": None,
                "reasonCode": reason_code,
                "reason": "依赖目标不具备制作资格，为避免漏项回退为独立制作资产。",
            })
    return {
        "schemaVersion": 1,
        "batchId": batch["batchId"],
        "decisions": decisions,
        "unresolved": [],
    }
