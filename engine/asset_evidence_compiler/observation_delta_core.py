"""Internal Observation receipt construction shared by Wire V3.

The model emits only semantic atoms and short visual cues.  Stable screenplay
text, evidence IDs, explanatory statements and audit wording are rebuilt from
the packet before the canonical receipt validator and store see the data.  This
module is not an accepted wire contract; only Observation Wire V3 is public to
new Runs.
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


DELTA_CORE_SCHEMA_VERSION = 1
DELTA_CORE_CONTRACT = "observation_delta_core"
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
_DIALOGUE_LINE_RE = re.compile(r"^[\s△▲]*([^:：]{1,40})[:：](.*)$")
_HONORIFIC_VOCATIVE_RE = re.compile(
    r"^\s*[（(【\[]?"
    r"(?P<surname>[\u3400-\u9fff]{1,2}?)"
    r"(?P<title>先生|女士|小姐|师傅|老师|老板|队长|主任|局长|馆长|医生|警官)"
    r"[）)】\]]?\s*[，,!！：:]"
)


def observation_delta_core_schema(packet: object) -> dict[str, Any]:
    """Build the packet-bound, least-privilege Observation output schema.

    Deterministic seed keys are exposed only as references.  The only mutable
    operation on them is an enrichment, and only actor seeds whose local
    category is unknown may receive a semantic category classification.
    """

    schema = deepcopy(json.loads(
        Path(__file__).with_name("observation-delta-core.schema.json")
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
    # Structured output must constrain every subject reference to the actual
    # packet namespace.  A fact value such as "第七信使" is prose, not a
    # subject key; allowing arbitrary strings merely postpones the same error
    # until rehydration.  New observations cannot be enumerated in advance, so
    # they retain the contract's reserved ``new_`` namespace.
    subject_reference = {
        "anyOf": [
            {"type": "string", "enum": seed_keys or ["__no_seed__"]},
            {"type": "string", "pattern": "^new_[A-Za-z0-9_-]+$"},
        ]
    }
    nullable_subject_reference = {
        "anyOf": [{"type": "null"}, *subject_reference["anyOf"]]
    }
    schema["$defs"]["fact"]["properties"]["s"] = nullable_subject_reference
    schema["$defs"]["relation"]["properties"]["s"] = subject_reference
    schema["$defs"]["relation"]["properties"]["t"] = subject_reference
    schema["$defs"]["event"]["properties"]["s"] = subject_reference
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


def _speaker_vocative_alias_reason(
    subject_surface: str,
    alias_text: str,
    ordinals: list[int],
    packet: dict[str, Any],
) -> str | None:
    """Reject a leading vocative misattached to the dialogue speaker.

    In ``周小满：灰雀！……`` the token ``灰雀`` addresses somebody else; it
    is not an alias of ``周小满``.  This is screenplay grammar, so it belongs to
    deterministic receipt rehydration rather than an identity Agent.  If any
    cited block is not this exact self-vocative pattern, the evidence is left
    for normal identity adjudication instead of being discarded here.
    """

    blocks = list(packet.get("block_metadata") or [])
    if not blocks:
        return None

    normalized_subject = "".join(subject_surface.split()).casefold()
    normalized_alias = "".join(alias_text.split()).casefold()
    if not normalized_subject or not normalized_alias:
        return None

    matched = 0
    for ordinal in ordinals:
        if not 1 <= ordinal <= len(blocks):
            return None
        block = blocks[ordinal - 1]
        if block.get("block_type") not in {"dialogue", "voice_dialogue"}:
            return None
        speaker = "".join(str(block.get("speaker") or "").split()).casefold()
        if speaker != normalized_subject:
            return None
        source = str(block.get("source_text", block.get("raw_text", "")))
        dialogue = _DIALOGUE_LINE_RE.match(source)
        utterance = dialogue.group(2) if dialogue else source
        vocative = re.match(
            rf"^\s*[（(【\[]?{re.escape(alias_text)}[）)】\]]?\s*[，,!！?？：:]",
            utterance,
        )
        if vocative is None:
            return None
        matched += 1

    if matched == len(ordinals):
        return (
            f"“{alias_text}”在引用对白中是说话人“{subject_surface}”句首的呼语，"
            "指向被称呼者，不能作为说话人自身的稳定别名。"
        )
    return None


def _speaker_asset_reference_alias_reason(
    subject_surface: str,
    alias_text: str,
    ordinals: list[int],
    packet: dict[str, Any],
    non_actor_surfaces: set[str],
) -> str | None:
    """Reject ``苏绮：零点镜片。`` as an alias of the speaker.

    A one-phrase dialogue line can name an object without vocative punctuation.
    It is only safe to resolve this locally when the same wire/ledger already
    declares that phrase as a non-actor subject.  Otherwise the alias remains
    available to normal identity adjudication.
    """

    normalized_alias = "".join(alias_text.split()).casefold()
    normalized_subject = "".join(subject_surface.split()).casefold()
    if not normalized_alias or normalized_alias not in non_actor_surfaces:
        return None
    blocks = list(packet.get("block_metadata") or [])
    if not blocks:
        return None
    for ordinal in ordinals:
        if not 1 <= ordinal <= len(blocks):
            return None
        block = blocks[ordinal - 1]
        if block.get("block_type") not in {"dialogue", "voice_dialogue"}:
            return None
        speaker = "".join(str(block.get("speaker") or "").split()).casefold()
        if speaker != normalized_subject:
            return None
        source = str(block.get("source_text", block.get("raw_text", "")))
        dialogue = _DIALOGUE_LINE_RE.match(source)
        utterance = dialogue.group(2) if dialogue else source
        if re.fullmatch(
            rf"\s*[“\"‘']?{re.escape(alias_text)}[”\"’']?\s*[。.!！?？…]*\s*",
            utterance,
        ) is None:
            return None
    return (
        f"“{alias_text}”在说话人“{subject_surface}”的对白中是已登记的非人物主体名，"
        "不能作为说话人自身的稳定别名。"
    )


def _deterministic_honorific_aliases(
    packet: dict[str, Any],
    seeds: list[dict[str, Any]],
) -> list[tuple[str, str, int]]:
    """Resolve an unambiguous in-scene surname honorific from screenplay grammar.

    ``苏绮：沈先生，……`` names the addressee, not the speaker.  When exactly
    one directly present actor in that scene has the matching surname, the
    compiler can preserve the vocative as that actor's alias without asking an
    Agent to rediscover dialogue syntax.  Multiple matching actors deliberately
    produce no local link.
    """

    blocks = list(packet.get("block_metadata") or [])
    if not blocks:
        return []
    actor_seeds_by_scene: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for seed in seeds:
        if seed["domain"] == "actor" and seed["presenceMode"] == "direct":
            actor_seeds_by_scene[str(seed["sceneId"])].append(seed)

    resolved: list[tuple[str, str, int]] = []
    for ordinal, block in enumerate(blocks, 1):
        if block.get("block_type") != "dialogue":
            continue
        source = str(block.get("source_text", block.get("raw_text", "")))
        dialogue = _DIALOGUE_LINE_RE.match(source)
        utterance = dialogue.group(2) if dialogue else source
        match = _HONORIFIC_VOCATIVE_RE.match(utterance)
        if match is None:
            continue
        surname = match.group("surname")
        alias = surname + match.group("title")
        normalized_speaker = "".join(str(block.get("speaker") or "").split()).casefold()
        candidates = []
        for seed in actor_seeds_by_scene.get(str(block.get("scene_id") or ""), []):
            normalized_name = "".join(str(seed["name"]).split()).casefold()
            if normalized_name == normalized_speaker or normalized_name == alias.casefold():
                continue
            if normalized_name.startswith(surname.casefold()):
                candidates.append(seed)
        if len(candidates) == 1:
            resolved.append((candidates[0]["key"], alias, ordinal))
    return resolved


def rehydrate_delta_core_receipt(
    wire: dict[str, Any],
    packet: dict[str, Any],
    *,
    scoped_semantic_authority: bool = False,
) -> dict[str, Any]:
    if wire.get("v") != DELTA_CORE_SCHEMA_VERSION or wire.get("k") != DELTA_CORE_CONTRACT:
        raise ValueError("unsupported internal observation delta core")
    if wire.get("p") != packet["packet_id"]:
        raise ValueError("observation delta core packetId mismatch")
    by_ordinal, text_by_ordinal = _block_maps(packet)
    references: dict[str, set[int]] = defaultdict(set)
    subjects_by_key: dict[str, dict[str, Any]] = {}
    presences: list[dict[str, Any]] = []
    presence_counts: dict[str, int] = defaultdict(int)
    local_exclusions: list[dict[str, Any]] = []
    ledger = build_deterministic_ledger(packet)
    seeds = ledger["seeds"]
    seed_by_key = {seed["key"]: seed for seed in seeds}
    non_actor_surfaces = {
        "".join(seed["name"].split()).casefold()
        for seed in seeds
        if seed["domain"] != "actor"
    }
    for observation in wire["o"]:
        if observation["d"] == "actor":
            continue
        non_actor_surfaces.add("".join(observation["n"].split()).casefold())
        non_actor_surfaces.update(
            "".join(alias["t"].split()).casefold() for alias in observation["a"]
        )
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
        subject_surface: str,
        subject_domain: str,
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        aliases = []
        for alias in row["a"]:
            alias_ids = _ids(alias["b"], by_ordinal)
            rejection_reason = _contextual_alias_reason(
                alias["t"], alias["b"], text_by_ordinal, packet
            )
            rejection_reason = rejection_reason or _speaker_vocative_alias_reason(
                subject_surface, alias["t"], alias["b"], packet
            )
            if subject_domain == "actor":
                rejection_reason = rejection_reason or _speaker_asset_reference_alias_reason(
                    subject_surface, alias["t"], alias["b"], packet, non_actor_surfaces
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
        subject_surface: str,
        subject_domain: str,
        seed: dict[str, Any] | None = None,
    ) -> None:
        for appearance in row["p"]:
            # One new subject may recur in several scenes.  The wire stays compact
            # by allowing one appearance atom to cite all of those mentions; the
            # compiler-owned block map is authoritative for turning it back into
            # scene-local appearances.  Deterministic seeds remain scene-local.
            ordinals_by_scene: dict[str, list[int]] = defaultdict(list)
            for ordinal in appearance["b"]:
                block_id = _ids([ordinal], by_ordinal)[0]
                ordinals_by_scene[block_id.rsplit("-B", 1)[0]].append(ordinal)
            if seed is not None and set(ordinals_by_scene) != {seed["sceneId"]}:
                raise ValueError(
                    f"deterministic seed appearance escapes its scene: {subject_key}"
                )

            for expected_scene_id, scene_ordinals in ordinals_by_scene.items():
                evidence_ids = _ids(scene_ordinals, by_ordinal)
                if scoped_semantic_authority:
                    # V3 already validates the Event, Subject and Scene and
                    # records a DECISIVE assertion.  The broad Block hint is
                    # advisory in that mode and must not veto Agent semantics.
                    scene_id = expected_scene_id
                else:
                    try:
                        scene_id = validate_appearance_evidence(
                            packet,
                            subject_key=subject_key,
                            subject_surface=subject_surface,
                            subject_domain=subject_domain,
                            presence_mode=appearance["m"],
                            ordinals=scene_ordinals,
                        )
                    except ValueError as error:
                        # The compiler is authoritative about an audio-only block.
                        # Keeping this atom would create a false visual asset, whereas
                        # discarding it preserves the identity/world mention.
                        if "incompatible with compiler visibility" not in str(error):
                            raise
                        local_exclusions.append({
                            "item": f"视觉出现：{subject_key}",
                            "reason": "引用仅支持声音或非视觉呈现，不能建立视觉 appearance。",
                            "evidenceBlockIds": evidence_ids,
                        })
                        continue
                if scene_id != expected_scene_id:
                    raise ValueError("compiler scene partition mismatch")
                references[subject_key].update(scene_ordinals)
                visual_facts = []
                for cue in appearance["q"]:
                    cue_ordinals = [
                        ordinal for ordinal in cue["b"]
                        if by_ordinal.get(ordinal, "").rsplit("-B", 1)[0] == scene_id
                    ]
                    if not cue_ordinals:
                        continue
                    cue_ids = _ids(cue_ordinals, by_ordinal)
                    visual_facts.append({
                        "dimension": cue["d"],
                        "formRelevant": cue["d"] in FORM_RELEVANT_CUE_DIMENSIONS,
                        "statement": cue["q"],
                        "evidenceBlockIds": cue_ids,
                    })
                    references[subject_key].update(cue_ordinals)
                first_ordinal = min(scene_ordinals)
                presence_counts[subject_key] += 1
                presences.append({
                    "presenceKey": f"{subject_key}:p{presence_counts[subject_key]}",
                    "subjectKey": subject_key,
                    "sceneId": scene_id,
                    "orderInPacket": first_ordinal, "presenceMode": appearance["m"],
                    "requiresIndependentReference": False, "productionReason": None,
                    "visualFacts": visual_facts, "evidenceBlockIds": evidence_ids,
                })

    # JSON Schema can constrain the seed-key enum but cannot express uniqueness
    # by an object property. A model may therefore emit two valid overlays for
    # one seed (for example an alias atom and a wardrobe atom). Collapse those
    # atoms locally; semantic/evidence conflicts still fail below.
    merged_enhancements: dict[str, dict[str, Any]] = {}
    for enhancement in wire["h"]:
        subject_key = enhancement["k"]
        target = merged_enhancements.setdefault(subject_key, {
            "k": subject_key, "a": [], "i": [], "m": [], "p": [],
        })
        for field in ("a", "i", "p"):
            existing = {
                json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
                for value in target[field]
            }
            for value in enhancement[field]:
                signature = json.dumps(
                    value, ensure_ascii=False, sort_keys=True, separators=(",", ":")
                )
                if signature not in existing:
                    target[field].append(value)
                    existing.add(signature)
        target["m"] = sorted(set(target["m"]) | set(enhancement["m"]))

    enhancement_keys: set[str] = set()
    for enhancement in merged_enhancements.values():
        subject_key = enhancement["k"]
        if subject_key not in seed_by_key:
            raise ValueError(f"seed enhancement references unknown seed: {subject_key}")
        enhancement_keys.add(subject_key)
        aliases, anchors = semantic_additions(
            enhancement,
            subject_key=subject_key,
            subject_surface=seed_by_key[subject_key]["name"],
            subject_domain=seed_by_key[subject_key]["domain"],
        )
        subject = subjects_by_key[subject_key]
        subject["aliases"].extend(aliases)
        subject["identityAnchors"].extend(anchors)
        append_appearances(
            enhancement,
            subject_key=subject_key,
            subject_surface=seed_by_key[subject_key]["name"],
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
        aliases, anchors = semantic_additions(
            observation,
            subject_key=subject_key,
            subject_surface=observation["n"],
            subject_domain=observation["d"],
        )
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
            subject_surface=observation["n"],
            subject_domain=observation["d"],
        )
    for subject_key, alias, ordinal in _deterministic_honorific_aliases(packet, seeds):
        subject = subjects_by_key[subject_key]
        normalized_alias = "".join(alias.split()).casefold()
        if any(
            "".join(str(row["text"]).split()).casefold() == normalized_alias
            for row in subject["aliases"]
        ):
            continue
        subject["aliases"].append({
            "text": alias,
            "evidenceBlockIds": _ids([ordinal], by_ordinal),
        })
        references[subject_key].add(ordinal)
    for seed in seeds:
        if seed["presenceMode"] != "direct":
            continue
        subject_key = seed["key"]
        if any(
            row["subjectKey"] == subject_key and row["sceneId"] == seed["sceneId"]
            for row in presences
        ):
            continue
        if not scoped_semantic_authority:
            validate_appearance_evidence(
                packet,
                subject_key=subject_key,
                subject_surface=seed["name"],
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
