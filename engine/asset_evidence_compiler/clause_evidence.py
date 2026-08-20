"""Lossless Clause/Event/Argument evidence for Observation.

The screenplay parser owns Episode -> Scene -> Block. This module adds a
stable, offset-preserving semantic address space inside each Block. It is not
an open-world extractor: parser/local assertions are auditable hints and the
Observation Agent remains responsible for semantic corrections.
"""

from __future__ import annotations

from typing import Any, Iterable, Mapping, Sequence

from .short_drama_grammar import compile_action_line


CLAUSE_EVIDENCE_VERSION = 2
SEMANTIC_SCHEMA_VERSION = 1
SEMANTIC_RESOLVER_VERSION = 1
OBSERVATION_WIRE_VERSION = 3

_OPEN_TO_CLOSE = {
    "“": "”", "‘": "’", "「": "」", "『": "』", "【": "】",
    "（": "）", "(": ")", "[": "]", "{": "}", "《": "》",
}
_CLOSE = frozenset(_OPEN_TO_CLOSE.values())
_TERMINATORS = frozenset("。！？!?；;.")
_CONTINUATION_AFTER_QUOTE = frozenset("，,、：:）)]】》")
_SEMANTIC_BLOCK_TYPES = frozenset(
    {"action", "stage_direction", "dialogue", "voice_dialogue"}
)
_DIRECT_TAGS = frozenset(
    {"performance_action", "object_interaction", "appearance_state"}
)


def _block_value(block: object, name: str, default: Any = None) -> Any:
    if isinstance(block, Mapping):
        return block.get(name, default)
    return getattr(block, name, default)


def _semantic_region(block: object) -> tuple[str, str, int, list[str]]:
    source = str(
        _block_value(block, "source_text")
        or _block_value(block, "raw_text")
        or ""
    )
    direction = _block_value(block, "direction_text")
    if not isinstance(direction, str) or not direction:
        return source, source, 0, []

    diagnostics: list[str] = []
    start = _block_value(block, "semantic_source_start")
    end = _block_value(block, "semantic_source_end")
    if isinstance(start, int) and isinstance(end, int):
        if 0 <= start <= end <= len(source) and source[start:end] == direction:
            return source, direction, start, diagnostics
        diagnostics.append("invalid_semantic_source_range")

    # Mapping inputs without parser offsets are intentionally strict: a unique
    # exact match is recoverable; zero/multiple matches are not guessed.
    matches: list[int] = []
    cursor = 0
    while True:
        found = source.find(direction, cursor)
        if found < 0:
            break
        matches.append(found)
        cursor = found + max(1, len(direction))
    if len(matches) == 1:
        diagnostics.append("inferred_unique_semantic_range")
        return source, direction, matches[0], diagnostics
    diagnostics.append(
        "semantic_source_not_found" if not matches
        else "ambiguous_semantic_source_range"
    )
    return source, source, 0, diagnostics


def semantic_text_and_source_origin(block: object) -> tuple[str, str, int]:
    """Return the exact semantic source region and safe inference origin."""

    source, semantic, origin, _ = _semantic_region(block)
    return source, semantic, origin


def _matched_delimiters(text: str) -> tuple[dict[int, int], set[int], list[str]]:
    stack: list[tuple[str, int]] = []
    open_to_close_index: dict[int, int] = {}
    matched_closers: set[int] = set()
    diagnostics: list[str] = []
    for index, char in enumerate(text):
        if char in _OPEN_TO_CLOSE:
            stack.append((_OPEN_TO_CLOSE[char], index))
            continue
        if char not in _CLOSE:
            continue
        if stack and stack[-1][0] == char:
            _, opener = stack.pop()
            open_to_close_index[opener] = index
            matched_closers.add(index)
        else:
            diagnostics.append(f"unbalanced_delimiter:{index}")
    diagnostics.extend(
        f"unbalanced_delimiter:{opener}" for _, opener in stack
    )
    return open_to_close_index, matched_closers, diagnostics


