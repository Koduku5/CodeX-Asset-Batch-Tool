"""Clause-scoped Observation Wire V3 and its deterministic rehydration path."""

from __future__ import annotations

from copy import deepcopy
from dataclasses import dataclass
from typing import Any, Mapping

from .semantic_contract import OBSERVATION_WIRE_VERSION, WIRE_VALUES
from .observation_receipt_builder import (
    build_observation_receipt,
    observation_delta_v3_base_schema,
)
from .observation_input import build_deterministic_ledger
from .narrative_importance import observation_schema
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
    *,
    ledger: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Return the sole packet-bound Observation Wire V3 schema."""

    compiled_ledger = dict(ledger) if ledger is not None else build_deterministic_ledger(packet)
    schema = observation_delta_v3_base_schema(packet, ledger=compiled_ledger)
    schema["title"] = "Asset Evidence Compiler compact observation delta wire v3"
    schema["properties"]["v"] = {"type": "integer", "enum": [OBSERVATION_WIRE_VERSION]}
    schema["properties"]["k"] = {"type": "string", "enum": [DELTA_V3_CONTRACT]}
    event_ordinals = list(range(1, len(semantic.get("events") or []) + 1))
    event_refs = _event_reference_schema(event_ordinals)

    appearance = schema["$defs"]["appearance"]
    appearance["properties"]["e"] = deepcopy(event_refs)
    cue = schema["$defs"]["cue"]
    cue["properties"]["e"] = deepcopy(event_refs)

    seeds = compiled_ledger["seeds"]
    seed_keys = [str(row["key"]) for row in seeds]
    subject_ref = {
        "anyOf": [
            {"type": "string", "enum": seed_keys or ["__no_seed__"]},
            {"type": "string", "pattern": "^new_[A-Za-z0-9_-]+$"},
        ]
    }
    nullable_subject_ref = {"anyOf": [{"type": "null"}, *subject_ref["anyOf"]]}
    schema["properties"]["n"] = observation_schema(len(packet.get("block_metadata", [])), subject_ref)
    schema["required"].append("n")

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
    for predicate, values in WIRE_VALUES.items():
        row = deepcopy(common)
        row["properties"]["p"] = {"enum": [predicate]}
        row["properties"]["v"] = {"enum": values}
        semantic_assertions.append(row)
    schema["properties"]["s"] = {
        "type": "array",
        "items": {"oneOf": semantic_assertions},
    }
    return schema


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
    ledger = packet.get("_deterministicLedger")
    if not isinstance(ledger, dict):
        ledger = build_deterministic_ledger(packet)
    assertions = build_semantic_assertions(
        semantic,
        packet=packet,
        ledger=ledger,
        wire=wire,
    )
    resolutions = resolve_semantic_assertions(semantic, assertions)
    expanded = build_observation_receipt(
        wire,
        packet,
        semantic=semantic,
        ledger=ledger,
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
