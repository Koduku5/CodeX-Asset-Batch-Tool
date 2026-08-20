from __future__ import annotations

import json
from copy import deepcopy
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import networkx as nx

from jsonschema import Draft202012Validator

from .store import EvidenceStore


@dataclass(frozen=True, slots=True)
class ProductionDecisionValidationReport:
    batch_id: str
    entity_count: int
    included_count: int
    excluded_count: int
    transferred_form_count: int
    unresolved_count: int
    route_counts: dict[str, int]


def _load_entity_dossiers(
    store: EvidenceStore,
    *,
    entity_run_id: str,
    form_run_id: str,
    entity_ids: list[str],
) -> dict[str, dict[str, Any]]:
    """Load all dossier relations with a fixed number of database scans."""

    ordered_ids = list(dict.fromkeys(str(entity_id) for entity_id in entity_ids))
    if not ordered_ids:
        return {}
    placeholders = ", ".join("?" for _ in ordered_ids)
    connection = store.connection
    entity_rows = connection.execute(
        f"""
        SELECT entity_id, canonical_surface, aliases, domain, first_episode,
               last_episode, produces_asset_candidate
        FROM entities
        WHERE run_id = ? AND entity_id IN ({placeholders})
        """,
        [entity_run_id, *ordered_ids],
    ).fetchall()
    entity_by_id = {str(row[0]): row for row in entity_rows}

    members_by_entity: dict[str, list[Any]] = {entity_id: [] for entity_id in ordered_ids}
    for row in connection.execute(
        f"""
        SELECT em.entity_id, ls.subject_id, ls.surface, ls.source_category,
               ls.episode, ls.identity_anchors, ls.evidence_block_ids
        FROM entity_memberships em
        JOIN local_subjects ls ON ls.subject_id = em.subject_id
        WHERE em.run_id = ? AND em.entity_id IN ({placeholders})
        ORDER BY em.entity_id, ls.episode, ls.subject_id
        """,
        [entity_run_id, *ordered_ids],
    ).fetchall():
        members_by_entity[str(row[0])].append(row[1:])

    appearances_by_entity: dict[str, list[Any]] = {entity_id: [] for entity_id in ordered_ids}
    for row in connection.execute(
        f"""
        SELECT em.entity_id, a.appearance_id, a.episode, a.scene_id,
               a.presence_mode, a.requires_independent_reference,
               a.production_reason, a.visual_facts, a.evidence_block_ids
        FROM entity_memberships em
        JOIN appearances a ON a.subject_id = em.subject_id
        WHERE em.run_id = ? AND em.entity_id IN ({placeholders})
        ORDER BY em.entity_id, a.episode, a.order_in_episode, a.appearance_id
        """,
        [entity_run_id, *ordered_ids],
    ).fetchall():
        appearances_by_entity[str(row[0])].append(row[1:])

    cues_by_appearance: dict[str, list[dict[str, Any]]] = {}
    for row in connection.execute(
        f"""
        SELECT a.appearance_id, c.dimension, c.form_relevant, c.statement,
               c.evidence_block_ids
        FROM entity_memberships em
        JOIN appearances a ON a.subject_id = em.subject_id
        JOIN appearance_visual_cues c ON c.appearance_id = a.appearance_id
        WHERE em.run_id = ? AND em.entity_id IN ({placeholders})
        ORDER BY em.entity_id, a.episode, a.order_in_episode,
                 a.appearance_id, c.cue_ordinal
        """,
        [entity_run_id, *ordered_ids],
    ).fetchall():
        cues_by_appearance.setdefault(str(row[0]), []).append({
            "dimension": row[1], "formRelevant": bool(row[2]),
            "statement": row[3], "evidenceBlockIds": row[4] or [],
        })

    forms_by_entity: dict[str, list[Any]] = {entity_id: [] for entity_id in ordered_ids}
    for row in connection.execute(
        f"""
        SELECT entity_id, form_id, label, form_kind,
               requires_separate_production_asset, visual_facts,
               evidence_block_ids
        FROM forms
        WHERE run_id = ? AND entity_id IN ({placeholders})
        ORDER BY entity_id, form_id
        """,
        [form_run_id, *ordered_ids],
    ).fetchall():
        forms_by_entity[str(row[0])].append(row[1:])

    facts_by_entity: dict[str, list[Any]] = {entity_id: [] for entity_id in ordered_ids}
    for row in connection.execute(
        f"""
        SELECT em.entity_id, f.fact_id, f.fact_kind, f.predicate,
               f.statement, f.evidence_block_ids
        FROM entity_memberships em
        JOIN facts f ON f.subject_id = em.subject_id
        WHERE em.run_id = ? AND em.entity_id IN ({placeholders})
        ORDER BY em.entity_id, f.fact_id
        """,
        [entity_run_id, *ordered_ids],
    ).fetchall():
        facts_by_entity[str(row[0])].append(row[1:])

    relation_rows_by_entity: dict[str, list[Any]] = {
        entity_id: [] for entity_id in ordered_ids
    }
    requested_ids = set(ordered_ids)
    for row in connection.execute(
        f"""
        SELECT er.relation_id, er.source_entity_id, se.canonical_surface,
               er.target_entity_id, te.canonical_surface, er.relation,
               er.evidence_block_ids
        FROM entity_relations er
        JOIN entities se ON se.run_id = ? AND se.entity_id = er.source_entity_id
        JOIN entities te ON te.run_id = ? AND te.entity_id = er.target_entity_id
        WHERE er.run_id = ?
          AND (er.source_entity_id IN ({placeholders})
            OR er.target_entity_id IN ({placeholders}))
        ORDER BY er.relation_id
        """,
        [entity_run_id, entity_run_id, entity_run_id, *ordered_ids, *ordered_ids],
    ).fetchall():
        source_id = str(row[1])
        target_id = str(row[3])
        if source_id in requested_ids:
            relation_rows_by_entity[source_id].append(row)
        if target_id in requested_ids and target_id != source_id:
            relation_rows_by_entity[target_id].append(row)

    evidence_ids_by_entity: dict[str, set[str]] = {
        entity_id: set() for entity_id in ordered_ids
    }
    for entity_id in ordered_ids:
        for row in members_by_entity[entity_id]:
            evidence_ids_by_entity[entity_id].update(row[5] or [])
        for row in appearances_by_entity[entity_id]:
            evidence_ids_by_entity[entity_id].update(row[7] or [])
        for row in forms_by_entity[entity_id]:
            evidence_ids_by_entity[entity_id].update(row[5] or [])
        for row in facts_by_entity[entity_id]:
            evidence_ids_by_entity[entity_id].update(row[4] or [])
        for row in relation_rows_by_entity[entity_id]:
            evidence_ids_by_entity[entity_id].update(row[6] or [])
    all_evidence_ids = sorted(set().union(*evidence_ids_by_entity.values()))
    evidence_rows: list[Any] = []
    if all_evidence_ids:
        evidence_rows = connection.execute(
            """
            SELECT block_id, episode, scene_id, ordinal, block_type, speaker, raw_text
            FROM blocks
            WHERE block_id IN (SELECT unnest(?::VARCHAR[]))
            ORDER BY episode, scene_id, ordinal
            """,
            [all_evidence_ids],
        ).fetchall()

    dossiers: dict[str, dict[str, Any]] = {}
    for entity_id in ordered_ids:
        entity = entity_by_id[entity_id]
        members = members_by_entity[entity_id]
        appearances = appearances_by_entity[entity_id]
        forms = forms_by_entity[entity_id]
        facts = facts_by_entity[entity_id]
        relation_rows = relation_rows_by_entity[entity_id]
        entity_evidence_ids = evidence_ids_by_entity[entity_id]
        dossiers[entity_id] = {
            "entityId": entity_id,
            "canonicalSurface": entity[1], "aliases": entity[2] or [],
            "domain": entity[3], "firstEpisode": int(entity[4]),
            "lastEpisode": int(entity[5]),
            "preliminaryCandidate": bool(entity[6]),
            "members": [{
                "subjectId": row[0], "surface": row[1],
                "sourceCategory": row[2], "episode": int(row[3]),
                "identityAnchors": row[4] or [],
                "evidenceBlockIds": row[5] or [],
            } for row in members],
            "appearances": [{
                "appearanceId": row[0], "episode": int(row[1]),
                "sceneId": row[2], "presenceMode": row[3],
                "preliminaryRequiresIndependentReference": bool(row[4]),
                "preliminaryReason": row[5], "visualFacts": row[6] or [],
                "visualCues": cues_by_appearance.get(str(row[0]), []),
                "evidenceBlockIds": row[7] or [],
            } for row in appearances],
            "forms": [{
                "formId": row[0], "label": row[1], "formKind": row[2],
                "preliminaryProductionForm": bool(row[3]),
                "visualFacts": json.loads(row[4]) if isinstance(row[4], str) else row[4],
                "evidenceBlockIds": row[5] or [],
            } for row in forms],
            "facts": [{
                "factId": row[0], "kind": row[1], "predicate": row[2],
                "statement": row[3], "evidenceBlockIds": row[4] or [],
            } for row in facts],
            "entityRelations": [{
                "relationId": row[0], "sourceEntityId": row[1],
                "sourceSurface": row[2], "targetEntityId": row[3],
                "targetSurface": row[4], "relation": row[5],
                "evidenceBlockIds": row[6] or [],
            } for row in relation_rows],
            "evidence": [{
                "blockId": row[0], "episode": int(row[1]),
                "sceneId": row[2], "ordinal": int(row[3]),
                "blockType": row[4], "speaker": row[5], "rawText": row[6],
            } for row in evidence_rows if str(row[0]) in entity_evidence_ids],
        }
    return dossiers