def split_clause_spans_with_diagnostics(
    text: str,
) -> tuple[list[tuple[int, int]], list[str]]:
    """Split top-level clauses while preserving every source character."""

    if not text:
        return [(0, 0)], []
    opener_map, matched_closers, diagnostics = _matched_delimiters(text)
    closer_stack: list[int] = []
    spans: list[tuple[int, int]] = []
    start = 0
    index = 0
    quoted_tail = False

    def append(end: int) -> None:
        nonlocal start
        while end < len(text) and text[end].isspace():
            end += 1
        if end <= start:
            return
        if text[start:end].strip():
            spans.append((start, end))
            start = end

    while index < len(text):
        char = text[index]
        if index in opener_map:
            closer_stack.append(opener_map[index])
            quoted_tail = False
            index += 1
            continue
        if index in matched_closers:
            if closer_stack and closer_stack[-1] == index:
                closer_stack.pop()
            index += 1
            if not closer_stack and quoted_tail:
                next_index = index
                while next_index < len(text) and text[next_index].isspace():
                    next_index += 1
                next_char = text[next_index] if next_index < len(text) else None
                if next_char is not None and next_char not in _CONTINUATION_AFTER_QUOTE:
                    append(index)
                quoted_tail = False
            continue
        if char in _TERMINATORS:
            end = index + 1
            while end < len(text) and text[end] in _TERMINATORS:
                end += 1
            if closer_stack:
                # A quoted terminator closes the outer sentence only when it is
                # the final non-whitespace token before the matching closer.
                look = end
                while look < closer_stack[-1] and text[look].isspace():
                    look += 1
                quoted_tail = look == closer_stack[-1]
            else:
                append(end)
            index = end
            continue
        if closer_stack and not char.isspace():
            quoted_tail = False
        if char == "\n" and not closer_stack:
            end = index + 1
            while end < len(text) and text[end] == "\n":
                end += 1
            append(end)
            index = end
            continue
        index += 1

    if start < len(text):
        if text[start:].strip():
            spans.append((start, len(text)))
        elif spans:
            previous = spans[-1]
            spans[-1] = (previous[0], len(text))
        else:
            spans = [(0, len(text))]
    if not spans:
        spans = [(0, len(text))]
    if "".join(text[left:right] for left, right in spans) != text:
        raise AssertionError("Clause spans do not reconstruct semantic text")
    if any(not text[left:right].strip() for left, right in spans):
        raise AssertionError("Clause compiler emitted an empty/whitespace span")
    return spans, diagnostics


def split_clause_spans(text: str) -> list[tuple[int, int]]:
    return split_clause_spans_with_diagnostics(text)[0]


def _modalities(visibility: str, tags: Iterable[str]) -> list[str]:
    tag_set = set(tags)
    values: list[str] = []
    if visibility in {"direct_visual", "direct_visual_candidate", "scene_visual"} \
            or tag_set & _DIRECT_TAGS:
        values.append("visual")
    if visibility == "audio_only" or "audio_direction" in tag_set:
        values.append("audio")
    if visibility == "onscreen_media" or "screen_media" in tag_set:
        values.append("media")
    if visibility in {"structural", "structural_not_appearance", "declared_not_visible"}:
        values.append("structural")
    if visibility == "conditional":
        values.append("conditional")
    return list(dict.fromkeys(values))


