from __future__ import annotations

import hashlib
from collections import defaultdict
from copy import deepcopy
from typing import Any

from .store import EvidenceStore


def apply_identity_partition(
    store: EvidenceStore,
    rows: list[dict[str, Any]],
    case: dict[str, Any],
    alternative: dict[str, Any],
    *,
    entity_run_id: str,
    form_run_id: str,
) -> list[dict[str, Any]]:
    """Project one audited CP-SAT partition without rewriting source facts."""

    if alternative.get("caseOptionId") == "keep_partition":
        return rows
    groups = alternative.get("partition")
    if not isinstance(groups, list) or not groups:
        raise ValueError("Identity review alternative has no concrete partition")
    group_by_subject: dict[str, tuple[str, ...]] = {}
    for raw_group in groups:
        group = tuple(sorted(str(value) for value in raw_group))
        if not group or any(member in group_by_subject for member in group):
            raise ValueError("Identity review partition has empty or duplicate members")
        for member in group:
            group_by_subject[member] = group
    subject_to_entity = {
        str(row[0]): str(row[1]) for row in store.connection.execute(
            "SELECT subject_id, entity_id FROM entity_memberships WHERE run_id = ?",
            [entity_run_id],
        ).fetchall()
    }
    impacted_entities = {
        subject_to_entity[member] for member in group_by_subject if member in subject_to_entity
    }
    participants = {
        str(row.get("objectId")): row
        for row in case.get("participants", []) if isinstance(row, dict)
    }
    result: list[dict[str, Any]] = []
    case_id = str(case.get("reviewCaseId") or "")
    for row in rows:
        if row["internalEntityId"] not in impacted_entities and row["sourceEntityId"] not in impacted_entities:
            result.append(row)
            continue
        appearances = store.connection.execute(
            """
            SELECT a.subject_id, a.episode, a.order_in_episode
            FROM form_evidence_links fel
            JOIN appearances a ON a.appearance_id = fel.appearance_id
            WHERE fel.run_id = ? AND fel.form_id = ?
            ORDER BY a.episode, a.order_in_episode, a.appearance_id
            """,
            [form_run_id, row["formId"]],
        ).fetchall()
        occurrences: defaultdict[tuple[str, ...], list[tuple[int, int]]] = defaultdict(list)
        for subject_id, episode, order in appearances:
            group = group_by_subject.get(str(subject_id))
            if group:
                occurrences[group].append((int(episode), int(order)))
        if not occurrences:
            result.append(row)
            continue
        for group, group_occurrences in sorted(occurrences.items()):
            copy = deepcopy(row)
            group_key = "\0".join(group)
            suffix = hashlib.sha256(
                f"{case_id}\0{group_key}\0{row['internalAssetId']}".encode("utf-8")
            ).hexdigest()[:12]
            entity_id = "ENT-REVIEW-" + hashlib.sha256(
                f"{case_id}\0{group_key}".encode("utf-8")
            ).hexdigest()[:16]
            member_participants = [participants[value] for value in group if value in participants]
            names = [str(value.get("name") or "") for value in member_participants if value.get("name")]
            aliases = sorted({
                str(alias) for value in member_participants
                for alias in value.get("aliases", []) if str(alias)
            })
            copy["internalAssetId"] = f"{row['internalAssetId']}:review:{suffix}"
            copy["internalEntityId"] = entity_id
            copy["sourceEntityId"] = entity_id
            if names:
                copy["canonicalSurface"] = names[0]
                copy["assetName"] = names[0]
            copy["aliases"] = aliases or copy["aliases"]
            copy["occurrenceRows"] = sorted(set(group_occurrences))
            copy["firstEpisode"], copy["firstOrder"] = copy["occurrenceRows"][0]
            result.append(copy)
    return result


__all__ = ["apply_identity_partition"]
