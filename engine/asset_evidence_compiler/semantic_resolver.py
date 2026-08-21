"""Deterministic arbitration for Clause-scoped semantic assertions."""

from __future__ import annotations

from collections import defaultdict
from copy import deepcopy
from typing import Any, Iterable, Mapping

from .semantic_contract import (
    PREDICATE_VALUES,
    SEMANTIC_RESOLVER_VERSION,
    WIRE_PREDICATES,
)
_MULTI_VALUE_PREDICATES = frozenset({"EVENT_MODALITY"})
_DELIVERY_REFINEMENTS = {
    "off_screen": frozenset({
        "voice_over", "phone", "broadcast", "recorded_media",
        "system_voice", "text_message", "internal_monologue",
    }),
    "voice_over": frozenset({"system_voice", "internal_monologue"}),
}
_PRESENCE_SPECIFICITY = {
    "absent": 0,
    "mention_only": 1,
    "voice_only": 2,
    "direct": 3,
    "clear_media": 3,
}


def _collapse_presence_support(values: set[str]) -> tuple[set[str], set[str]]:
    if len(values) <= 1 or "absent" in values:
        return values, set()
    highest = max(_PRESENCE_SPECIFICITY[value] for value in values)
    strongest = {
        value for value in values if _PRESENCE_SPECIFICITY[value] == highest
    }
    if len(strongest) != 1:
        return values, set()
    return strongest, values - strongest


def _event_maps(semantic: Mapping[str, Any]) -> tuple[dict[int, dict[str, Any]], dict[str, dict[str, Any]]]:
    by_ordinal = {
        index: row for index, row in enumerate(semantic.get("events") or [], 1)
    }
    by_id = {str(row["eventId"]): row for row in by_ordinal.values()}
    return by_ordinal, by_id


def _events_for_seed(
    semantic: Mapping[str, Any],
    seed: Mapping[str, Any],
) -> list[dict[str, Any]]:
    blocks = {
        int(row["blockOrdinal"]): row for row in semantic.get("blocks") or []
    }
    events_by_block: dict[int, list[dict[str, Any]]] = defaultdict(list)
    for event in semantic.get("events") or []:
        events_by_block[int(event["blockOrdinal"])].append(event)
    result: list[dict[str, Any]] = []
    surface = "".join(str(seed.get("name") or "").split())
    for block_ordinal in seed.get("evidenceOrdinals") or []:
        block = blocks.get(int(block_ordinal))
        candidates = events_by_block.get(int(block_ordinal), [])
        if block is None or not candidates:
            continue
        source = str(block["sourceText"])
        matched = [
            event for event in candidates
            if surface and surface in "".join(
                source[int(event["sourceStart"]):int(event["sourceEnd"])].split()
            )
        ]
        result.extend(matched or candidates)
    unique: dict[str, dict[str, Any]] = {}
    for row in result:
        unique[str(row["eventId"])] = row
    return list(unique.values())


def _local_seed_assertions(
    semantic: Mapping[str, Any],
    ledger: Mapping[str, Any],
) -> list[dict[str, Any]]:
    result: list[dict[str, Any]] = []
    presence_values = {
        "direct": "direct",
        "voice_only": "voice_only",
        "mentioned": "mention_only",
    }
    for seed in ledger.get("seeds") or []:
        value = presence_values[str(seed["presenceMode"])]
        for ordinal, event in enumerate(_events_for_seed(semantic, seed), 1):
            result.append({
                "assertionId": (
                    f"{event['eventId']}:seed:{seed['key']}:A{ordinal:03d}"
                ),
                "spanId": event["eventId"],
                "eventId": event["eventId"],
                "subjectKey": seed["key"],
                "producer": "LOCAL_RULE",
                "authority": "ADVISORY",
                "predicate": "SUBJECT_PRESENCE",
                "value": value,
                "stance": "SUPPORT",
                "producerVersion": "deterministic-seed-v1",
            })
    return result


