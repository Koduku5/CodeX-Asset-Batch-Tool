"""Clause-scoped Observation Wire V3 and its deterministic rehydration path."""

from __future__ import annotations

from copy import deepcopy
from dataclasses import dataclass
from typing import Any, Mapping

from .clause_evidence import OBSERVATION_WIRE_VERSION
from .observation_delta_core import (
    observation_delta_core_schema,
    rehydrate_delta_core_receipt,
)
from .observation_input import build_deterministic_ledger
from .semantic_resolver import (
    build_semantic_assertions,
    filter_resolved_appearances,
    resolve_semantic_assertions,
)


DELTA_V3_CONTRACT = "observation_delta_v3"


@dataclass(frozen=True, slots=True)
class ResolvedObservationReceipt:
    receipt: dict[str, Any]
    semantic: dict[str, Any]
    assertions: list[dict[str, Any]]
    resolutions: list[dict[str, Any]]


def _event_reference_schema(event_ordinals: list[int]) -> dict[str, Any]:
    return {
        "type": "array",
        "minItems": 1,
        "items": {
            "type": "integer",
            "enum": event_ordinals or [-1],
        },
        "uniqueItems": True,
    }


def observation_delta_v3_schema(
    packet: Mapping[str, Any],
    semantic: Mapping[str, Any],
) -> dict[str, Any]:
    """Return the sole packet-bound Observation Wire V3 schema."""

    schema = observation_delta_core_schema(packet)
    schema["title"] = "Asset Evidence Compiler compact observation delta wire v3"
    schema["properties"]["v"] = {"type": "integer", "enum": [OBSERVATION_WIRE_VERSION]}
    schema["properties"]["k"] = {"type": "string", "enum": [DELTA_V3_CONTRACT]}
    schema["required"] = [*schema["required"], "s"]
    event_ordinals = list(range(1, len(semantic.get("events") or []) + 1))
    event_refs = _event_reference_schema(event_ordinals)

    appearance = schema["$defs"]["appearance"]
    appearance["required"] = ["e", "m", "q"]
    appearance["properties"].pop("b", None)
    appearance["properties"]["e"] = deepcopy(event_refs)
    cue = schema["$defs"]["cue"]
    cue["required"] = ["d", "q", "e"]
    cue["properties"].pop("b", None)
    cue["properties"]["e"] = deepcopy(event_refs)

    seeds = build_deterministic_ledger(packet)["seeds"]
    seed_keys = [str(row["key"]) for row in seeds]
    subject_ref = {
        "anyOf": [
            {"type": "string", "enum": seed_keys or ["__no_seed__"]},
            {"type": "string", "pattern": "^new_[A-Za-z0-9_-]+$"},
        ]
    }
    nullable_subject_ref = {"anyOf": [{"type": "null"}, *subject_ref["anyOf"]]}

    common = {
        "type": "object",
        "additionalProperties": False,
        "required": ["g", "e", "p", "v", "a"],
        "properties": {
            "g": nullable_subject_ref,
            "e": {"type": "integer", "enum": event_ordinals or [-1]},
            "a": {"enum": ["support", "refute"]},
        },
    }
    semantic_assertions = []
    for predicate, values in (
        ("presence", ["direct", "clear_media", "voice_only", "mention_only", "absent"]),
        ("delivery", [
            "in_scene", "off_screen", "voice_over", "phone", "broadcast",
            "recorded_media", "system_voice", "text_message", "internal_monologue",
        ]),
        ("modality", ["visual", "audio", "media", "structural", "conditional"]),
    ):
        row = deepcopy(common)
        row["properties"]["p"] = {"enum": [predicate]}
        row["properties"]["v"] = {"enum": values}
        semantic_assertions.append(row)
    schema["properties"]["s"] = {
        "type": "array",
        "items": {"oneOf": semantic_assertions},
    }
    return schema


def _event_to_block_ordinal(semantic: Mapping[str, Any]) -> dict[int, int]:
    return {
        index: int(row["blockOrdinal"])
        for index, row in enumerate(semantic.get("events") or [], 1)
    }


def _translate_v3_to_core(
    wire: Mapping[str, Any],
    semantic: Mapping[str, Any],
) -> dict[str, Any]:
    translated = deepcopy(dict(wire))
    translated["v"] = 1
    translated["k"] = "observation_delta_core"
    translated.pop("s", None)
    block_by_event = _event_to_block_ordinal(semantic)
    for owner in [*(translated.get("h") or []), *(translated.get("o") or [])]:
        for appearance in owner.get("p") or []:
            event_ordinals = appearance.pop("e")
            appearance["b"] = list(dict.fromkeys(
                block_by_event[int(value)] for value in event_ordinals
            ))
            for cue in appearance.get("q") or []:
                cue_events = cue.pop("e")
                cue["b"] = list(dict.fromkeys(
                    block_by_event[int(value)] for value in cue_events
                ))
    return translated


def rehydrate_delta_v3_receipt(
    wire: dict[str, Any],
    packet: dict[str, Any],
    *,
    semantic: dict[str, Any],
) -> ResolvedObservationReceipt:
    if wire.get("v") != OBSERVATION_WIRE_VERSION or wire.get("k") != DELTA_V3_CONTRACT:
        raise ValueError("unsupported observation delta v3 receipt")
    if wire.get("p") != packet["packet_id"]:
        raise ValueError("observation delta v3 packetId mismatch")
    ledger = build_deterministic_ledger(packet)
    assertions = build_semantic_assertions(
        semantic,
        packet=packet,
        ledger=ledger,
        wire=wire,
    )
    resolutions = resolve_semantic_assertions(semantic, assertions)
    expanded = rehydrate_delta_core_receipt(
        _translate_v3_to_core(wire, semantic),
        packet,
        scoped_semantic_authority=True,
    )
    expanded = filter_resolved_appearances(
        expanded,
        semantic=semantic,
        resolutions=resolutions,
    )
    return ResolvedObservationReceipt(
        receipt=expanded,
        semantic=semantic,
        assertions=assertions,
        resolutions=resolutions,
    )


__all__ = [
    "DELTA_V3_CONTRACT",
    "ResolvedObservationReceipt",
    "observation_delta_v3_schema",
    "rehydrate_delta_v3_receipt",
]
