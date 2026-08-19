"""Compact v2 Observation wire contract.

The model emits only semantic atoms and short visual cues.  Stable screenplay
text, evidence IDs, explanatory statements and audit wording are rebuilt from
the packet before the existing v2 receipt validator and store see the data.
"""

from __future__ import annotations

import json
import re
from collections import defaultdict
from copy import deepcopy
from pathlib import Path
from typing import Any

from .observation_input import (
    build_deterministic_ledger,
    validate_appearance_evidence,
)


DELTA_V2_SCHEMA_VERSION = 2
DELTA_V2_CONTRACT = "observation_delta_v2"
FORM_RELEVANT_CUE_DIMENSIONS = frozenset({
    "body", "wardrobe", "marking", "stable_state", "silhouette", "material",
    "color", "structure", "wear_configuration", "functional_form", "layout",
    "fixed_structure", "permanent_dressing", "structural_state",
})
_PACKET_LINE = re.compile(r"^\[([^\]]+)](.*)$")
_CONTEXTUAL_ALIAS_PATTERNS = (
    re.compile(r"(?:都|谁都|任何人|所有人).{0,12}(?:可以)?叫(?:这个|这名|这称呼)"),
    re.compile(r"(?:临时|今晚|当晚).{0,8}(?:称呼|名字|代号)"),
)


def observation_delta_v2_schema(packet: object) -> dict[str, Any]:
    """Build the packet-bound, least-privilege Observation output schema.

    Deterministic seed keys are exposed only as references.  The only mutable
    operation on them is an enrichment, and only actor seeds whose local
    category is unknown may receive a semantic category classification.
    """

    schema = deepcopy(json.loads(
        Path(__file__).with_name("observation-delta-v2-receipt.schema.json")
        .read_text(encoding="utf-8")
    ))
    ledger = build_deterministic_ledger(packet)
    seeds = ledger["seeds"]
    seed_keys = [seed["key"] for seed in seeds]
    classifiable_keys = [
        seed["key"] for seed in seeds
        if seed["domain"] == "actor" and seed["sourceCategory"] == "unknown"
    ]
    schema["$defs"]["seedEnhancement"]["properties"]["k"] = {
        "type": "string", "enum": seed_keys or ["__no_seed__"],
    }
    schema["$defs"]["seedClassification"]["properties"]["k"] = {
        "type": "string", "enum": classifiable_keys or ["__no_unknown_seed__"],
    }
    return schema


def _block_maps(packet: dict[str, Any]) -> tuple[dict[int, str], dict[int, str]]:
    by_ordinal = {index: block_id for index, block_id in enumerate(packet["block_ids"], 1)}
    ordinal_by_id = {block_id: index for index, block_id in by_ordinal.items()}
    if len(ordinal_by_id) != len(by_ordinal):
        raise ValueError("packet contains duplicate block IDs")
    text_by_ordinal: dict[int, str] = {}
    for line in packet["text"].splitlines():
        match = _PACKET_LINE.match(line)
        if not match:
            raise ValueError("malformed packet text")
        block_id, text = match.groups()
        ordinal = ordinal_by_id.get(block_id)
        if ordinal is None:
            raise ValueError("packet text contains an unknown block")
        if ordinal in text_by_ordinal:
            raise ValueError("packet text repeats a block")
        text_by_ordinal[ordinal] = text
    if set(text_by_ordinal) != set(by_ordinal):
        raise ValueError("packet text is missing a block")
    return by_ordinal, text_by_ordinal


def _ids(ordinals: list[int], by_ordinal: dict[int, str]) -> list[str]:
    if not ordinals or len(ordinals) != len(set(ordinals)):
        raise ValueError("wire receipt needs distinct nonempty block ordinals")
    if any(not isinstance(value, int) or value not in by_ordinal for value in ordinals):
        raise ValueError("wire receipt contains an invalid block ordinal")
    return [by_ordinal[value] for value in ordinals]


def _source_text(ordinals: list[int], text_by_ordinal: dict[int, str]) -> str:
    return " ".join(text_by_ordinal[value] for value in ordinals).strip()