def _entity_dossier(
    store: EvidenceStore,
    *,
    entity_run_id: str,
    form_run_id: str,
    entity_id: str,
) -> dict[str, Any]:
    """Compatibility adapter for callers that still request one dossier."""

    return _load_entity_dossiers(
        store, entity_run_id=entity_run_id, form_run_id=form_run_id,
        entity_ids=[entity_id],
    )[entity_id]


def _json_list_character_length(item_character_total: int, item_count: int) -> int:
    """Exact length of ``json.dumps(items, ensure_ascii=False)`` from item sizes."""

    if item_count <= 0:
        return 2
    return 2 + item_character_total + (2 * (item_count - 1))


def _estimated_tokens_from_item_lengths(item_character_total: int, item_count: int) -> int:
    return max(1, _json_list_character_length(item_character_total, item_count) // 4)


def build_production_batches(
    store: EvidenceStore,
    *,
    entity_run_id: str,
    form_run_id: str,
    max_estimated_tokens: int = 6_000,
) -> list[dict[str, Any]]:
    if max_estimated_tokens < 500:
        raise ValueError("max_estimated_tokens must be at least 500")
    rows = store.connection.execute(
        "SELECT entity_id, domain FROM entities WHERE run_id = ? ORDER BY entity_id",
        [entity_run_id],
    ).fetchall()
    entity_ids = [str(entity_id) for entity_id, _ in rows]
    dossiers = _load_entity_dossiers(
        store, entity_run_id=entity_run_id, form_run_id=form_run_id,
        entity_ids=entity_ids,
    )
    graph = nx.Graph()
    graph.add_nodes_from(dossiers)
    relation_rows = store.connection.execute(
        """
        SELECT DISTINCT source_membership.entity_id, target_membership.entity_id
        FROM relations relation
        JOIN entity_memberships source_membership
          ON source_membership.run_id = ? AND source_membership.subject_id = relation.source_subject_id
        JOIN entity_memberships target_membership
          ON target_membership.run_id = ? AND target_membership.subject_id = relation.target_subject_id
        WHERE source_membership.entity_id <> target_membership.entity_id
        """,
        [entity_run_id, entity_run_id],
    ).fetchall()
    graph.add_edges_from((row[0], row[1]) for row in relation_rows)
    components = [
        sorted(component) for component in nx.connected_components(graph)
    ]
    components.sort(key=lambda component: component[0])

    # Serializing every growing candidate made an unlimited local batch O(E²)
    # in JSON work. JSON list punctuation has a fixed exact size, so serialize
    # every dossier once and add its character length thereafter.
    dossier_character_lengths = {
        entity_id: len(json.dumps(dossier, ensure_ascii=False))
        for entity_id, dossier in dossiers.items()
    }

    def estimated_tokens(selected_ids: list[str]) -> int:
        return _estimated_tokens_from_item_lengths(
            sum(dossier_character_lengths[entity_id] for entity_id in selected_ids),
            len(selected_ids),
        )

    batches: list[list[str]] = []
    current: list[str] = []
    current_character_total = 0
    for component in components:
        # An irreducibly over-budget relation component is partitioned only at
        # explicit entity boundaries. Its shared relation evidence remains in
        # every entity dossier, so no relation is silently discarded.
        component_character_total = sum(
            dossier_character_lengths[entity_id] for entity_id in component
        )
        pieces = (
            [component]
            if _estimated_tokens_from_item_lengths(
                component_character_total, len(component),
            ) <= max_estimated_tokens
            else [[entity_id] for entity_id in component]
        )
        for piece in pieces:
            piece_character_total = sum(
                dossier_character_lengths[entity_id] for entity_id in piece
            )
            candidate_tokens = _estimated_tokens_from_item_lengths(
                current_character_total + piece_character_total,
                len(current) + len(piece),
            )
            if current and candidate_tokens > max_estimated_tokens:
                batches.append(current)
                current = list(piece)
                current_character_total = piece_character_total
            else:
                current.extend(piece)
                current_character_total += piece_character_total
    if current:
        batches.append(current)
    result = []
    for index, entity_ids in enumerate(batches, 1):
        entity_rows = [dossiers[entity_id] for entity_id in entity_ids]
        evidence_by_block_id = {
            row["blockId"]: row
            for entity in entity_rows
            for row in entity["evidence"]
        }
        evidence_indexes = {
            block_id: ordinal
            for ordinal, block_id in enumerate(sorted(evidence_by_block_id), 1)
        }
        projected_entities = []
        for entity in entity_rows:
            projected = {**entity}
            projected["evidence"] = [
                {
                    "evidenceIndex": evidence_indexes[row["blockId"]],
                    "blockId": row["blockId"],
                    "episode": row["episode"], "sceneId": row["sceneId"],
                    "ordinal": row["ordinal"], "blockType": row["blockType"],
                    "speaker": row["speaker"], "rawText": row["rawText"],
                }
                for row in entity["evidence"]
            ]
            projected_entities.append(projected)
        result.append({
            "schemaVersion": 1,
            "batchId": f"PRODUCTION-{index:03d}",
            "estimatedTokens": estimated_tokens(entity_ids),
            "entityIds": entity_ids,
            "entities": projected_entities,
        })
    return result


def build_production_prompt(batch: dict[str, Any]) -> str:
    # Keep each script block once per batch.  Entity dossiers routinely share
    # scene/action evidence; serializing its raw text into every dossier was a
    # pure token multiplier, not additional evidence.  The business batch is
    # deliberately left intact for semantic validation and local rehydration.
    prompt_batch = deepcopy(batch)
    evidence_catalog: dict[int, dict[str, Any]] = {}
    for entity in prompt_batch["entities"]:
        evidence_indexes = []
        for evidence in entity.pop("evidence", []):
            index = int(evidence["evidenceIndex"])
            evidence_indexes.append(index)
            projected = {key: value for key, value in evidence.items() if key != "blockId"}
            existing = evidence_catalog.get(index)
            if existing is not None and existing != projected:
                raise ValueError(f"Production batch reuses evidenceIndex {index} for different evidence")
            evidence_catalog[index] = projected
        entity["evidenceIndexes"] = sorted(set(evidence_indexes))
    prompt_batch["evidenceCatalog"] = [
        evidence_catalog[index] for index in sorted(evidence_catalog)
    ]
    return f"""使用 $ka-episode-asset-analysis 及随附角色/生物/场景/道具 reference，完成最终制作资格与五路互斥路由。Skill/reference 是唯一类别与制作资格规则源；preliminary 字段只是事实召回证据，不是决定，不得照抄，也不得自行补一套类别规则。

固定输出约束：decisions 无遗漏无重复覆盖每个 entityId；include=true 必须且只能选择 character/creature/extra/scene/prop 之一，并至少引用一个 explicit productionFormId；neutral/nonvisual 不产资产。include=false 时 route 为空，只有 same_asset_state 可转移 productionFormIds。suppressIntoEntityId 只能指向本批另一个 include=true 实体。`member_of` 实例可在制作层压入一个群演体系，但不得删除事实与关系。每个 dossier 的 evidenceIndexes 指向下方全局 evidenceCatalog；回执必须返回这些数字索引，不能书写 blockId、集号或场号，本地会恢复真实证据。证据无法消除两个近似等价制作结论时，给出保守决定并同时写 unresolved。所有 batchId、entityId、productionFormId、suppression target 与 unresolved entityId 都由 SDK 的本批受控枚举约束；只能从输入中选，绝不能发明或改写 ID。

输入批次：
{json.dumps(prompt_batch, ensure_ascii=False, indent=2)}
"""


def write_production_batches(
    output_directory: str | Path,
    batches: list[dict[str, Any]],
) -> None:
    root = Path(output_directory)
    root.mkdir(parents=True, exist_ok=True)
    for batch in batches:
        batch_id = batch["batchId"]
        (root / f"{batch_id}.json").write_text(
            json.dumps(batch, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        (root / f"{batch_id}.txt").write_text(
            build_production_prompt(batch),
            encoding="utf-8",
        )


def validate_production_receipt(
    receipt: dict[str, Any],
    batch: dict[str, Any],
) -> ProductionDecisionValidationReport:
    schema = json.loads(
        Path(__file__).with_name("production-decision-receipt.schema.json").read_text(
            encoding="utf-8"
        )
    )
    Draft202012Validator(schema).validate(receipt)
    receipt = expand_production_receipt(receipt, batch)
    if receipt["batchId"] != batch["batchId"]:
        raise ValueError("Production batchId mismatch")
    entities = {row["entityId"]: row for row in batch["entities"]}
    decision_ids = [row["entityId"] for row in receipt["decisions"]]
    if len(decision_ids) != len(set(decision_ids)) or set(decision_ids) != set(entities):
        raise ValueError("Production decisions do not exactly cover input entities")
    decision_by_id = {row["entityId"]: row for row in receipt["decisions"]}
    for entity_id, decision in decision_by_id.items():
        entity = entities[entity_id]
        allowed_forms = {
            row["formId"] for row in entity["forms"] if row["formKind"] == "explicit"
        }
        unknown_forms = set(decision["productionFormIds"]) - allowed_forms
        if unknown_forms:
            raise ValueError(f"{entity_id} contains unknown forms: {sorted(unknown_forms)}")
        allowed_evidence = {row["blockId"] for row in entity["evidence"]}
        unknown_evidence = set(decision["evidenceBlockIds"]) - allowed_evidence
        if unknown_evidence:
            raise ValueError(f"{entity_id} contains unknown evidence: {sorted(unknown_evidence)}")
        if decision["include"]:
            if (
                decision["route"] is None
                or decision["suppressIntoEntityId"] is not None
                or decision["suppressionMode"] is not None
                or not decision["productionFormIds"]
            ):
                raise ValueError(f"Malformed included production entity: {entity_id}")
        else:
            if decision["route"] is not None:
                raise ValueError(f"Excluded entity has a route: {entity_id}")
            target = decision["suppressIntoEntityId"]
            mode = decision["suppressionMode"]
            if target is not None:
                if target not in entities or target == entity_id:
                    raise ValueError(f"Invalid suppression target for {entity_id}")
                if not decision_by_id[target]["include"]:
                    raise ValueError(f"Suppression target is not included: {target}")
                if mode is None:
                    raise ValueError(f"Suppression target without mode: {entity_id}")
            if mode != "same_asset_state" and decision["productionFormIds"]:
                raise ValueError(f"Excluded entity unexpectedly retains forms: {entity_id}")
    unresolved_ids = {
        entity_id
        for row in receipt["unresolved"]
        for entity_id in row["entityIds"]
    }
    if unresolved_ids - set(entities):
        raise ValueError("Production unresolved contains unknown entities")
    route_counts: dict[str, int] = {}
    for decision in receipt["decisions"]:
        if decision["include"]:
            route = str(decision["route"])
            route_counts[route] = route_counts.get(route, 0) + 1
    return ProductionDecisionValidationReport(
        batch_id=batch["batchId"],
        entity_count=len(entities),
        included_count=sum(1 for row in receipt["decisions"] if row["include"]),
        excluded_count=sum(1 for row in receipt["decisions"] if not row["include"]),
        transferred_form_count=sum(
            len(row["productionFormIds"])
            for row in receipt["decisions"]
            if not row["include"]
        ),
        unresolved_count=len(receipt["unresolved"]),
        route_counts=dict(sorted(route_counts.items())),
    )


def expand_production_receipt(
    receipt: dict[str, Any],
    batch: dict[str, Any],
) -> dict[str, Any]:
    """Restore private block IDs from agent-visible batch-local indexes."""

    evidence_by_entity = {
        entity["entityId"]: {
            int(row["evidenceIndex"]): str(row["blockId"])
            for row in entity["evidence"]
        }
        for entity in batch["entities"]
    }
    expanded = deepcopy(receipt)
    for decision in expanded["decisions"]:
        mapping = evidence_by_entity[decision["entityId"]]
        indexes = decision.pop("evidenceIndexes")
        unknown = sorted(set(indexes) - set(mapping))
        if unknown:
            raise ValueError(f"{decision['entityId']} contains unknown evidence indexes: {unknown}")
        decision["evidenceBlockIds"] = [mapping[index] for index in indexes]
    for unresolved in expanded["unresolved"]:
        mapping = {
            index: block_id
            for entity_id in unresolved["entityIds"]
            for index, block_id in evidence_by_entity.get(entity_id, {}).items()
        }
        indexes = unresolved.pop("evidenceIndexes")
        unknown = sorted(set(indexes) - set(mapping))
        if unknown:
            raise ValueError(f"Production unresolved contains unknown evidence indexes: {unknown}")
        unresolved["evidenceBlockIds"] = [mapping[index] for index in indexes]
    return expanded
