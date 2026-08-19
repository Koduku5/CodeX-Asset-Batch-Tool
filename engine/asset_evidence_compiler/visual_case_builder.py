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
    placeholders = ", ".join("?" for _ in evidence_ids)
    rows = store.connection.execute(
        f"""
        SELECT block_id, episode, scene_id, ordinal, block_type, speaker, raw_text
        FROM blocks WHERE block_id IN ({placeholders})
        ORDER BY episode, scene_id, ordinal
        """,
        sorted(evidence_ids),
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
    cases: list[dict[str, Any]] = []
    total_appearances = 0
    significant_event_count = 0
    visual_fact_variation_case_count = 0
    production_candidate_count = 0
    for entity_id, canonical_surface, domain, aliases, produces_candidate in entities:
        if produces_candidate:
            production_candidate_count += 1
        appearances = store.connection.execute(
            """
            SELECT a.appearance_id, a.subject_id, ls.surface, a.episode,
                   a.scene_id, a.order_in_episode, a.presence_mode,
                   a.requires_independent_reference, a.production_reason,
                   a.visual_facts, a.evidence_block_ids
            FROM entity_memberships em
            JOIN appearances a ON a.subject_id = em.subject_id
            JOIN local_subjects ls ON ls.subject_id = a.subject_id
            WHERE em.run_id = ? AND em.entity_id = ?
            ORDER BY a.episode, a.order_in_episode, a.appearance_id
            """,
            [entity_run_id, entity_id],
        ).fetchall()
        total_appearances += len(appearances)
        events = store.connection.execute(
            """
            SELECT c.event_id, c.subject_id, c.change_kind, c.statement,
                   c.evidence_block_ids
            FROM entity_memberships em
            JOIN change_events c ON c.subject_id = em.subject_id
            WHERE em.run_id = ? AND em.entity_id = ?
            ORDER BY c.event_id
            """,
            [entity_run_id, entity_id],
        ).fetchall()
        significant_events = [
            event for event in events if event[2] in SIGNIFICANT_FORM_CHANGE_KINDS
        ]
        visual_appearances = [
            appearance for appearance in appearances
            if appearance[6] in {"direct", "clear_media"}
        ]
        appearance_ids = [appearance[0] for appearance in appearances]
        cues_by_appearance: dict[str, list[dict[str, Any]]] = {
            appearance_id: [] for appearance_id in appearance_ids
        }
        if appearance_ids:
            placeholders = ", ".join("?" for _ in appearance_ids)
            cue_rows = store.connection.execute(
                f"""
                SELECT appearance_id, cue_ordinal, dimension, form_relevant,
                       statement, evidence_block_ids
                FROM appearance_visual_cues
                WHERE appearance_id IN ({placeholders})
                ORDER BY appearance_id, cue_ordinal
                """,
                appearance_ids,
            ).fetchall()
            for appearance_id, _, dimension, form_relevant, statement, evidence_ids in cue_rows:
                cues_by_appearance[str(appearance_id)].append({
                    "dimension": str(dimension),
                    "formRelevant": bool(form_relevant),
                    "statement": str(statement),
                    "evidenceBlockIds": evidence_ids or [],
                })
        # Wardrobe relations are frozen script facts. Feed them into the local
        # form state machine when the compact wire omitted a duplicate cue.
        wardrobe_evidence_ids: set[str] = set()
        member_ids = [
            str(row[0]) for row in store.connection.execute(
                "SELECT subject_id FROM entity_memberships WHERE run_id = ? AND entity_id = ?",
                [entity_run_id, entity_id],
            ).fetchall()
        ]
        if member_ids:
            member_placeholders = ", ".join("?" for _ in member_ids)
            wardrobe_rows = store.connection.execute(
                f"""
                SELECT r.source_subject_id, r.target_subject_id,
                       r.evidence_block_ids, source.surface, target.surface
                FROM relations r
                JOIN local_subjects source ON source.subject_id = r.source_subject_id
                JOIN local_subjects target ON target.subject_id = r.target_subject_id
                WHERE r.predicate IN ('wears', 'worn_by')
                  AND (r.source_subject_id IN ({member_placeholders})
                    OR r.target_subject_id IN ({member_placeholders}))
                ORDER BY r.relation_id
                """,
                [*member_ids, *member_ids],
            ).fetchall()
            member_set = set(member_ids)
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
        facts = store.connection.execute(
            """
            SELECT f.fact_id, f.fact_kind, f.predicate, f.statement,
                   f.evidence_block_ids
            FROM entity_memberships em
            JOIN facts f ON f.subject_id = em.subject_id
            WHERE em.run_id = ? AND em.entity_id = ?
              AND f.fact_kind IN ('visual', 'identity')
            ORDER BY f.fact_id
            """,
            [entity_run_id, entity_id],
        ).fetchall()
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
            "evidence": _evidence_rows(store, evidence_ids),
        })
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
