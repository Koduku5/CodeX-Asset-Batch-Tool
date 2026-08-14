"""Deterministically build formal cumulative assets from resolved groups."""

from __future__ import annotations

from collections import defaultdict
from typing import Iterable

from asset_coreference_contracts import (
    ASSET_ID_PREFIXES,
    COREF_CATEGORIES,
    FACTION_CATEGORIES,
    SUBJECT_CATEGORIES,
    fail,
    normalized_text,
)
from asset_coreference_decisions import (  # noqa: F401
    resolved_groups,
    validate_case_decision,
)
from asset_coreference_retrieval import SUBJECT_PRIORITY
from delivery_validation_support import clean_text


def merge_text(values: Iterable[object]) -> str:
    result, seen = [], set()
    for value in values:
        text, key = clean_text(value), normalized_text(value)
        if text and key not in seen:
            seen.add(key)
            result.append(text)
    return "；".join(result)


def _formal_category(records: list[dict[str, object]], preferred: dict[str, object]) -> str:
    categories = {record["category"] for record in records}
    if len(categories) == 1:
        return next(iter(categories))
    if not categories.issubset(SUBJECT_CATEGORIES):
        fail("正式资产组不得跨场景或道具类别")
    if preferred["category"] != "extras":
        return preferred["category"]
    return min(categories, key=lambda value: SUBJECT_PRIORITY[value])


def _candidate_rank(candidate: dict[str, object]) -> tuple[int, int, int, str]:
    evidence_count = sum(
        len(item.get("evidenceBlockIds", []))
        for field in ("explicitIdentityLinks", "mentions")
        for item in candidate.get(field, [])
    )
    return (
        evidence_count,
        int(candidate["episode"]),
        -int(candidate["firstRequiredOrder"]),
        candidate["candidateId"],
    )


def _canonical_choice(
    member_ids: list[str],
    choices: list[tuple[set[str], str, str]],
    by_id: dict[str, dict[str, object]],
) -> tuple[dict[str, object], str]:
    options = [
        (by_id[canonical_id], canonical_name)
        for choice_ids, canonical_id, canonical_name in choices
        if canonical_id in member_ids and choice_ids.intersection(member_ids)
    ]
    if not options:
        preferred = by_id[member_ids[0]]
        return preferred, preferred["proposedName"]
    return max(options, key=lambda item: _candidate_rank(item[0]))


def _identity_bucket(records: list[dict[str, object]]) -> str:
    categories = {record["category"] for record in records}
    return "subjects" if categories.issubset(SUBJECT_CATEGORIES) else next(iter(categories))


def _form_qualifier(entity_name: str, form_name: str, earliest: dict[str, object]) -> str:
    if normalized_text(entity_name) == normalized_text(form_name):
        return f"第{earliest['episode']}集第{earliest['firstRequiredOrder']}项视觉形态"
    display = clean_text(form_name)
    if display.startswith(entity_name):
        remainder = display[len(entity_name):].strip()
        if len(remainder) >= 2 and remainder[0] in "（(" and remainder[-1] in "）)":
            remainder = remainder[1:-1].strip()
        if remainder:
            return remainder
    return display


