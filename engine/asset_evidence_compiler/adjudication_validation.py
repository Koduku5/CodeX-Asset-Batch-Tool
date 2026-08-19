from __future__ import annotations

import json
import re
from copy import deepcopy
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from jsonschema import Draft202012Validator


@dataclass(frozen=True, slots=True)
class AdjudicationValidationReport:
    component_id: str
    member_count: int
    entity_group_count: int
    related_link_count: int
    unresolved_pair_count: int


_IDENTITY_NOISE_CHARACTERS = frozenset("的一只件张个把上下中内外")
_COLOR_SHORTHANDS = ("红", "橙", "黄", "绿", "青", "蓝", "紫", "黑", "白", "灰", "棕", "褐", "金", "银")


def _is_colored_lens_fragment_shorthand(left: str, right: str) -> bool:
    for long_value, short_value in ((left, right), (right, left)):
        for color in _COLOR_SHORTHANDS:
            if (
                (f"{color}色镜片碎片" in long_value or f"{color}镜片碎片" in long_value)
                and short_value in {f"{color}片", f"{color}色片"}
            ):
                return True
    return False


def preserve_continuity_ambiguities(
    receipt: dict[str, Any],
    component: dict[str, Any],
) -> dict[str, Any]:
    """Keep high-risk physical-object continuity edges reviewable.

    An Agent partition is useful positive evidence for SAME, but a bare split is
    not positive evidence for DIFFERENT.  For adjacent-episode object mentions
    with shared relation context and substantial lexical overlap, silently
    turning an AMBIGUOUS edge into DIFFERENT caused run-to-run asset duplication.
    Such an edge remains HUMAN unless a hard CANNOT_LINK exists.
    """

    effective = deepcopy(receipt)
    group_by_member = {
        member_id: group["groupKey"]
        for group in effective.get("entityGroups", [])
        for member_id in group.get("memberIds", [])
    }
    cannot_pairs = {
        frozenset((row["leftId"], row["rightId"]))
        for row in component.get("hardConstraints", [])
        if row.get("kind") == "CANNOT_LINK"
    }
    members = {row["subjectId"]: row for row in component.get("members", [])}
    existing = {
        frozenset((row["leftId"], row["rightId"]))
        for row in effective.get("unresolvedPairs", [])
    }
    for edge in component.get("scoredEdges", []):
        left_id = edge.get("leftId")
        right_id = edge.get("rightId")
        pair = frozenset((left_id, right_id))
        features = edge.get("features") if isinstance(edge.get("features"), dict) else {}
        base_rejection = (
            edge.get("terminalState") != "AMBIGUOUS"
            or left_id not in group_by_member
            or right_id not in group_by_member
            or group_by_member[left_id] == group_by_member[right_id]
            or pair in cannot_pairs
            or pair in existing
            or features.get("domain") != "object"
        )
        if base_rejection:
            continue
        left_surface = str(features.get("normalized_surface_left") or "")
        right_surface = str(features.get("normalized_surface_right") or "")
        left_chars = set(re.findall(r"[\u3400-\u9fff]", left_surface)) - _IDENTITY_NOISE_CHARACTERS
        right_chars = set(re.findall(r"[\u3400-\u9fff]", right_surface)) - _IDENTITY_NOISE_CHARACTERS
        lens_shorthand = _is_colored_lens_fragment_shorthand(left_surface, right_surface)
        adjacent_continuity = (
            int(features.get("episode_distance", 999)) == 1
            and int(features.get("relation_anchor_overlap", 0)) >= 1
            and float(features.get("rapidfuzz_partial_ratio", 0)) >= 0.6
            and len(left_chars & right_chars) >= 3
        )
        if not lens_shorthand and not adjacent_continuity:
            continue
        evidence = sorted({
            block_id
            for member_id in (left_id, right_id)
            for row in members.get(member_id, {}).get("evidence", [])
            for block_id in [row.get("blockId")]
            if isinstance(block_id, str) and block_id
        })
        effective.setdefault("unresolvedPairs", []).append({
            "leftId": left_id,
            "rightId": right_id,
            "relation": (
                "physical_fragment_shorthand_requires_confirmation"
                if lens_shorthand else "physical_continuity_requires_confirmation"
            ),
            "evidenceBlockIds": evidence,
        })
        existing.add(pair)
    return effective


def validate_adjudication_receipt(
    receipt: dict[str, Any],
    component: dict[str, Any],
) -> AdjudicationValidationReport:
    schema = json.loads(
        Path(__file__).with_name("adjudication-receipt.schema.json").read_text(encoding="utf-8")
    )
    Draft202012Validator(schema).validate(receipt)
    if receipt["componentId"] != component["componentId"]:
        raise ValueError("componentId mismatch")
    allowed_members = set(component["memberIds"])
    covered = [
        member_id
        for group in receipt["entityGroups"]
        for member_id in group["memberIds"]
    ]
    if len(covered) != len(set(covered)):
        raise ValueError("entityGroups contain duplicate member IDs")
    if set(covered) != allowed_members:
        raise ValueError(
            f"entityGroups do not partition members; missing={sorted(allowed_members - set(covered))}, "
            f"unknown={sorted(set(covered) - allowed_members)}"
        )
    group_keys = [group["groupKey"] for group in receipt["entityGroups"]]
    if len(group_keys) != len(set(group_keys)):
        raise ValueError("duplicate entity group keys")
    group_by_member = {
        member_id: group["groupKey"]
        for group in receipt["entityGroups"]
        for member_id in group["memberIds"]
    }
    for constraint in component["hardConstraints"]:
        if constraint["kind"] == "CANNOT_LINK" and (
            group_by_member[constraint["leftId"]]
            == group_by_member[constraint["rightId"]]
        ):
            raise ValueError(
                f"CANNOT_LINK violated: {constraint['leftId']} / {constraint['rightId']}"
            )
    allowed_evidence = {
        evidence["blockId"]
        for member in component["members"]
        for evidence in member["evidence"]
    }
    allowed_evidence.update(
        evidence["blockId"]
        for evidence in component.get("retrievedEvidence", [])
    )
    for collection_name in ["entityGroups", "relatedLinks", "unresolvedPairs"]:
        for index, item in enumerate(receipt[collection_name]):
            unknown_evidence = set(item["evidenceBlockIds"]) - allowed_evidence
            if unknown_evidence:
                raise ValueError(
                    f"{collection_name}[{index}] has unknown evidence: {sorted(unknown_evidence)}"
                )
            if collection_name != "entityGroups":
                if item["leftId"] not in allowed_members or item["rightId"] not in allowed_members:
                    raise ValueError(f"{collection_name}[{index}] has unknown members")
                if item["leftId"] == item["rightId"]:
                    raise ValueError(f"{collection_name}[{index}] is a self link")
                if collection_name == "relatedLinks" and (
                    group_by_member[item["leftId"]] == group_by_member[item["rightId"]]
                ):
                    raise ValueError("relatedLinks must connect different entity groups")
    return AdjudicationValidationReport(
        component_id=component["componentId"],
        member_count=len(allowed_members),
        entity_group_count=len(receipt["entityGroups"]),
        related_link_count=len(receipt["relatedLinks"]),
        unresolved_pair_count=len(receipt["unresolvedPairs"]),
    )


__all__ = [
    "AdjudicationValidationReport",
    "preserve_continuity_ambiguities",
    "validate_adjudication_receipt",
]
