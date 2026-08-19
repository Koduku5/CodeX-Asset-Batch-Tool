from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from jsonschema import Draft202012Validator


@dataclass(frozen=True, slots=True)
class VisualFormValidationReport:
    case_id: str
    entity_id: str
    form_count: int
    production_form_count: int
    visual_appearance_count: int
    neutral_appearance_count: int
    nonvisual_appearance_count: int
    transition_count: int
    unresolved_count: int


def visual_forms(receipt: dict[str, Any]) -> list[dict[str, Any]]:
    """Return the mandatory primary form followed by optional forms.

    The wire contract deliberately avoids an optional/empty ``forms`` array:
    the SDK must construct one complete primary form whenever a visual case is
    sent to an Agent.
    """

    return [receipt["primaryForm"], *receipt["additionalForms"]]


def validate_visual_form_receipt(
    receipt: dict[str, Any],
    case: dict[str, Any],
) -> VisualFormValidationReport:
    schema = json.loads(
        Path(__file__).with_name("visual-form-receipt.schema.json").read_text(encoding="utf-8")
    )
    Draft202012Validator(schema).validate(receipt)
    if receipt["caseId"] != case["caseId"] or receipt["entityId"] != case["entityId"]:
        raise ValueError("Visual form case/entity mismatch")

    visual_ids = {
        row["appearanceId"]
        for row in case["appearances"]
        if row["presenceMode"] in {"direct", "clear_media"}
    }
    nonvisual_ids = {
        row["appearanceId"]
        for row in case["appearances"]
        if row["presenceMode"] in {"mentioned", "voice_only"}
    }
    allowed_appearance_ids = visual_ids | nonvisual_ids
    if set(receipt["nonVisualAppearanceIds"]) != nonvisual_ids:
        raise ValueError("nonVisualAppearanceIds do not exactly cover mention/voice appearances")
    forms = visual_forms(receipt)
    form_keys = [form["formKey"] for form in forms]
    if len(form_keys) != len(set(form_keys)):
        raise ValueError("Duplicate visual form keys")
    form_key_set = set(form_keys)
    form_appearance_ids = [
        appearance_id
        for form in forms
        for appearance_id in form["appearanceIds"]
    ]
    unknown_appearances = set(form_appearance_ids) - visual_ids
    if unknown_appearances:
        raise ValueError(f"Forms contain nonvisual/unknown appearances: {sorted(unknown_appearances)}")
    neutral_ids = set(receipt["neutralAppearanceIds"])
    if neutral_ids - visual_ids:
        raise ValueError("neutralAppearanceIds contain nonvisual/unknown appearances")
    if neutral_ids & set(form_appearance_ids):
        raise ValueError("An appearance cannot be both neutral and assigned to a form")
    if set(form_appearance_ids) | neutral_ids != visual_ids:
        raise ValueError("Visual appearances are not completely covered")

    allowed_event_ids = {row["eventId"] for row in case["changeEvents"]}
    transition_event_ids = [row["eventId"] for row in receipt["transitions"]]
    if len(transition_event_ids) != len(set(transition_event_ids)):
        raise ValueError("A change event has multiple transition decisions")
    if set(transition_event_ids) != allowed_event_ids:
        raise ValueError("Transitions do not exactly cover all change events")
    for form in forms:
        if set(form["eventIds"]) - allowed_event_ids:
            raise ValueError(f"Form {form['formKey']} contains unknown events")
        if not form["appearanceIds"] and not form["eventIds"]:
            raise ValueError(f"Form {form['formKey']} has no appearance or event support")
    for transition in receipt["transitions"]:
        for key_name in ["fromFormKey", "toFormKey"]:
            key = transition[key_name]
            if key is not None and key not in form_key_set:
                raise ValueError(f"Transition contains unknown {key_name}: {key}")
        if transition["productionImpact"] == "new_form":
            if transition["toFormKey"] is None:
                raise ValueError("new_form transition requires toFormKey")
            if transition["fromFormKey"] == transition["toFormKey"]:
                raise ValueError("new_form transition must change form")
        if transition["productionImpact"] == "same_form" and (
            transition["fromFormKey"] is not None
            and transition["toFormKey"] is not None
            and transition["fromFormKey"] != transition["toFormKey"]
        ):
            raise ValueError("same_form transition cannot connect different forms")

    allowed_evidence = {row["blockId"] for row in case["evidence"]}
    for form in forms:
        evidence_collections = [form["evidenceBlockIds"]] + [
            fact["evidenceBlockIds"] for fact in form["visualFacts"]
        ]
        for evidence_ids in evidence_collections:
            unknown = set(evidence_ids) - allowed_evidence
            if unknown:
                raise ValueError(f"Form contains unknown evidence: {sorted(unknown)}")
    for collection in [receipt["transitions"], receipt["unresolved"]]:
        for row in collection:
            unknown = set(row["evidenceBlockIds"]) - allowed_evidence
            if unknown:
                raise ValueError(f"Decision contains unknown evidence: {sorted(unknown)}")
    if set(form_appearance_ids) - allowed_appearance_ids:
        raise ValueError("Unknown form appearance IDs")

    return VisualFormValidationReport(
        case_id=case["caseId"],
        entity_id=case["entityId"],
        form_count=len(forms),
        production_form_count=sum(
            1 for form in forms if form["requiresSeparateProductionAsset"]
        ),
        visual_appearance_count=len(visual_ids),
        neutral_appearance_count=len(neutral_ids),
        nonvisual_appearance_count=len(nonvisual_ids),
        transition_count=len(receipt["transitions"]),
        unresolved_count=len(receipt["unresolved"]),
    )