def build_formal_assets(
    candidates: Iterable[dict[str, object]],
    entity_groups: Iterable[Iterable[str]],
    visual_groups: Iterable[Iterable[str]],
    decisions: Iterable[dict[str, object]],
) -> tuple[dict[str, list[dict[str, object]]], dict[str, str], dict[str, str]]:
    records = list(candidates)
    by_id = {candidate["candidateId"]: candidate for candidate in records}
    entity_choices: list[tuple[set[str], str, str]] = []
    form_choices: list[tuple[set[str], str, str]] = []
    for decision in decisions:
        for entity in decision["entities"]:
            entity_choices.append((
                set(entity["candidateIds"]),
                entity["canonicalCandidateId"],
                entity["canonicalName"],
            ))
            for form in entity["visualForms"]:
                form_choices.append((
                    set(form["candidateIds"]),
                    form["canonicalCandidateId"],
                    form["canonicalName"],
                ))

    entity_prepared = []
    for group in entity_groups:
        member_ids = sorted(set(group), key=lambda candidate_id: (
            by_id[candidate_id]["episode"], by_id[candidate_id]["firstRequiredOrder"], candidate_id,
        ))
        members = [by_id[candidate_id] for candidate_id in member_ids]
        earliest = members[0]
        preferred, canonical_name = _canonical_choice(
            member_ids, entity_choices, by_id,
        )
        entity_prepared.append({
            "memberIds": member_ids,
            "members": members,
            "earliest": earliest,
            "preferred": preferred,
            "canonicalName": canonical_name,
            "bucket": _identity_bucket(members),
        })
    entity_prepared.sort(key=lambda item: (
        item["earliest"]["episode"], item["earliest"]["firstRequiredOrder"],
        item["earliest"]["candidateId"],
    ))

    # Entity IDs are type-neutral because one subject can move between the
    # character, creature, and extra visual-production routes.
    entity_by_candidate: dict[str, int] = {}
    canonical_owners = defaultdict(list)
    for entity_index, entity in enumerate(entity_prepared, start=1):
        entity["entityId"] = f"ENTITY-{entity_index:06d}"
        for candidate_id in entity["memberIds"]:
            entity_by_candidate[candidate_id] = entity_index - 1
        canonical_owners[(entity["bucket"], normalized_text(entity["canonicalName"]))].append(
            entity_index - 1,
        )
    used_entity_names = set()
    for entity in entity_prepared:
        base = entity["canonicalName"]
        if len(canonical_owners[(entity["bucket"], normalized_text(base))]) > 1:
            earliest = entity["earliest"]
            base = f"{base}（第{earliest['episode']}集第{earliest['firstRequiredOrder']}项实体）"
        display, suffix = base, 2
        while (entity["bucket"], normalized_text(display)) in used_entity_names:
            display = f"{base}（{suffix}）"
            suffix += 1
        entity["displayName"] = display
        used_entity_names.add((entity["bucket"], normalized_text(display)))

    form_prepared = []
    forms_per_entity = defaultdict(list)
    for group in visual_groups:
        member_ids = sorted(set(group), key=lambda candidate_id: (
            by_id[candidate_id]["episode"], by_id[candidate_id]["firstRequiredOrder"], candidate_id,
        ))
        entity_indexes = {entity_by_candidate[candidate_id] for candidate_id in member_ids}
        if len(entity_indexes) != 1:
            fail("正式视觉形态不得跨越不同实体")
        entity_index = next(iter(entity_indexes))
        members = [by_id[candidate_id] for candidate_id in member_ids]
        earliest = members[0]
        preferred, canonical_name = _canonical_choice(member_ids, form_choices, by_id)
        prepared = {
            "entityIndex": entity_index,
            "memberIds": member_ids,
            "members": members,
            "earliest": earliest,
            "preferred": preferred,
            "canonicalName": canonical_name,
            "category": _formal_category(members, preferred),
        }
        form_prepared.append(prepared)
        forms_per_entity[entity_index].append(prepared)
    form_prepared.sort(key=lambda item: (
        list(COREF_CATEGORIES).index(item["category"]),
        item["earliest"]["episode"], item["earliest"]["firstRequiredOrder"],
        item["earliest"]["candidateId"],
    ))

    # Names and aliases are owned at entity level. They may be shared by visual
    # forms of the same entity, but never silently shared across entities.
    token_owners = defaultdict(set)
    for entity_index, entity in enumerate(entity_prepared):
        for member in entity["members"]:
            for value in (member["proposedName"], *member.get("aliases", [])):
                token = normalized_text(value)
                if token:
                    token_owners[(entity["bucket"], token)].add(entity_index)
    ambiguous_tokens = {
        key for key, owners in token_owners.items() if len(owners) > 1
    }
    result = {category: [] for category in COREF_CATEGORIES}
    candidate_to_asset = {}
    candidate_to_entity = {
        candidate_id: entity_prepared[entity_index]["entityId"]
        for candidate_id, entity_index in entity_by_candidate.items()
    }
    sequence_by_category = {category: 1 for category in COREF_CATEGORIES}
    order_by_episode_category = defaultdict(int)
    used_asset_names = set()
    for form in form_prepared:
        category = form["category"]
        earliest = form["earliest"]
        preferred = form["preferred"]
        member_ids = form["memberIds"]
        members = form["members"]
        entity = entity_prepared[form["entityIndex"]]
        entity_forms = forms_per_entity[form["entityIndex"]]
        primary = next((
            item for item in entity_forms
            if entity["preferred"]["candidateId"] in item["memberIds"]
        ), min(entity_forms, key=lambda item: (
            item["earliest"]["episode"], item["earliest"]["firstRequiredOrder"],
            item["earliest"]["candidateId"],
        )))
        if len(entity_forms) == 1 or form is primary:
            base_name = entity["displayName"]
        else:
            qualifier = _form_qualifier(
                entity["canonicalName"], form["canonicalName"], earliest,
            )
            base_name = f"{entity['displayName']}（{qualifier}）"
        asset_name, suffix = base_name, 2
        while (entity["bucket"], normalized_text(asset_name)) in used_asset_names:
            asset_name = f"{base_name}（{suffix}）"
            suffix += 1
        used_asset_names.add((entity["bucket"], normalized_text(asset_name)))
        aliases, alias_seen = [], {normalized_text(asset_name)}
        for record in entity["members"]:
            for value in [record["proposedName"], *record.get("aliases", [])]:
                key = normalized_text(value)
                if key and (entity["bucket"], key) not in ambiguous_tokens and key not in alias_seen:
                    alias_seen.add(key)
                    aliases.append(clean_text(value))
        sequence = sequence_by_category[category]
        sequence_by_category[category] += 1
        order_key = (category, earliest["episode"])
        order_by_episode_category[order_key] += 1
        asset_id = f"{ASSET_ID_PREFIXES[category]}-{sequence:03d}-EP{earliest['episode']}"
        faction = clean_text(preferred.get("faction"))
        if category in FACTION_CATEGORIES and not faction:
            faction = next((clean_text(record.get("faction")) for record in members if clean_text(record.get("faction"))), "未明确｜未明确")
        formal = {
            "entityId": entity["entityId"],
            "assetId": asset_id,
            "assetName": asset_name,
            "productionNotes": None,
            "scriptSetting": merge_text(record["scriptSetting"] for record in members),
            "inferenceBasis": None,
            "aliases": aliases,
            **({"faction": faction} if category in FACTION_CATEGORIES else {}),
            "firstRequiredEpisode": earliest["episode"],
            # Candidate order is category-local. A cross-category subject merge can
            # upgrade extras into characters, so formal order is compacted again.
            "firstRequiredOrder": order_by_episode_category[order_key],
        }
        result[category].append(formal)
        for candidate_id in member_ids:
            candidate_to_asset[candidate_id] = asset_id
    return result, candidate_to_asset, candidate_to_entity


