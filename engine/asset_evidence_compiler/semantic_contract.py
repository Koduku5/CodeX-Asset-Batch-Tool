"""Single source of truth for Clause-scoped semantic protocol constants."""

from __future__ import annotations


CLAUSE_EVIDENCE_VERSION = 2
SEMANTIC_SCHEMA_VERSION = 1
SEMANTIC_RESOLVER_VERSION = 1
OBSERVATION_WIRE_VERSION = 3
OBSERVATION_INPUT_VIEW_VERSION = 6

PREDICATE_VALUES = {
    "EVENT_MODALITY": frozenset({
        "visual", "audio", "media", "structural", "conditional",
    }),
    "DELIVERY": frozenset({
        "in_scene", "off_screen", "voice_over", "phone", "broadcast",
        "recorded_media", "system_voice", "text_message", "internal_monologue",
    }),
    "SUBJECT_PRESENCE": frozenset({
        "direct", "clear_media", "voice_only", "mention_only", "absent",
    }),
}

WIRE_PREDICATES = {
    "presence": "SUBJECT_PRESENCE",
    "delivery": "DELIVERY",
    "modality": "EVENT_MODALITY",
}
WIRE_VALUES = {
    wire_name: tuple(sorted(PREDICATE_VALUES[predicate]))
    for wire_name, predicate in WIRE_PREDICATES.items()
}


__all__ = [
    "CLAUSE_EVIDENCE_VERSION",
    "OBSERVATION_INPUT_VIEW_VERSION",
    "OBSERVATION_WIRE_VERSION",
    "PREDICATE_VALUES",
    "SEMANTIC_RESOLVER_VERSION",
    "SEMANTIC_SCHEMA_VERSION",
    "WIRE_PREDICATES",
    "WIRE_VALUES",
]
