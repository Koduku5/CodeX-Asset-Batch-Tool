"""Compact v2 Observation wire contract.

The model emits only semantic atoms and short visual cues.  Stable screenplay
text, evidence IDs, explanatory statements and audit wording are rebuilt from
the packet before the existing v2 receipt validator and store see the data.
"""

from __future__ import annotations

import re
from collections import defaultdict
from typing import Any


DELTA_V2_SCHEMA_VERSION = 2
DELTA_V2_CONTRACT = "observation_delta_v2"
_PACKET_LINE = re.compile(r"^\[([^\]]+)](.*)$")


def _block_maps(packet: dict[str, Any]) -> tuple[dict[int, str], dict[int, str]]:
    by_ordinal = {index: block_id for index, block_id in enumerate(packet["block_ids"], 1)}
    text_by_ordinal: dict[int, str] = {}
    for line in packet["text"].splitlines():
        match = _PACKET_LINE.match(line)
        if not match:
            raise ValueError("malformed packet text")
        block_id, text = match.groups()
        ordinal = next((key for key, value in by_ordinal.items() if value == block_id), None)
        if ordinal is None:
            raise ValueError("packet text contains an unknown block")
        text_by_ordinal[ordinal] = text
    return by_ordinal, text_by_ordinal


def _ids(ordinals: list[int], by_ordinal: dict[int, str]) -> list[str]:
    if not ordinals or len(ordinals) != len(set(ordinals)):
        raise ValueError("wire receipt needs distinct nonempty block ordinals")
    if any(not isinstance(value, int) or value not in by_ordinal for value in ordinals):
        raise ValueError("wire receipt contains an invalid block ordinal")
    return [by_ordinal[value] for value in ordinals]


def _source_text(ordinals: list[int], text_by_ordinal: dict[int, str]) -> str:
    return " ".join(text_by_ordinal[value] for value in ordinals).strip()


def rehydrate_delta_v2_receipt(wire: dict[str, Any], packet: dict[str, Any]) -> dict[str, Any]:
    if wire.get("v") != DELTA_V2_SCHEMA_VERSION or wire.get("k") != DELTA_V2_CONTRACT:
        raise ValueError("unsupported observation delta v2 receipt")
    if wire.get("p") != packet["packet_id"]:
        raise ValueError("observation delta v2 packetId mismatch")
    by_ordinal, text_by_ordinal = _block_maps(packet)
    references: dict[str, set[int]] = defaultdict(set)
    subjects: list[dict[str, Any]] = []
    presences: list[dict[str, Any]] = []
    subject_keys: set[str] = set()
    for observation in wire["o"]:
        subject_key = observation["k"]
        if subject_key in subject_keys:
            raise ValueError(f"duplicate wire subject key: {subject_key}")
        subject_keys.add(subject_key)
        aliases = []
        for alias in observation["a"]:
            aliases.append({"text": alias["t"], "evidenceBlockIds": _ids(alias["b"], by_ordinal)})
            references[subject_key].update(alias["b"])
        anchors = []
        for anchor in observation["i"]:
            anchors.append({"text": anchor["q"], "evidenceBlockIds": _ids(anchor["b"], by_ordinal)})
            references[subject_key].update(anchor["b"])
        for ordinal in observation["m"]:
            _ids([ordinal], by_ordinal)
            references[subject_key].add(ordinal)
        subjects.append({
            "subjectKey": subject_key, "domain": observation["d"],
            "preferredSurface": observation["n"], "aliases": aliases,
            "sourceCategory": observation["c"], "identityAnchors": anchors,
            "evidenceBlockIds": [],
        })
        for index, appearance in enumerate(observation["p"], 1):
            evidence_ids = _ids(appearance["b"], by_ordinal)
            references[subject_key].update(appearance["b"])
            visual_facts = []
            for cue in appearance["q"]:
                visual_facts.append({
                    "dimension": cue["d"], "statement": cue["q"],
                    "evidenceBlockIds": _ids(cue["b"], by_ordinal),
                })
                references[subject_key].update(cue["b"])
            first_ordinal = min(appearance["b"])
            presences.append({
                "presenceKey": f"{subject_key}:p{index}", "subjectKey": subject_key,
                "sceneId": by_ordinal[first_ordinal].rsplit("-B", 1)[0],
                "orderInPacket": first_ordinal, "presenceMode": appearance["m"],
                "requiresIndependentReference": False, "productionReason": None,
                "visualFacts": visual_facts, "evidenceBlockIds": evidence_ids,
            })
    facts = []
    for fact in wire["f"]:
        if fact["s"] is not None:
            references[fact["s"]].update(fact["b"])
        facts.append({
            "factKey": fact["k"], "kind": fact["t"], "subjectKey": fact["s"],
            "predicate": fact["p"],
            "statement": f"{fact['p']}：{_source_text(fact['b'], text_by_ordinal)}",
            "evidenceBlockIds": _ids(fact["b"], by_ordinal),
        })
    relations = []
    for relation in wire["r"]:
        references[relation["s"]].update(relation["b"])
        references[relation["t"]].update(relation["b"])
        relations.append({
            "relationKey": relation["k"], "sourceSubjectKey": relation["s"],
            "predicate": relation["p"], "targetSubjectKey": relation["t"],
            "statement": (
                f"{relation['p']}：{_source_text(relation['b'], text_by_ordinal)}"
            ),
            "evidenceBlockIds": _ids(relation["b"], by_ordinal),
        })
    events = []
    for event in wire["e"]:
        references[event["s"]].update(event["b"])
        events.append({
            "eventKey": event["k"], "subjectKey": event["s"], "changeKind": event["c"],
            "statement": f"{event['c']}：{_source_text(event['b'], text_by_ordinal)}",
            "evidenceBlockIds": _ids(event["b"], by_ordinal),
        })
    for subject in subjects:
        ordinals = sorted(references[subject["subjectKey"]])
        if not ordinals:
            raise ValueError(f"wire subject lacks supporting block: {subject['subjectKey']}")
        subject["evidenceBlockIds"] = _ids(ordinals, by_ordinal)
    unresolved = set(wire["u"])
    if any(not isinstance(value, int) or value not in by_ordinal for value in unresolved):
        raise ValueError("wire receipt contains an invalid unresolved block ordinal")
    return {
        "schemaVersion": 2, "observationMode": "evidence_observation",
        "packetId": packet["packet_id"], "subjects": subjects, "presences": presences,
        "facts": facts, "relations": relations, "changeEvents": events,
        "exclusions": [{
            "item": row["i"], "reason": "仅作为非视觉审计项；证据见原文。",
            "evidenceBlockIds": _ids(row["b"], by_ordinal),
        } for row in wire["x"]],
        "coverage": [{
            "blockId": block_id, "status": "unresolved" if ordinal in unresolved else "processed",
            "note": None,
        } for ordinal, block_id in by_ordinal.items()],
    }