def validate_agent_semantic_assertions(
    wire: Mapping[str, Any],
    packet: Mapping[str, Any],
    semantic: Mapping[str, Any],
    ledger: Mapping[str, Any],
) -> None:
    events_by_ordinal, _ = _event_maps(semantic)
    block_ids = list(packet["block_ids"])
    seed_scenes = {
        str(row["key"]): {str(row["sceneId"])}
        for row in ledger.get("seeds") or []
    }
    new_scenes: dict[str, set[str]] = {}
    appearance_claims: set[tuple[str, int, str]] = set()
    for owner in [*(wire.get("h") or []), *(wire.get("o") or [])]:
        key = str(owner["k"])
        if key.startswith("new_"):
            new_scenes[key] = {
                block_ids[int(value) - 1].rsplit("-B", 1)[0]
                for value in owner.get("m") or []
                if isinstance(value, int) and 1 <= value <= len(block_ids)
            }
        subject_scenes = seed_scenes.get(key, new_scenes.get(key, set()))
        for appearance in owner.get("p") or []:
            appearance_scenes: set[str] = set()
            for event_ordinal in appearance.get("e") or []:
                event = events_by_ordinal.get(int(event_ordinal))
                if event is None:
                    raise ValueError("appearance references an invalid event")
                event_scene = str(event["blockId"]).rsplit("-B", 1)[0]
                if event_scene not in subject_scenes:
                    raise ValueError("appearance subject/event scene mismatch")
                appearance_scenes.add(event_scene)
                appearance_claims.add((key, int(event_ordinal), str(appearance["m"])))
            for cue in appearance.get("q") or []:
                for event_ordinal in cue.get("e") or []:
                    event = events_by_ordinal.get(int(event_ordinal))
                    if event is None:
                        raise ValueError("visual cue references an invalid event")
                    event_scene = str(event["blockId"]).rsplit("-B", 1)[0]
                    if event_scene not in appearance_scenes:
                        raise ValueError("visual cue escapes its scoped appearance scene")
    allowed_subjects = set(seed_scenes) | set(new_scenes)
    seen: dict[tuple[str | None, int, str, str], str] = {}
    for index, row in enumerate(wire.get("s") or [], 1):
        event_ordinal = row.get("e")
        if not isinstance(event_ordinal, int) or event_ordinal not in events_by_ordinal:
            raise ValueError(f"semantic assertion {index} references an invalid event")
        predicate = WIRE_PREDICATES.get(str(row.get("p")))
        if predicate is None or row.get("v") not in PREDICATE_VALUES[predicate]:
            raise ValueError(f"semantic assertion {index} has an invalid predicate/value")
        subject_key = row.get("g")
        if predicate == "EVENT_MODALITY":
            if subject_key is not None:
                raise ValueError("event modality assertion must use a null subject")
        elif subject_key is not None and subject_key not in allowed_subjects:
            raise ValueError(f"semantic assertion {index} references an unknown subject")
        elif predicate == "SUBJECT_PRESENCE" and subject_key is None:
            raise ValueError("subject presence assertion requires a subject")
        if subject_key is not None:
            event = events_by_ordinal[event_ordinal]
            event_scene = str(event["blockId"]).rsplit("-B", 1)[0]
            subject_scenes = seed_scenes.get(str(subject_key), new_scenes.get(str(subject_key), set()))
            if event_scene not in subject_scenes:
                raise ValueError("semantic assertion subject/event scene mismatch")
        claim = (subject_key, event_ordinal, predicate, str(row["v"]))
        stance = str(row["a"])
        prior = seen.get(claim)
        if prior is not None and prior != stance:
            raise ValueError("one Agent receipt both supports and refutes a claim")
        seen[claim] = stance
        if (
            predicate == "SUBJECT_PRESENCE"
            and stance == "support"
            and row["v"] in {"direct", "clear_media"}
            and (str(subject_key), event_ordinal, str(row["v"])) not in appearance_claims
        ):
            raise ValueError(
                "visual subject-presence support requires a matching scoped appearance"
            )


def build_semantic_assertions(
    semantic: Mapping[str, Any],
    *,
    packet: Mapping[str, Any],
    ledger: Mapping[str, Any],
    wire: Mapping[str, Any],
) -> list[dict[str, Any]]:
    """Append Parser, Local, seed, Appearance and sparse Agent assertions."""

    validate_agent_semantic_assertions(wire, packet, semantic, ledger)
    events_by_ordinal, _ = _event_maps(semantic)
    assertions = [deepcopy(row) for row in semantic.get("assertions") or []]
    assertions.extend(_local_seed_assertions(semantic, ledger))
    agent_ordinals: dict[str, int] = defaultdict(int)

    def append_agent(
        *, event_ordinal: int, subject_key: str | None,
        predicate: str, value: str, stance: str,
    ) -> None:
        event = events_by_ordinal[event_ordinal]
        event_id = str(event["eventId"])
        agent_ordinals[event_id] += 1
        assertions.append({
            "assertionId": f"{event_id}:agent:A{agent_ordinals[event_id]:03d}",
            "spanId": event["eventId"],
            "eventId": event["eventId"],
            "subjectKey": subject_key,
            "producer": "AGENT",
            "authority": "DECISIVE",
            "predicate": predicate,
            "value": value,
            "stance": stance,
            "producerVersion": "observation-delta-v3",
        })

    for owner in [*(wire.get("h") or []), *(wire.get("o") or [])]:
        for appearance in owner.get("p") or []:
            for event_ordinal in appearance.get("e") or []:
                append_agent(
                    event_ordinal=int(event_ordinal),
                    subject_key=str(owner["k"]),
                    predicate="SUBJECT_PRESENCE",
                    value=str(appearance["m"]),
                    stance="SUPPORT",
                )
    for row in wire.get("s") or []:
        append_agent(
            event_ordinal=int(row["e"]),
            subject_key=None if row.get("g") is None else str(row["g"]),
            predicate=WIRE_PREDICATES[str(row["p"])],
            value=str(row["v"]),
            stance="SUPPORT" if row["a"] == "support" else "REFUTE",
        )
    return assertions