def character_appearance_statistics(
    candidates: Iterable[dict[str, object]],
    candidate_to_asset: dict[str, str],
    candidate_to_entity: dict[str, str],
) -> list[dict[str, object]]:
    entity_assets = defaultdict(set)
    for candidate_id, entity_id in candidate_to_entity.items():
        asset_id = candidate_to_asset.get(candidate_id)
        if asset_id:
            entity_assets[entity_id].add(asset_id)
    character_entities = {
        entity_id for entity_id, asset_ids in entity_assets.items()
        if any(asset_id.startswith("CHAR-") for asset_id in asset_ids)
    }
    stats = {}
    for candidate in candidates:
        entity_id = candidate_to_entity.get(candidate["candidateId"])
        if entity_id not in character_entities:
            continue
        record = stats.setdefault(entity_id, {
            "episodes": set(), "scenes": set(), "speakingScenes": set(), "mentionOnlyScenes": set(),
        })
        for mention in candidate.get("mentions", []):
            scene_key = f"EP{candidate['episode']:04d}:{clean_text(mention.get('sceneAnchorBlockId'))}"
            if mention["presence"] in {"speaking", "silent", "visible"}:
                record["episodes"].add(candidate["episode"])
                record["scenes"].add(scene_key)
                if mention["presence"] == "speaking":
                    record["speakingScenes"].add(scene_key)
            elif mention["presence"] == "mentioned_only":
                record["mentionOnlyScenes"].add(scene_key)
    return [{
        "entityId": entity_id,
        "assetIds": sorted(entity_assets[entity_id]),
        # Kept for old readers; it is only the primary character-form asset.
        "assetId": next(
            asset_id for asset_id in sorted(entity_assets[entity_id])
            if asset_id.startswith("CHAR-")
        ),
        "episodeCount": len(record["episodes"]),
        "sceneCount": len(record["scenes"]),
        "speakingSceneCount": len(record["speakingScenes"]),
        "mentionedOnlySceneCount": len(record["mentionOnlyScenes"]),
        "episodeIds": sorted(record["episodes"]),
    } for entity_id, record in sorted(stats.items())]