def _contextual_alias_reason(
    alias_text: str,
    ordinals: list[int],
    text_by_ordinal: dict[int, str],
    packet: dict[str, Any],
) -> str | None:
    blocks = list(packet.get("block_metadata") or [])
    evidence_scene = {
        blocks[value - 1].get("scene_id")
        for value in ordinals
        if 1 <= value <= len(blocks)
    }
    start = min(ordinals)
    stop = min(len(text_by_ordinal), max(ordinals) + 2)
    context_ordinals = [
        value for value in range(start, stop + 1)
        if not blocks
        or blocks[value - 1].get("scene_id") in evidence_scene
    ]
    context = _source_text(context_ordinals, text_by_ordinal)
    if any(pattern.search(context) for pattern in _CONTEXTUAL_ALIAS_PATTERNS):
        return (
            f"“{alias_text}”在原文中被明确限定为语境化/共用称呼，"
            "不能作为稳定同一实体别名。"
        )
    return None


def rehydrate_delta_v2_receipt(wire: dict[str, Any], packet: dict[str, Any]) -> dict[str, Any]:
    if wire.get("v") != DELTA_V2_SCHEMA_VERSION or wire.get("k") != DELTA_V2_CONTRACT:
        raise ValueError("unsupported observation delta v2 receipt")
    if wire.get("p") != packet["packet_id"]:
        raise ValueError("observation delta v2 packetId mismatch")
    by_ordinal, text_by_ordinal = _block_maps(packet)
    references: dict[str, set[int]] = defaultdict(set)
    subjects_by_key: dict[str, dict[str, Any]] = {}
    presences: list[dict[str, Any]] = []
    presence_counts: dict[str, int] = defaultdict(int)
    local_exclusions: list[dict[str, Any]] = []
    ledger = build_deterministic_ledger(packet)
    seeds = ledger["seeds"]
    seed_by_key = {seed["key"]: seed for seed in seeds}
    for seed in seeds:
        subject_key = seed["key"]
        subjects_by_key[subject_key] = {
            "subjectKey": subject_key,
            "domain": seed["domain"],
            "preferredSurface": seed["name"],
            "aliases": [],
            "sourceCategory": seed["sourceCategory"],
            "identityAnchors": [],
            "evidenceBlockIds": [],
        }
        for ordinal in seed["evidenceOrdinals"]:
            _ids([ordinal], by_ordinal)
            references[subject_key].add(ordinal)

    def semantic_additions(
        row: dict[str, Any],
        *,
        subject_key: str,
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        aliases = []
        for alias in row["a"]:
            alias_ids = _ids(alias["b"], by_ordinal)
            rejection_reason = _contextual_alias_reason(
                alias["t"], alias["b"], text_by_ordinal, packet
            )
            if rejection_reason:
                local_exclusions.append({
                    "item": f"别名：{alias['t']}",
                    "reason": rejection_reason,
                    "evidenceBlockIds": alias_ids,
                })
                continue
            aliases.append({"text": alias["t"], "evidenceBlockIds": alias_ids})
            references[subject_key].update(alias["b"])
        anchors = []
        for anchor in row["i"]:
            anchors.append({"text": anchor["q"], "evidenceBlockIds": _ids(anchor["b"], by_ordinal)})
            references[subject_key].update(anchor["b"])
        for ordinal in row["m"]:
            _ids([ordinal], by_ordinal)
            references[subject_key].add(ordinal)
        return aliases, anchors

    def append_appearances(
        row: dict[str, Any],
        *,
        subject_key: str,
        subject_domain: str,
        seed: dict[str, Any] | None = None,
    ) -> None:
        for appearance in row["p"]:
            evidence_ids = _ids(appearance["b"], by_ordinal)
            try:
                scene_id = validate_appearance_evidence(
                    packet,
                    subject_key=subject_key,
                    subject_domain=subject_domain,
                    presence_mode=appearance["m"],
                    ordinals=appearance["b"],
                )
            except ValueError as error:
                # The compiler is authoritative about an audio-only block.  Keeping
                # this model atom would create a false visual asset, whereas
                # discarding it preserves the already-recorded voice/mention fact.
                # Other structural violations (for example cross-scene evidence)
                # remain fail-closed and get the bounded semantic repair attempt.
                if "incompatible with compiler visibility" not in str(error):
                    raise
                local_exclusions.append({
                    "item": f"视觉出现：{subject_key}",
                    "reason": "引用仅支持声音或非视觉呈现，不能建立视觉 appearance。",
                    "evidenceBlockIds": evidence_ids,
                })
                continue
            references[subject_key].update(appearance["b"])
            if seed is not None and scene_id != seed["sceneId"]:
                raise ValueError(
                    f"deterministic seed appearance escapes its scene: {subject_key}"
                )
            visual_facts = []
            for cue in appearance["q"]:
                cue_ids = _ids(cue["b"], by_ordinal)
                cue_scenes = {value.rsplit("-B", 1)[0] for value in cue_ids}
                if cue_scenes != {scene_id}:
                    raise ValueError("visual cue evidence must stay in its appearance scene")
                visual_facts.append({
                    "dimension": cue["d"],
                    "formRelevant": cue["d"] in FORM_RELEVANT_CUE_DIMENSIONS,
                    "statement": cue["q"],
                    "evidenceBlockIds": cue_ids,
                })
                references[subject_key].update(cue["b"])
            first_ordinal = min(appearance["b"])
            presence_counts[subject_key] += 1
            presences.append({
                "presenceKey": f"{subject_key}:p{presence_counts[subject_key]}",
                "subjectKey": subject_key,
                "sceneId": scene_id,
                "orderInPacket": first_ordinal, "presenceMode": appearance["m"],
                "requiresIndependentReference": False, "productionReason": None,
                "visualFacts": visual_facts, "evidenceBlockIds": evidence_ids,
            })

    enhancement_keys: set[str] = set()
    for enhancement in wire["h"]:
        subject_key = enhancement["k"]
        if subject_key not in seed_by_key:
            raise ValueError(f"seed enhancement references unknown seed: {subject_key}")
        if subject_key in enhancement_keys:
            raise ValueError(f"duplicate seed enhancement: {subject_key}")
        enhancement_keys.add(subject_key)
        aliases, anchors = semantic_additions(enhancement, subject_key=subject_key)
        subject = subjects_by_key[subject_key]
        subject["aliases"].extend(aliases)
        subject["identityAnchors"].extend(anchors)
        append_appearances(
            enhancement,
            subject_key=subject_key,
            subject_domain=seed_by_key[subject_key]["domain"],
            seed=seed_by_key[subject_key],
        )

    classified_seed_keys: set[str] = set()
    for classification in wire["y"]:
        subject_key = classification["k"]
        seed = seed_by_key.get(subject_key)
        if seed is None:
            raise ValueError(f"seed classification references unknown seed: {subject_key}")
        if subject_key in classified_seed_keys:
            raise ValueError(f"duplicate seed classification: {subject_key}")
        if seed["domain"] != "actor" or seed["sourceCategory"] != "unknown":
            raise ValueError(f"seed classification cannot rewrite a fixed seed: {subject_key}")
        classified_seed_keys.add(subject_key)
        _ids(classification["b"], by_ordinal)
        references[subject_key].update(classification["b"])
        subjects_by_key[subject_key]["sourceCategory"] = classification["c"]

    wire_subject_keys: set[str] = set()
    for observation in wire["o"]:
        subject_key = observation["k"]
        if not subject_key.startswith("new_") or subject_key in seed_by_key:
            raise ValueError(f"new observation uses a reserved seed key: {subject_key}")
        if subject_key in wire_subject_keys:
            raise ValueError(f"duplicate new subject key: {subject_key}")
        observation_scenes = {
            by_ordinal[ordinal].rsplit("-B", 1)[0]
            for ordinal in observation["m"]
            if ordinal in by_ordinal
        }
        normalized_surface = "".join(observation["n"].split()).casefold()
        duplicate_seed = next((
            seed for seed in seeds
            if seed["domain"] == observation["d"]
            and "".join(seed["name"].split()).casefold() == normalized_surface
            and seed["sceneId"] in observation_scenes
        ), None)
        if duplicate_seed is not None:
            raise ValueError(
                "new observation duplicates deterministic seed: "
                f"{subject_key} -> {duplicate_seed['key']}"
            )
        wire_subject_keys.add(subject_key)
        aliases, anchors = semantic_additions(observation, subject_key=subject_key)
        subjects_by_key[subject_key] = {
            "subjectKey": subject_key,
            "domain": observation["d"],
            "preferredSurface": observation["n"],
            "aliases": aliases,
            "sourceCategory": observation["c"],
            "identityAnchors": anchors,
            "evidenceBlockIds": [],
        }
        append_appearances(
            observation,
            subject_key=subject_key,
            subject_domain=observation["d"],
        )
    for seed in seeds:
        if seed["presenceMode"] != "direct":
            continue
        subject_key = seed["key"]
        if any(
            row["subjectKey"] == subject_key and row["sceneId"] == seed["sceneId"]
            for row in presences
        ):
            continue
        validate_appearance_evidence(
            packet,
            subject_key=subject_key,
            subject_domain=seed["domain"],
            presence_mode="direct",
            ordinals=seed["evidenceOrdinals"],
        )
        presence_counts[subject_key] += 1
        presences.append({
            "presenceKey": f"{subject_key}:p{presence_counts[subject_key]}",
            "subjectKey": subject_key,
            "sceneId": seed["sceneId"],
            "orderInPacket": min(seed["evidenceOrdinals"]),
            "presenceMode": "direct",
            "requiresIndependentReference": False,
            "productionReason": None,
            "visualFacts": [],
            "evidenceBlockIds": _ids(seed["evidenceOrdinals"], by_ordinal),
        })
    facts = []
    for fact_index, fact in enumerate(ledger["facts"], 1):
        subject_key = fact["subjectKey"]
        evidence_ids = _ids(fact["evidenceOrdinals"], by_ordinal)
        references[subject_key].update(fact["evidenceOrdinals"])
        facts.append({
            "factKey": f"local:fact:{fact_index}", "kind": fact["kind"],
            "subjectKey": subject_key, "predicate": fact["predicate"],
            "statement": fact["statement"], "evidenceBlockIds": evidence_ids,
        })
    for fact_index, fact in enumerate(wire["f"], 1):
        if fact["s"] is not None:
            references[fact["s"]].update(fact["b"])
        facts.append({
            "factKey": f"wire:fact:{fact_index}",
            "kind": fact["t"], "subjectKey": fact["s"],
            "predicate": fact["p"],
            "statement": f"{fact['p']}：{_source_text(fact['b'], text_by_ordinal)}",
            "evidenceBlockIds": _ids(fact["b"], by_ordinal),
        })
    relations = []
    for relation_index, relation in enumerate(ledger["relations"], 1):
        source_key = relation["sourceSubjectKey"]
        target_key = relation["targetSubjectKey"]
        evidence_ids = _ids(relation["evidenceOrdinals"], by_ordinal)
        references[source_key].update(relation["evidenceOrdinals"])
        references[target_key].update(relation["evidenceOrdinals"])
        relations.append({
            "relationKey": f"local:relation:{relation_index}",
            "sourceSubjectKey": source_key, "predicate": relation["predicate"],
            "targetSubjectKey": target_key, "statement": relation["statement"],
            "evidenceBlockIds": evidence_ids,
        })
    for relation_index, relation in enumerate(wire["r"], 1):
        references[relation["s"]].update(relation["b"])
        references[relation["t"]].update(relation["b"])
        relations.append({
            "relationKey": f"wire:relation:{relation_index}",
            "sourceSubjectKey": relation["s"],
            "predicate": relation["p"], "targetSubjectKey": relation["t"],
            "statement": (
                f"{relation['p']}：{_source_text(relation['b'], text_by_ordinal)}"
            ),
            "evidenceBlockIds": _ids(relation["b"], by_ordinal),
        })
    relation_triples = {
        (row["sourceSubjectKey"], row["predicate"], row["targetSubjectKey"])
        for row in relations
    }
    for seed in seeds:
        group_key = seed.get("memberOfKey")
        if not group_key:
            continue
        triple = (seed["key"], "member_of", group_key)
        if triple in relation_triples:
            continue
        references[seed["key"]].update(seed["evidenceOrdinals"])
        references[group_key].update(seed["evidenceOrdinals"])
        relations.append({
            "relationKey": f"local:{seed['key']}:member_of",
            "sourceSubjectKey": seed["key"],
            "predicate": "member_of",
            "targetSubjectKey": group_key,
            "statement": f"member_of：{_source_text(seed['evidenceOrdinals'], text_by_ordinal)}",
            "evidenceBlockIds": _ids(seed["evidenceOrdinals"], by_ordinal),
        })
        relation_triples.add(triple)
    events = []
    for event_index, event in enumerate(wire["e"], 1):
        references[event["s"]].update(event["b"])
        events.append({
            "eventKey": f"wire:event:{event_index}",
            "subjectKey": event["s"], "changeKind": event["c"],
            "statement": f"{event['c']}：{_source_text(event['b'], text_by_ordinal)}",
            "evidenceBlockIds": _ids(event["b"], by_ordinal),
        })
    subjects = list(subjects_by_key.values())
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
        } for row in wire["x"]] + local_exclusions,
        "coverage": [{
            "blockId": block_id, "status": "unresolved" if ordinal in unresolved else "processed",
            "note": None,
        } for ordinal, block_id in by_ordinal.items()],
    }