def _resolution(
    event_id: str,
    subject_key: str | None,
    predicate: str,
    rows: list[dict[str, Any]],
) -> dict[str, Any]:
    support = [row for row in rows if row["stance"] == "SUPPORT"]
    refute = [row for row in rows if row["stance"] == "REFUTE"]
    hard_support = {row["value"] for row in support if row["authority"] == "HARD"}
    hard_refute = {row["value"] for row in refute if row["authority"] == "HARD"}
    decisive_support = {
        row["value"] for row in support if row["authority"] == "DECISIVE"
    }
    decisive_refute = {
        row["value"] for row in refute if row["authority"] == "DECISIVE"
    }
    advisory_support = {
        row["value"] for row in support if row["authority"] == "ADVISORY"
    }
    advisory_refute = {
        row["value"] for row in refute if row["authority"] == "ADVISORY"
    }
    effective_decisive_support = set(decisive_support)
    dominated_decisive_support: set[str] = set()
    if predicate == "SUBJECT_PRESENCE":
        effective_decisive_support, dominated_decisive_support = (
            _collapse_presence_support(decisive_support)
        )
    refined_hard_support: set[str] = set()
    if predicate == "DELIVERY" and len(effective_decisive_support) == 1:
        refinement = next(iter(effective_decisive_support))
        refined_hard_support = {
            value for value in hard_support
            if refinement in _DELIVERY_REFINEMENTS.get(value, ())
        }
    effective_hard_support = hard_support - refined_hard_support
    effective_decisive_refute = decisive_refute - refined_hard_support
    overridden: list[str] = []
    conflict = bool(
        (hard_support & hard_refute)
        or (effective_hard_support & effective_decisive_refute)
        or (hard_refute & effective_decisive_support)
        or (effective_decisive_support & effective_decisive_refute)
        or (
            (advisory_support & advisory_refute)
            - effective_hard_support - hard_refute
            - effective_decisive_support - effective_decisive_refute
        )
    )
    values: set[str] = set()
    reason = "no_assertion"
    if predicate in _MULTI_VALUE_PREDICATES:
        if not conflict:
            values = (
                hard_support | decisive_support | advisory_support
            ) - decisive_refute - hard_refute
            overridden = [
                row["assertionId"] for row in rows
                if row["authority"] == "ADVISORY" and (
                    (row["stance"] == "SUPPORT" and row["value"] in (
                        decisive_refute | hard_refute
                    ))
                    or (row["stance"] == "REFUTE" and row["value"] in (
                        decisive_support | hard_support
                    ))
                )
            ]
            reason = "multi_value_union"
    else:
        if len(effective_decisive_support) > 1 or len(effective_hard_support) > 1:
            conflict = True
        if (
            effective_hard_support and effective_decisive_support
            and effective_hard_support != effective_decisive_support
        ):
            conflict = True
        if not conflict:
            if effective_decisive_support:
                values = set(effective_decisive_support)
                overridden = [
                    row["assertionId"] for row in rows
                    if (
                        row["authority"] == "ADVISORY" and (
                            (row["stance"] == "SUPPORT" and row["value"] not in values)
                            or (row["stance"] == "REFUTE" and row["value"] in values)
                        )
                    ) or (
                        row["authority"] == "HARD"
                        and row["stance"] == "SUPPORT"
                        and row["value"] in refined_hard_support
                    ) or (
                        row["authority"] == "DECISIVE"
                        and row["stance"] == "SUPPORT"
                        and row["value"] in dominated_decisive_support
                    )
                ]
                if refined_hard_support:
                    reason = "decisive_refinement"
                elif dominated_decisive_support:
                    reason = "decisive_specificity"
                else:
                    reason = "decisive_override"
            elif effective_hard_support:
                values = set(effective_hard_support)
                overridden = [
                    row["assertionId"] for row in rows
                    if row["authority"] == "ADVISORY" and (
                        (row["stance"] == "SUPPORT" and row["value"] not in values)
                        or (row["stance"] == "REFUTE" and row["value"] in values)
                    )
                ]
                reason = "hard_parser"
            else:
                remaining_advisory = advisory_support - decisive_refute - hard_refute
                overridden = [
                    row["assertionId"] for row in support
                    if row["authority"] == "ADVISORY"
                    and row["value"] not in remaining_advisory
                ]
                if len(remaining_advisory) == 1:
                    values = set(remaining_advisory)
                    reason = "single_advisory"
                elif len(remaining_advisory) > 1:
                    conflict = True
    if conflict:
        status = "CONFLICT"
        values = set()
        reason = "incompatible_assertions"
    elif values:
        status = "SUPPORTED"
    elif refute:
        status = "REFUTED"
        reason = "refutation_only"
    else:
        status = "UNKNOWN"
    return {
        "eventId": event_id,
        "scopeKey": subject_key or "$event",
        "subjectKey": subject_key,
        "predicate": predicate,
        "status": status,
        "resolvedValues": sorted(values),
        "supportAssertionIds": [row["assertionId"] for row in support],
        "refuteAssertionIds": [row["assertionId"] for row in refute],
        "overriddenAssertionIds": overridden,
        "reasonCode": reason,
        "resolverVersion": SEMANTIC_RESOLVER_VERSION,
    }


