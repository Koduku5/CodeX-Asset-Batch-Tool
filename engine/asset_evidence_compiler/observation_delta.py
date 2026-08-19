"""Minimal model-facing Observation contract and deterministic expansion.

The model reports observations once.  Parser-owned fields (coverage, scene,
order, long evidence IDs and production defaults) are recreated locally.
"""

from __future__ import annotations

from collections import defaultdict
from typing import Any


DELTA_SCHEMA_VERSION = 1
DELTA_CONTRACT = "observation_delta_v1"


def _ordinal_map(packet: dict[str, Any]) -> dict[int, str]:
    return {index: block_id for index, block_id in enumerate(packet["block_ids"], 1)}


def _ids(ordinals: list[int], by_ordinal: dict[int, str]) -> list[str]:
    if not ordinals or any(not isinstance(item, int) or item not in by_ordinal for item in ordinals):
        raise ValueError("delta receipt contains an invalid block ordinal")
    if len(ordinals) != len(set(ordinals)):
        raise ValueError("delta receipt repeats a block ordinal")
    return [by_ordinal[item] for item in ordinals]


def _evidenced_text(row: dict[str, Any], by_ordinal: dict[int, str]) -> dict[str, Any]:
    return {"text": row["statement"], "evidenceBlockIds": _ids(row["blockOrdinals"], by_ordinal)}


def rehydrate_delta_receipt(delta: dict[str, Any], packet: dict[str, Any]) -> dict[str, Any]:
    """Expand an observation-delta into the existing v2 ingestion receipt."""

    if delta.get("compactSchemaVersion") != DELTA_SCHEMA_VERSION:
        raise ValueError("unsupported observation delta version")
    if delta.get("contract") != DELTA_CONTRACT:
        raise ValueError("unsupported observation delta contract")
    if delta.get("packetId") != packet["packet_id"]:
        raise ValueError("observation delta packetId mismatch")
    by_ordinal = _ordinal_map(packet)
    references: dict[str, set[int]] = defaultdict(set)
    subjects: list[dict[str, Any]] = []
    presences: list[dict[str, Any]] = []
    subject_keys: set[str] = set()
    for observation in delta["observations"]:
        subject_key = observation["subjectKey"]
        if subject_key in subject_keys:
            raise ValueError(f"duplicate delta subject key: {subject_key}")
        subject_keys.add(subject_key)
        aliases = []
        for alias in observation["aliases"]:
            aliases.append({"text": alias["text"], "evidenceBlockIds": _ids(alias["blockOrdinals"], by_ordinal)})
            references[subject_key].update(alias["blockOrdinals"])
        anchors = []
        for anchor in observation["identityAnchors"]:
            anchors.append(_evidenced_text(anchor, by_ordinal))
            references[subject_key].update(anchor["blockOrdinals"])
        for ordinal in observation["mentionBlockOrdinals"]:
            _ids([ordinal], by_ordinal)
            references[subject_key].add(ordinal)
        subjects.append({
            "subjectKey": subject_key,
            "domain": observation["domain"],
            "preferredSurface": observation["preferredSurface"],
            "aliases": aliases,
            "sourceCategory": observation["sourceCategory"],
            "identityAnchors": anchors,
            "evidenceBlockIds": [],
        })
        for index, appearance in enumerate(observation["appearances"], 1):
            evidence_ids = _ids(appearance["blockOrdinals"], by_ordinal)
            references[subject_key].update(appearance["blockOrdinals"])
            visual_facts = []
            for fact in appearance["visualFacts"]:
                visual_facts.append({
                    "dimension": fact["dimension"], "statement": fact["statement"],
                    "evidenceBlockIds": _ids(fact["blockOrdinals"], by_ordinal),
                })
                references[subject_key].update(fact["blockOrdinals"])
            first_ordinal = min(appearance["blockOrdinals"])
            scene_id = by_ordinal[first_ordinal].rsplit("-B", 1)[0]
            presences.append({
                "presenceKey": f"{subject_key}:p{index}",
                "subjectKey": subject_key,
                "sceneId": scene_id,
                "orderInPacket": first_ordinal,
                "presenceMode": appearance["presenceMode"],
                "requiresIndependentReference": False,
                "productionReason": None,
                "visualFacts": visual_facts,
                "evidenceBlockIds": evidence_ids,
            })
    facts = []
    for fact in delta["facts"]:
        subject_key = fact["subjectKey"]
        if subject_key is not None:
            references[subject_key].update(fact["blockOrdinals"])
        facts.append({
            "factKey": fact["factKey"], "kind": fact["kind"], "subjectKey": subject_key,
            "predicate": fact["predicate"], "statement": fact["statement"],
            "evidenceBlockIds": _ids(fact["blockOrdinals"], by_ordinal),
        })
    relations = []
    for relation in delta["relations"]:
        for subject_key in (relation["sourceSubjectKey"], relation["targetSubjectKey"]):
            references[subject_key].update(relation["blockOrdinals"])
        relations.append({
            "relationKey": relation["relationKey"],
            "sourceSubjectKey": relation["sourceSubjectKey"], "predicate": relation["predicate"],
            "targetSubjectKey": relation["targetSubjectKey"], "statement": relation["statement"],
            "evidenceBlockIds": _ids(relation["blockOrdinals"], by_ordinal),
        })
    events = []
    for event in delta["changeEvents"]:
        references[event["subjectKey"]].update(event["blockOrdinals"])
        events.append({
            "eventKey": event["eventKey"], "subjectKey": event["subjectKey"],
            "changeKind": event["changeKind"], "statement": event["statement"],
            "evidenceBlockIds": _ids(event["blockOrdinals"], by_ordinal),
        })
    for subject in subjects:
        evidence = sorted(references[subject["subjectKey"]])
        if not evidence:
            raise ValueError(f"delta subject lacks supporting block: {subject['subjectKey']}")
        subject["evidenceBlockIds"] = _ids(evidence, by_ordinal)
    unresolved = set(delta["unresolvedBlockOrdinals"])
    if any(not isinstance(item, int) or item not in by_ordinal for item in unresolved):
        raise ValueError("delta receipt contains an invalid unresolved block ordinal")
    return {
        "schemaVersion": 2, "observationMode": "evidence_observation",
        "packetId": packet["packet_id"], "subjects": subjects, "presences": presences,
        "facts": facts, "relations": relations, "changeEvents": events,
        "exclusions": [{
            "item": row["item"], "reason": row["reason"],
            "evidenceBlockIds": _ids(row["blockOrdinals"], by_ordinal),
        } for row in delta["exclusions"]],
        "coverage": [{
            "blockId": block_id,
            "status": "unresolved" if ordinal in unresolved else "processed",
            "note": None,
        } for ordinal, block_id in by_ordinal.items()],
    }