def compile_block_clause_evidence(
    block: object,
    *,
    block_ordinal: int,
) -> dict[str, Any]:
    """Compile one stable Block into Clause/Event/local Assertion rows."""

    source, semantic, source_origin, region_diagnostics = _semantic_region(block)
    block_id = str(_block_value(block, "block_id") or f"B{block_ordinal:04d}")
    block_type = str(_block_value(block, "block_type") or "unknown")
    unresolved_region = any(
        value in {
            "semantic_source_not_found",
            "ambiguous_semantic_source_range",
        }
        for value in region_diagnostics
    )
    if unresolved_region:
        spans, split_diagnostics = [(0, len(semantic))], []
    elif block_type in _SEMANTIC_BLOCK_TYPES:
        spans, split_diagnostics = split_clause_spans_with_diagnostics(semantic)
    else:
        spans, split_diagnostics = [(0, len(semantic))], []
    diagnostics = [*region_diagnostics, *split_diagnostics]
    clauses: list[dict[str, Any]] = []
    events: list[dict[str, Any]] = []
    assertions: list[dict[str, Any]] = []
    raw_visibility = str(_block_value(block, "visibility_semantics") or "mixed_or_unknown")
    delivery = str(_block_value(block, "delivery_mode") or "")
    for clause_ordinal, (start, end) in enumerate(spans, 1):
        clause_id = f"{block_id}:C{clause_ordinal:03d}"
        event_id = f"{clause_id}:E001"
        text = semantic[start:end]
        tags = list(_block_value(block, "direction_tags", ()) or ())
        local_visibility = raw_visibility
        event_delivery = delivery
        if unresolved_region:
            # A mapping Block whose semantic region cannot be located exactly is
            # addressable only as a whole-Block UNKNOWN.  Do not convert its
            # text into a guessed local visual/audio/media decision.
            tags = []
            local_visibility = "mixed_or_unknown"
            event_delivery = ""
        elif block_type in {"action", "stage_direction"}:
            compiled = compile_action_line(text.lstrip("△▲").strip())
            tags = list(compiled["directionTags"])
            local_visibility = str(compiled["visibilitySemantics"])
            if (
                block_type == "stage_direction"
                and local_visibility == "direct_visual_candidate"
                and not tags
            ):
                local_visibility = "mixed_or_unknown"
        modalities = _modalities(local_visibility, tags)
        clauses.append({
            "spanId": clause_id,
            "clauseId": clause_id,
            "parentSpanId": None,
            "spanKind": "CLAUSE",
            "blockId": block_id,
            "blockOrdinal": block_ordinal,
            "ordinal": clause_ordinal,
            "semanticStart": start,
            "semanticEnd": end,
            "sourceStart": source_origin + start,
            "sourceEnd": source_origin + end,
            "diagnostics": diagnostics if clause_ordinal == 1 else [],
        })
        events.append({
            "spanId": event_id,
            "eventId": event_id,
            "parentSpanId": clause_id,
            "clauseId": clause_id,
            "spanKind": "EVENT",
            "blockId": block_id,
            "blockOrdinal": block_ordinal,
            "ordinal": 1,
            "semanticStart": start,
            "semanticEnd": end,
            "sourceStart": source_origin + start,
            "sourceEnd": source_origin + end,
            "tags": tags,
            "visibility": local_visibility,
            "delivery": event_delivery or None,
            "modalities": modalities,
            "diagnostics": [],
        })
        assertion_ordinal = 0
        for modality in modalities:
            assertion_ordinal += 1
            assertions.append({
                "assertionId": f"{event_id}:local:A{assertion_ordinal:03d}",
                "spanId": event_id,
                "eventId": event_id,
                "subjectKey": None,
                "producer": "LOCAL_RULE",
                "authority": "ADVISORY",
                "predicate": "EVENT_MODALITY",
                "value": modality,
                "stance": "SUPPORT",
                "producerVersion": f"clause-evidence-v{CLAUSE_EVIDENCE_VERSION}",
            })
        if event_delivery:
            assertion_ordinal += 1
            assertions.append({
                "assertionId": f"{event_id}:parser:A{assertion_ordinal:03d}",
                "spanId": event_id,
                "eventId": event_id,
                "subjectKey": None,
                "producer": "PARSER_RULE",
                "authority": "HARD" if event_delivery != "in_scene" else "ADVISORY",
                "predicate": "DELIVERY",
                "value": event_delivery,
                "stance": "SUPPORT",
                "producerVersion": f"clause-evidence-v{CLAUSE_EVIDENCE_VERSION}",
            })
    if "".join(
        semantic[row["semanticStart"]:row["semanticEnd"]]
        for row in clauses
    ) != semantic:
        raise AssertionError("Compiled clauses do not reconstruct Block semantic text")
    return {
        "blockId": block_id,
        "blockOrdinal": block_ordinal,
        "sourceText": source,
        "semanticText": semantic,
        "sourceOrigin": source_origin,
        "clauses": clauses,
        "events": events,
        "arguments": [],
        "assertions": assertions,
        "diagnostics": diagnostics,
    }


