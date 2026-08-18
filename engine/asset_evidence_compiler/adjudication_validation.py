from __future__ import annotations

import json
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
