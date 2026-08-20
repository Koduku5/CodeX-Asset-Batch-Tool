from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from jsonschema import Draft202012Validator


@dataclass(frozen=True, slots=True)
class ReceiptValidationReport:
    packet_id: str
    subject_count: int
    presence_count: int
    fact_count: int
    relation_count: int
    change_event_count: int
    exclusion_count: int
    block_count: int
    unresolved_block_count: int


def _duplicates(values: list[str]) -> list[str]:
    seen: set[str] = set()
    duplicate: set[str] = set()
    for value in values:
        if value in seen:
            duplicate.add(value)
        seen.add(value)
    return sorted(duplicate)


def _all_evidence_id_lists(value: Any, path: str = "$") -> list[tuple[str, list[str]]]:
    result: list[tuple[str, list[str]]] = []
    if isinstance(value, dict):
        for key, child in value.items():
            child_path = f"{path}.{key}"
            if key == "evidenceBlockIds" and isinstance(child, list):
                result.append((child_path, child))
            result.extend(_all_evidence_id_lists(child, child_path))
    elif isinstance(value, list):
        for index, child in enumerate(value):
            result.extend(_all_evidence_id_lists(child, f"{path}[{index}]"))
    return result


def validate_observation_receipt(
    receipt: dict[str, Any],
    packet: dict[str, Any],
) -> ReceiptValidationReport:
    schema = json.loads(
        Path(__file__).with_name("observation-expanded-receipt.schema.json").read_text(
            encoding="utf-8"
        )
    )
    Draft202012Validator(schema).validate(receipt)
    packet_id = str(packet["packet_id"])
    if receipt["packetId"] != packet_id:
        raise ValueError(f"packetId mismatch: {receipt['packetId']} != {packet_id}")

    allowed_blocks = set(packet["block_ids"])
    allowed_scenes = set(packet["scene_ids"])
    coverage_ids = [row["blockId"] for row in receipt["coverage"]]
    duplicate_coverage = _duplicates(coverage_ids)
    if duplicate_coverage:
        raise ValueError(f"duplicate coverage block IDs: {duplicate_coverage}")
    missing_coverage = sorted(allowed_blocks - set(coverage_ids))
    unknown_coverage = sorted(set(coverage_ids) - allowed_blocks)
    if missing_coverage or unknown_coverage:
        raise ValueError(
            f"coverage mismatch; missing={missing_coverage}, unknown={unknown_coverage}"
        )

    for path, evidence_ids in _all_evidence_id_lists(receipt):
        unknown = sorted(set(evidence_ids) - allowed_blocks)
        if unknown:
            raise ValueError(f"{path} contains unknown evidence IDs: {unknown}")
        duplicate = _duplicates(evidence_ids)
        if duplicate:
            raise ValueError(f"{path} contains duplicate evidence IDs: {duplicate}")

    subject_keys = [row["subjectKey"] for row in receipt["subjects"]]
    duplicate_subjects = _duplicates(subject_keys)
    if duplicate_subjects:
        raise ValueError(f"duplicate subject keys: {duplicate_subjects}")
    subject_key_set = set(subject_keys)

    key_specs = [
        ("presences", "presenceKey"),
        ("facts", "factKey"),
        ("relations", "relationKey"),
        ("changeEvents", "eventKey"),
    ]
    for collection_name, key_name in key_specs:
        duplicates = _duplicates([row[key_name] for row in receipt[collection_name]])
        if duplicates:
            raise ValueError(f"duplicate {collection_name} keys: {duplicates}")

    for index, presence in enumerate(receipt["presences"]):
        if presence["subjectKey"] not in subject_key_set:
            raise ValueError(f"presences[{index}] references unknown subject")
        if presence["sceneId"] not in allowed_scenes:
            raise ValueError(f"presences[{index}] references unknown scene")
        evidence_scenes = {
            block_id.rsplit("-B", 1)[0]
            for block_id in presence["evidenceBlockIds"]
        }
        if evidence_scenes != {presence["sceneId"]}:
            raise ValueError(
                f"presences[{index}] evidence crosses or contradicts its scene"
            )
        for fact_index, visual_fact in enumerate(presence["visualFacts"]):
            visual_scenes = {
                block_id.rsplit("-B", 1)[0]
                for block_id in visual_fact["evidenceBlockIds"]
            }
            if visual_scenes != {presence["sceneId"]}:
                raise ValueError(
                    f"presences[{index}].visualFacts[{fact_index}] contradicts its scene"
                )
        if presence["presenceMode"] in {"voice_only", "mentioned"} and presence[
            "requiresIndependentReference"
        ]:
            raise ValueError(
                f"presences[{index}] cannot produce an asset from {presence['presenceMode']}"
            )
        if presence["requiresIndependentReference"] and not str(
            presence["productionReason"] or ""
        ).strip():
            raise ValueError(f"presences[{index}] requires a production reason")

    for index, fact in enumerate(receipt["facts"]):
        if fact["subjectKey"] is not None and fact["subjectKey"] not in subject_key_set:
            raise ValueError(f"facts[{index}] references unknown subject")
    for index, relation in enumerate(receipt["relations"]):
        if relation["sourceSubjectKey"] not in subject_key_set:
            raise ValueError(f"relations[{index}] has unknown source")
        if relation["targetSubjectKey"] not in subject_key_set:
            raise ValueError(f"relations[{index}] has unknown target")
    for index, event in enumerate(receipt["changeEvents"]):
        if event["subjectKey"] not in subject_key_set:
            raise ValueError(f"changeEvents[{index}] references unknown subject")

    return ReceiptValidationReport(
        packet_id=packet_id,
        subject_count=len(receipt["subjects"]),
        presence_count=len(receipt["presences"]),
        fact_count=len(receipt["facts"]),
        relation_count=len(receipt["relations"]),
        change_event_count=len(receipt["changeEvents"]),
        exclusion_count=len(receipt["exclusions"]),
        block_count=len(coverage_ids),
        unresolved_block_count=sum(
            1 for row in receipt["coverage"] if row["status"] == "unresolved"
        ),
    )


def validate_receipt_files(
    receipt_path: str | Path,
    packet_path: str | Path,
) -> ReceiptValidationReport:
    receipt = json.loads(Path(receipt_path).read_text(encoding="utf-8"))
    packet = json.loads(Path(packet_path).read_text(encoding="utf-8"))
    return validate_observation_receipt(receipt, packet)