def _argument_for_mention(
    mention: Mapping[str, Any],
    *,
    block: Mapping[str, Any],
    block_events: Sequence[dict[str, Any]],
    argument_ordinal: int,
) -> dict[str, Any] | None:
    start = mention.get("charStart")
    end = mention.get("charEnd")
    if not isinstance(start, int) or not isinstance(end, int) or start < 0 or end <= start:
        return None
    origin = int(block["sourceOrigin"])
    # Deterministic-ledger offsets are source-relative.  Only mapping callers
    # may still provide offsets relative to the semantic region.
    source_start = start
    source_end = end
    containing = next((
        event for event in block_events
        if int(event["sourceStart"]) <= source_start
        and source_end <= int(event["sourceEnd"])
    ), None)
    if containing is None:
        source_start, source_end = origin + start, origin + end
        containing = next((
            event for event in block_events
            if int(event["sourceStart"]) <= source_start
            and source_end <= int(event["sourceEnd"])
        ), None)
    if containing is None:
        return None
    argument_id = f"{containing['eventId']}:G{argument_ordinal:03d}"
    return {
        "spanId": argument_id,
        "argumentId": argument_id,
        "parentSpanId": containing["eventId"],
        "eventId": containing["eventId"],
        "spanKind": "ARGUMENT",
        "blockId": containing["blockId"],
        "blockOrdinal": containing["blockOrdinal"],
        "ordinal": argument_ordinal,
        "semanticStart": source_start - origin,
        "semanticEnd": source_end - origin,
        "sourceStart": source_start,
        "sourceEnd": source_end,
        "subjectKey": (
            str(mention["candidateKey"])
            if str(mention.get("candidateKey", "")).startswith("seed_")
            else None
        ),
        "candidateKey": str(mention.get("candidateKey") or "") or None,
        "role": ",".join(str(value) for value in mention.get("typeHints") or []),
        "producer": "LOCAL_RULE",
        "diagnostics": [],
    }


def compile_packet_semantics(
    blocks: Iterable[object],
    *,
    candidate_mentions: Iterable[Mapping[str, Any]] = (),
) -> dict[str, Any]:
    """Compile the single reusable Packet semantic object."""

    block_rows: list[dict[str, Any]] = []
    clauses: list[dict[str, Any]] = []
    events: list[dict[str, Any]] = []
    assertions: list[dict[str, Any]] = []
    for block_ordinal, block in enumerate(blocks, 1):
        compiled = compile_block_clause_evidence(block, block_ordinal=block_ordinal)
        block_rows.append(compiled)
        clauses.extend(compiled["clauses"])
        events.extend(compiled["events"])
        assertions.extend(compiled["assertions"])

    events_by_block: dict[int, list[dict[str, Any]]] = {}
    blocks_by_ordinal = {int(row["blockOrdinal"]): row for row in block_rows}
    for event in events:
        events_by_block.setdefault(int(event["blockOrdinal"]), []).append(event)
    arguments: list[dict[str, Any]] = []
    argument_counts: dict[str, int] = {}
    for mention in candidate_mentions:
        block_ordinal = int(mention.get("blockOrdinal") or 0)
        block = blocks_by_ordinal.get(block_ordinal)
        if block is None:
            continue
        event_rows = events_by_block.get(block_ordinal, [])
        if not event_rows:
            continue
        argument = _argument_for_mention(
            mention,
            block=block,
            block_events=event_rows,
            argument_ordinal=1,
        )
        if argument is None:
            continue
        event_id = str(argument["eventId"])
        next_ordinal = argument_counts.get(event_id, 0) + 1
        argument["spanId"] = f"{event_id}:G{next_ordinal:03d}"
        argument["argumentId"] = argument["spanId"]
        argument["ordinal"] = next_ordinal
        argument_counts[event_id] = next_ordinal
        arguments.append(argument)

    return {
        "clauseEvidenceVersion": CLAUSE_EVIDENCE_VERSION,
        "semanticSchemaVersion": SEMANTIC_SCHEMA_VERSION,
        "semanticResolverVersion": SEMANTIC_RESOLVER_VERSION,
        "observationWireVersion": OBSERVATION_WIRE_VERSION,
        "blocks": block_rows,
        "clauses": clauses,
        "events": events,
        "arguments": arguments,
        "assertions": assertions,
        "eventOrdinals": {
            str(row["eventId"]): index for index, row in enumerate(events, 1)
        },
        "clauseOrdinals": {
            str(row["clauseId"]): index for index, row in enumerate(clauses, 1)
        },
    }


def compile_packet_clause_evidence(
    blocks: Iterable[object],
) -> dict[str, list[dict[str, Any]]]:
    """Return the Clause/Event/Assertion subset used by narrow callers."""

    compiled = compile_packet_semantics(blocks)
    return {
        "clauses": compiled["clauses"],
        "events": compiled["events"],
        "assertions": compiled["assertions"],
    }


__all__ = [
    "CLAUSE_EVIDENCE_VERSION",
    "OBSERVATION_WIRE_VERSION",
    "SEMANTIC_RESOLVER_VERSION",
    "SEMANTIC_SCHEMA_VERSION",
    "compile_block_clause_evidence",
    "compile_packet_clause_evidence",
    "compile_packet_semantics",
    "semantic_text_and_source_origin",
    "split_clause_spans",
    "split_clause_spans_with_diagnostics",
]
