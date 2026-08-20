from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .store import EvidenceStore


SIGNIFICANT_FORM_CHANGE_KINDS = {
    "wardrobe",
    "disguise",
    "transformation",
    "deploy_fold",
    "surface_identity",
    "structural_damage",
    "damage_repair",
}


@dataclass(frozen=True, slots=True)
class VisualCaseBuildReport:
    entity_count: int
    production_candidate_entity_count: int
    dynamic_case_count: int
    significant_event_count: int
    visual_fact_variation_case_count: int
    appearance_count: int


def _evidence_rows(
    store: EvidenceStore,
    evidence_ids: set[str],
) -> list[dict[str, Any]]:
    if not evidence_ids:
        return []
    rows = store.connection.execute(
        """
        SELECT block_id, episode, scene_id, ordinal, block_type, speaker, raw_text
        FROM blocks
        WHERE block_id IN (SELECT unnest(?::VARCHAR[]))
        ORDER BY episode, scene_id, ordinal
        """,
        [sorted(evidence_ids)],
    ).fetchall()
    return [
        {
            "blockId": row[0],
            "episode": int(row[1]),
            "sceneId": row[2],
            "ordinal": int(row[3]),
            "blockType": row[4],
            "speaker": row[5],
            "rawText": row[6],
        }
        for row in rows
    ]