def resolve_semantic_assertions(
    semantic: Mapping[str, Any],
    assertions: Iterable[dict[str, Any]],
) -> list[dict[str, Any]]:
    grouped: dict[tuple[str, str | None, str], list[dict[str, Any]]] = defaultdict(list)
    for row in assertions:
        grouped[(str(row["eventId"]), row.get("subjectKey"), str(row["predicate"]))].append(row)
    # DELIVERY belongs to the speech Event.  A subject-scoped Agent correction
    # must still see parser/local Event-scoped HARD and ADVISORY assertions;
    # otherwise `OS` could be contradicted without producing the required
    # auditable conflict merely by supplying `g`.
    inherited_delivery: list[tuple[tuple[str, str | None, str], list[dict[str, Any]]]] = []
    for (event_id, subject_key, predicate), rows in list(grouped.items()):
        if predicate != "DELIVERY" or subject_key is None:
            continue
        inherited = grouped.get((event_id, None, "DELIVERY"), [])
        if inherited:
            inherited_delivery.append(((event_id, subject_key, predicate), [*inherited, *rows]))
    for key, rows in inherited_delivery:
        grouped[key] = rows
    # Every event receives auditable modality/delivery rows even if no producer
    # could decide them. Subject-presence rows exist only for addressed subjects.
    for event in semantic.get("events") or []:
        grouped.setdefault((str(event["eventId"]), None, "EVENT_MODALITY"), [])
        grouped.setdefault((str(event["eventId"]), None, "DELIVERY"), [])
    return [
        _resolution(event_id, subject_key, predicate, rows)
        for (event_id, subject_key, predicate), rows in sorted(
            grouped.items(), key=lambda item: (
                item[0][0], item[0][1] or "", item[0][2]
            )
        )
    ]


def resolution_index(
    resolutions: Iterable[Mapping[str, Any]],
) -> dict[tuple[str, str, str], Mapping[str, Any]]:
    return {
        (str(row["eventId"]), str(row["scopeKey"]), str(row["predicate"])): row
        for row in resolutions
    }


def filter_resolved_appearances(
    receipt: dict[str, Any],
    *,
    semantic: Mapping[str, Any],
    resolutions: Iterable[Mapping[str, Any]],
) -> dict[str, Any]:
    """Materialize downstream appearances from resolved subject presence."""

    index = resolution_index(resolutions)
    events_by_block: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for event in semantic.get("events") or []:
        events_by_block[str(event["blockId"])].append(event)
    retained: list[dict[str, Any]] = []
    for presence in receipt.get("presences") or []:
        supported_events: list[dict[str, Any]] = []
        for block_id in presence["evidenceBlockIds"]:
            for event in events_by_block.get(str(block_id), []):
                resolution = index.get((
                    str(event["eventId"]),
                    str(presence["subjectKey"]),
                    "SUBJECT_PRESENCE",
                ))
                if (
                    resolution
                    and resolution["status"] == "SUPPORTED"
                    and presence["presenceMode"] in resolution["resolvedValues"]
                    and presence["presenceMode"] in {"direct", "clear_media"}
                ):
                    supported_events.append(event)
        if not supported_events:
            continue
        resolved_blocks = list(dict.fromkeys(
            str(event["blockId"]) for event in supported_events
        ))
        value = deepcopy(presence)
        value["evidenceBlockIds"] = resolved_blocks
        for fact in value.get("visualFacts") or []:
            fact["evidenceBlockIds"] = [
                block_id for block_id in fact["evidenceBlockIds"]
                if block_id in resolved_blocks
            ] or resolved_blocks
        retained.append(value)
    result = deepcopy(receipt)
    result["presences"] = retained
    return result


__all__ = [
    "PREDICATE_VALUES",
    "build_semantic_assertions",
    "filter_resolved_appearances",
    "resolve_semantic_assertions",
    "resolution_index",
    "validate_agent_semantic_assertions",
]