def build_visual_cases(
    store: EvidenceStore,
    *,
    entity_run_id: str,
) -> tuple[list[dict[str, Any]], VisualCaseBuildReport]:
    entities = store.connection.execute(
        """
        SELECT entity_id, canonical_surface, domain, aliases,
               produces_asset_candidate
        FROM entities WHERE run_id = ? ORDER BY entity_id
        """,
        [entity_run_id],
    ).fetchall()
    appearances_by_entity: dict[str, list[Any]] = {}
    for row in store.connection.execute(
        """
        SELECT em.entity_id, a.appearance_id, a.subject_id, ls.surface,
               a.episode, a.scene_id, a.order_in_episode, a.presence_mode,
               a.requires_independent_reference, a.production_reason,
               a.visual_facts, a.evidence_block_ids
        FROM entity_memberships em
        JOIN appearances a ON a.subject_id = em.subject_id
        JOIN local_subjects ls ON ls.subject_id = a.subject_id
        WHERE em.run_id = ?
        ORDER BY em.entity_id, a.episode, a.order_in_episode, a.appearance_id
        """,
        [entity_run_id],
    ).fetchall():
        appearances_by_entity.setdefault(str(row[0]), []).append(row[1:])

    events_by_entity: dict[str, list[Any]] = {}
    for row in store.connection.execute(
        """
        SELECT em.entity_id, c.event_id, c.subject_id, c.change_kind,
               c.statement, c.evidence_block_ids
        FROM entity_memberships em
        JOIN change_events c ON c.subject_id = em.subject_id
        WHERE em.run_id = ?
        ORDER BY em.entity_id, c.event_id
        """,
        [entity_run_id],
    ).fetchall():
        events_by_entity.setdefault(str(row[0]), []).append(row[1:])

    cues_by_appearance_all: dict[str, list[dict[str, Any]]] = {}
    for row in store.connection.execute(
        """
        SELECT c.appearance_id, c.cue_ordinal, c.dimension, c.form_relevant,
               c.statement, c.evidence_block_ids
        FROM appearance_visual_cues c
        JOIN appearances a ON a.appearance_id = c.appearance_id
        JOIN entity_memberships em
          ON em.run_id = ? AND em.subject_id = a.subject_id
        ORDER BY c.appearance_id, c.cue_ordinal
        """,
        [entity_run_id],
    ).fetchall():
        cues_by_appearance_all.setdefault(str(row[0]), []).append({
            "dimension": str(row[2]),
            "formRelevant": bool(row[3]),
            "statement": str(row[4]),
            "evidenceBlockIds": row[5] or [],
        })

    membership_rows = store.connection.execute(
        "SELECT subject_id, entity_id FROM entity_memberships WHERE run_id = ?",
        [entity_run_id],
    ).fetchall()
    entity_by_subject = {str(row[0]): str(row[1]) for row in membership_rows}
    members_by_entity: dict[str, set[str]] = {}
    for subject_id, member_entity_id in entity_by_subject.items():
        members_by_entity.setdefault(member_entity_id, set()).add(subject_id)
    wardrobe_by_entity: dict[str, list[tuple[Any, ...]]] = {}
    for row in store.connection.execute(
        """
        SELECT r.source_subject_id, r.target_subject_id,
               r.evidence_block_ids, source.surface, target.surface
        FROM relations r
        JOIN local_subjects source ON source.subject_id = r.source_subject_id
        JOIN local_subjects target ON target.subject_id = r.target_subject_id
        WHERE r.predicate IN ('wears', 'worn_by')
        ORDER BY r.relation_id
        """
    ).fetchall():
        source_entity = entity_by_subject.get(str(row[0]))
        target_entity = entity_by_subject.get(str(row[1]))
        if source_entity is not None:
            wardrobe_by_entity.setdefault(source_entity, []).append(tuple(row))
        if target_entity is not None and target_entity != source_entity:
            wardrobe_by_entity.setdefault(target_entity, []).append(tuple(row))

    facts_by_entity: dict[str, list[Any]] = {}
    for row in store.connection.execute(
        """
        SELECT em.entity_id, f.fact_id, f.fact_kind, f.predicate,
               f.statement, f.evidence_block_ids
        FROM entity_memberships em
        JOIN facts f ON f.subject_id = em.subject_id
        WHERE em.run_id = ? AND f.fact_kind IN ('visual', 'identity')
        ORDER BY em.entity_id, f.fact_id
        """,
        [entity_run_id],
    ).fetchall():
        facts_by_entity.setdefault(str(row[0]), []).append(row[1:])

    cases: list[dict[str, Any]] = []
    total_appearances = 0
    significant_event_count = 0
    visual_fact_variation_case_count = 0
    production_candidate_count = 0
    evidence_ids_by_case: dict[str, set[str]] = {}
    for entity_id, canonical_surface, domain, aliases, produces_candidate in entities:
        if produces_candidate:
            production_candidate_count += 1
        appearances = appearances_by_entity.get(str(entity_id), [])
        total_appearances += len(appearances)
        events = events_by_entity.get(str(entity_id), [])
        significant_events = [
            event for event in events if event[2] in SIGNIFICANT_FORM_CHANGE_KINDS
        ]
        visual_appearances = [
            appearance for appearance in appearances
            if appearance[6] in {"direct", "clear_media"}
        ]
        appearance_ids = [appearance[0] for appearance in appearances]
        cues_by_appearance: dict[str, list[dict[str, Any]]] = {
            str(appearance_id): list(cues_by_appearance_all.get(str(appearance_id), []))
            for appearance_id in appearance_ids
        }
        # Wardrobe relations are frozen script facts. Feed them into the local
        # form state machine when the compact wire omitted a duplicate cue.
        wardrobe_evidence_ids: set[str] = set()
        member_set = members_by_entity.get(str(entity_id), set())
        if member_set:
            wardrobe_rows = wardrobe_by_entity.get(str(entity_id), [])
            for source_id, _, relation_evidence, source_surface, target_surface in wardrobe_rows:
                other_surface = target_surface if source_id in member_set else source_surface
                relation_evidence = relation_evidence or []
                wardrobe_evidence_ids.update(relation_evidence)
                relation_scenes = {value.rsplit("-B", 1)[0] for value in relation_evidence}
                for appearance in appearances:
                    if appearance[6] not in {"direct", "clear_media"}:
                        continue
                    if not (
                        appearance[4] in relation_scenes
                        or bool(set(appearance[10] or []) & set(relation_evidence))
                    ):
                        continue
                    cue = {
                        "dimension": "wardrobe", "formRelevant": True,
                        "statement": str(other_surface),
                        "evidenceBlockIds": relation_evidence,
                    }
                    if cue not in cues_by_appearance[appearance[0]]:
                        cues_by_appearance[appearance[0]].append(cue)
        visual_fact_signatures = {
            signature
            for appearance in visual_appearances
            if (signature := tuple(sorted(
                (cue["dimension"], cue["statement"])
                for cue in cues_by_appearance[appearance[0]]
                if cue["formRelevant"]
            )))
        }
        has_fact_variation = len(visual_fact_signatures) > 1
        # Full appearance partition does not depend on the extractor spotting
        # a change event.  A visible entity with differing explicit appearance
        # facts receives one adjudication case even when no transition was
        # emitted; otherwise deterministic base-form materialization covers
        # every appearance without wasting an Agent call on a true singleton.
        if not produces_candidate or not visual_appearances or (
            not significant_events and not has_fact_variation
        ):
            continue
        significant_event_count += len(significant_events)
        visual_fact_variation_case_count += int(has_fact_variation)
        facts = facts_by_entity.get(str(entity_id), [])
        evidence_ids: set[str] = set()
        evidence_ids.update(wardrobe_evidence_ids)
        for appearance in appearances:
            evidence_ids.update(appearance[10] or [])
            for cue in cues_by_appearance.get(str(appearance[0]), []):
                evidence_ids.update(cue["evidenceBlockIds"])
        for event in events:
            evidence_ids.update(event[4] or [])
        for fact in facts:
            evidence_ids.update(fact[4] or [])
        case_id = f"VF-{entity_id.removeprefix('ENT-')}"
        evidence_ids_by_case[case_id] = evidence_ids
        cases.append({
            "schemaVersion": 1,
            "caseId": case_id,
            "entityId": entity_id,
            "canonicalSurface": canonical_surface,
            "domain": domain,
            "aliases": aliases or [],
            "producesAssetCandidate": bool(produces_candidate),
            "appearances": [
                {
                    "appearanceId": row[0],
                    "subjectId": row[1],
                    "subjectSurface": row[2],
                    "episode": int(row[3]),
                    "sceneId": row[4],
                    "orderInEpisode": int(row[5]),
                    "presenceMode": row[6],
                    "requiresIndependentReference": bool(row[7]),
                    "productionReason": row[8],
                    "visualFacts": row[9] or [],
                    "visualCues": cues_by_appearance[row[0]],
                    "evidenceBlockIds": row[10] or [],
                }
                for row in appearances
            ],
            "changeEvents": [
                {
                    "eventId": row[0],
                    "subjectId": row[1],
                    "changeKind": row[2],
                    "statement": row[3],
                    "evidenceBlockIds": row[4] or [],
                    "requiresTransitionDecision": row[2] in SIGNIFICANT_FORM_CHANGE_KINDS,
                }
                for row in events
            ],
            "facts": [
                {
                    "factId": row[0],
                    "kind": row[1],
                    "predicate": row[2],
                    "statement": row[3],
                    "evidenceBlockIds": row[4] or [],
                }
                for row in facts
            ],
            "evidence": [],
        })

    # Fetch evidence blocks once for the whole visual stage.  Iterating the
    # globally ordered rows and copying them into each case preserves the exact
    # per-case order and value isolation of the former one-query-per-case path.
    all_evidence_ids = set().union(*evidence_ids_by_case.values()) if cases else set()
    evidence_rows = _evidence_rows(store, all_evidence_ids)
    cases_by_evidence_id: dict[str, list[dict[str, Any]]] = {}
    cases_by_id = {str(case["caseId"]): case for case in cases}
    for case_id, case_evidence_ids in evidence_ids_by_case.items():
        case = cases_by_id[case_id]
        for evidence_id in case_evidence_ids:
            cases_by_evidence_id.setdefault(str(evidence_id), []).append(case)
    for evidence in evidence_rows:
        for case in cases_by_evidence_id.get(str(evidence["blockId"]), []):
            case["evidence"].append(dict(evidence))
    return cases, VisualCaseBuildReport(
        entity_count=len(entities),
        production_candidate_entity_count=production_candidate_count,
        dynamic_case_count=len(cases),
        significant_event_count=significant_event_count,
        visual_fact_variation_case_count=visual_fact_variation_case_count,
        appearance_count=total_appearances,
    )


def write_visual_cases(
    output_directory: str | Path,
    cases: list[dict[str, Any]],
) -> None:
    root = Path(output_directory)
    root.mkdir(parents=True, exist_ok=True)
    for case in cases:
        (root / f"{case['caseId']}.json").write_text(
            json.dumps(case, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
