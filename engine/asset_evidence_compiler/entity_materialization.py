from __future__ import annotations

import hashlib
import json
from collections import Counter
from dataclasses import asdict, dataclass
from itertools import combinations
from pathlib import Path
from typing import Any, Mapping

from .adjudication_validation import validate_adjudication_receipt
from .component_builder import component_requires_agent
from .constraint_solver import (
    PartitionNotOptimalError,
    PartitionSolution,
    solve_consistent_partition,
)
from .contracts import ConstraintKind, HardConstraint
from .disjoint_set import connected_components
from .identity_shard_aggregation import IdentityShardAggregation
from .identity_review_partitions import build_partition_alternatives
from .normalization import normalize_surface
from .scoring import LOCAL_PAIR_MODEL_VERSION
from .store import EvidenceStore


_GENERIC_ACTOR_SURFACES = {
    "男人", "女人", "男子", "女子", "老人", "老者", "少年", "少女",
    "男孩", "女孩", "孩子", "小孩", "婴儿", "路人", "客人", "无名客",
    "神秘男人", "神秘女人", "人影", "黑影", "声音",
}
_ACTOR_TITLE_SUFFIXES = (
    "先生", "小姐", "师傅", "师父", "老板", "局长", "队长", "领班",
    "夫人", "经理", "医生", "老师", "侍者", "守卫", "巡灯员", "调查员",
    "档案员", "船工", "工人", "学徒", "信使",
)


@dataclass(frozen=True, slots=True)
class EntityMaterializationReport:
    run_id: str
    subject_count: int
    entity_count: int
    singleton_entity_count: int
    solved_component_count: int
    adjudicated_component_count: int
    related_entity_count: int
    human_component_count: int
    solver_status_counts: dict[str, int]


def _stable_id(
    prefix: str,
    values: list[str] | tuple[str, ...],
    *,
    ordered: bool = False,
) -> str:
    payload = "\0".join(values if ordered else sorted(values))
    digest = hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]
    return f"{prefix}-{digest}"


def _looks_like_actor_name(surface: str) -> bool:
    text = "".join(str(surface).split())
    if text in _GENERIC_ACTOR_SURFACES or not 2 <= len(text) <= 4:
        return False
    if not all("\u3400" <= character <= "\u9fff" for character in text):
        return False
    return not text.endswith(_ACTOR_TITLE_SUFFIXES)


def _canonical_surface(
    domain: str,
    surface_counts: Counter[str],
    surfaces_by_normalized: dict[str, set[str]],
) -> str:
    candidates = list(surface_counts)
    if domain == "actor":
        named = [
            normalized for normalized in candidates
            if any(_looks_like_actor_name(value) for value in surfaces_by_normalized[normalized])
        ]
        if named:
            candidates = named
    canonical_normalized = min(
        candidates,
        key=lambda value: (-surface_counts[value], -len(value), value),
    )
    return min(
        surfaces_by_normalized[canonical_normalized],
        key=lambda value: (-len(value), value),
    )


def _load_json_files(directory: Path, pattern: str) -> dict[str, dict[str, Any]]:
    result: dict[str, dict[str, Any]] = {}
    for path in sorted(directory.glob(pattern)):
        if path.name.endswith(".meta.json") or path.name == "report.json":
            continue
        payload = json.loads(path.read_text(encoding="utf-8"))
        result[payload["componentId"]] = payload
    return result


def load_adjudications(
    directories: list[str | Path],
) -> dict[str, dict[str, Any]]:
    """Load receipts in order; later directories intentionally override earlier ones."""

    receipts: dict[str, dict[str, Any]] = {}
    for directory in directories:
        receipts.update(_load_json_files(Path(directory), "RC-*.json"))
    return receipts


def _hard_constraint(row: dict[str, Any]) -> HardConstraint:
    return HardConstraint(
        left_id=row["leftId"],
        right_id=row["rightId"],
        kind=ConstraintKind(row["kind"]),
        reason=row["reason"],
        evidence_block_ids=tuple(row.get("evidenceBlockIds", [])),
    )


def _agent_partition_constraints(
    receipt: dict[str, Any],
) -> list[HardConstraint]:
    constraints: list[HardConstraint] = []
    groups = receipt["entityGroups"]
    for group in groups:
        representative = group["memberIds"][0]
        for member_id in group["memberIds"][1:]:
            constraints.append(HardConstraint(
                representative,
                member_id,
                ConstraintKind.MUST_LINK,
                f"Agent component partition {receipt['componentId']}:{group['groupKey']}",
                tuple(group["evidenceBlockIds"]),
            ))
    for left_group, right_group in combinations(groups, 2):
        constraints.append(HardConstraint(
            left_group["memberIds"][0],
            right_group["memberIds"][0],
            ConstraintKind.CANNOT_LINK,
            f"Agent component partition separates {left_group['groupKey']} and "
            f"{right_group['groupKey']}",
            tuple(sorted(set(
                left_group["evidenceBlockIds"] + right_group["evidenceBlockIds"]
            ))),
        ))
    return constraints


def _component_pair_weights(
    store: EvidenceStore,
    member_ids: list[str],
    *,
    model_version: str,
) -> dict[tuple[str, str], int]:
    if len(member_ids) < 2:
        return {}
    placeholders = ", ".join("?" for _ in member_ids)
    rows = store.connection.execute(
        f"""
        SELECT left_id, right_id, match_weight
        FROM pair_scores
        WHERE model_version = ?
          AND left_id IN ({placeholders})
          AND right_id IN ({placeholders})
        """,
        [model_version, *member_ids, *member_ids],
    ).fetchall()
    expected = len(member_ids) * (len(member_ids) - 1) // 2
    if len(rows) != expected:
        raise ValueError(
            f"Incomplete pair score matrix for component: expected {expected}, got {len(rows)}"
        )
    return {
        (str(left_id), str(right_id)): round(float(weight) * 1000)
        for left_id, right_id, weight in rows
    }


def _normalized_partition(groups: list[list[str]] | tuple[tuple[str, ...], ...]) -> set[frozenset[str]]:
    return {frozenset(group) for group in groups}


def _solver_run_row(
    run_id: str,
    component_id: str,
    solution: PartitionSolution,
) -> tuple[Any, ...]:
    return (
        run_id,
        component_id,
        solution.status,
        solution.objective_value,
        solution.best_objective_bound,
        solution.wall_time_seconds,
        solution.deterministic_time_seconds,
        solution.conflicts,
        solution.branches,
    )


def _record_failed_solver_run(
    store: EvidenceStore,
    *,
    run_id: str,
    component_id: str,
    solution: PartitionSolution,
) -> None:
    """Persist a non-optimal outcome before propagating the fail-closed error."""

    store.connection.execute(
        "INSERT OR REPLACE INTO solver_runs "
        "(run_id, component_id, status, objective_value, best_objective_bound, "
        "wall_time_seconds, deterministic_time_seconds, conflicts, branches) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        list(_solver_run_row(run_id, component_id, solution)),
    )


def _entity_document(
    store: EvidenceStore,
    member_ids: tuple[str, ...],
    *,
    solver_version: str,
) -> dict[str, Any]:
    placeholders = ", ".join("?" for _ in member_ids)
    rows = store.connection.execute(
        f"""
        SELECT subject_id, domain, surface, aliases, episode
        FROM local_subjects
        WHERE subject_id IN ({placeholders})
        ORDER BY subject_id
        """,
        list(member_ids),
    ).fetchall()
    domains = {row[1] for row in rows}
    if len(domains) != 1:
        raise ValueError(f"Entity crosses incompatible domains: {sorted(domains)}")
    surface_counts = Counter(normalize_surface(row[2]) for row in rows)
    surfaces_by_normalized: dict[str, set[str]] = {}
    aliases: set[str] = set()
    for _, _, surface, row_aliases, _ in rows:
        surfaces_by_normalized.setdefault(normalize_surface(surface), set()).add(surface)
        aliases.add(surface)
        aliases.update(row_aliases or [])
    canonical_surface = _canonical_surface(
        next(iter(domains)), surface_counts, surfaces_by_normalized,
    )
    presence = store.connection.execute(
        f"""
        SELECT
            count(*) FILTER (WHERE presence_mode IN ('direct', 'clear_media')),
            count(*) FILTER (
                WHERE presence_mode IN ('direct', 'clear_media')
                  AND requires_independent_reference
            )
        FROM appearances
        WHERE subject_id IN ({placeholders})
        """,
        list(member_ids),
    ).fetchone()
    return {
        "entityId": _stable_id("ENT", member_ids),
        "domain": next(iter(domains)),
        "canonicalSurface": canonical_surface,
        "aliases": sorted(aliases),
        "memberIds": list(member_ids),
        "firstEpisode": min(int(row[4]) for row in rows),
        "lastEpisode": max(int(row[4]) for row in rows),
        "hasVisualPresence": int(presence[0]) > 0,
        # Observation records every directly visible object before the later
        # production qualification.  The legacy-looking column name is kept
        # for the current vertical slice, but it now means "has a visual
        # candidate to qualify", not "already proved independently producible".
        "producesAssetCandidate": int(presence[0]) > 0,
        "solverVersion": solver_version,
    }


def _local_related_rows(
    store: EvidenceStore,
    *,
    run_id: str,
    component_id: str,
    component: dict[str, Any],
    entity_by_member: dict[str, str],
) -> tuple[list[dict[str, Any]], list[tuple[Any, ...]]]:
    """Materialize deterministic RELATED_ONLY edges without an Agent receipt.

    A related edge is not evidence that two subjects are the same entity.  The
    CP-SAT partition has already kept them distinct; this function preserves
    that fact as an auditable relationship so the later pair seal reaches the
    terminal state ``RELATED`` rather than silently collapsing it to
    ``DIFFERENT``.
    """

    related_rows: list[dict[str, Any]] = []
    judgement_rows: list[tuple[Any, ...]] = []
    for edge in component.get("scoredEdges", []):
        if edge.get("terminalState") != "RELATED_ONLY":
            continue
        left_id, right_id = str(edge["leftId"]), str(edge["rightId"])
        source_entity_id = entity_by_member[left_id]
        target_entity_id = entity_by_member[right_id]
        if source_entity_id == target_entity_id:
            # A stronger deterministic must-link (for example a revealed key
            # descriptor chain) can legitimately subsume a weaker surface-
            # family RELATED edge in the same component.
            continue
        evidence_rows = store.connection.execute(
            """
            SELECT evidence_block_ids FROM local_subjects WHERE subject_id IN (?, ?)
            """,
            [left_id, right_id],
        ).fetchall()
        evidence_ids = sorted({
            str(block_id)
            for row in evidence_rows
            for block_id in (row[0] or [])
        })
        relation = "local_related_object_candidate"
        relation_id = _stable_id(
            "REL", [source_entity_id, target_entity_id, relation, *evidence_ids], ordered=True
        )
        related_rows.append({
            "relationId": relation_id,
            "sourceEntityId": source_entity_id,
            "targetEntityId": target_entity_id,
            "relation": relation,
            "evidenceBlockIds": evidence_ids,
        })
        judgement_rows.append((
            run_id,
            component_id,
            f"local-related:{edge['edgeId']}",
            "RELATED",
            [left_id, right_id],
            relation,
            evidence_ids,
        ))
    return related_rows, judgement_rows


def _deduplicate_related_rows(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Collapse repeated, identical relation audit rows before one DB transaction.

    Multiple scored edges can legitimately describe the same deterministic
    RELATED_ONLY relationship.  They each retain their pair-level judgement,
    but ``entity_relations`` is a relationship ledger keyed by ``relationId``
    and therefore stores that exact relationship once.  A repeated ID with
    different payload is never safe to coalesce: treat it as an ID integrity
    failure rather than silently losing evidence.
    """

    unique: dict[str, dict[str, Any]] = {}
    fields = (
        "sourceEntityId",
        "targetEntityId",
        "relation",
        "evidenceBlockIds",
    )
    for row in rows:
        relation_id = str(row["relationId"])
        existing = unique.get(relation_id)
        if existing is None:
            unique[relation_id] = row
            continue
        if any(existing[field] != row[field] for field in fields):
            raise ValueError(
                f"Relation ID collision has different audit payload: {relation_id}"
            )
    return [unique[relation_id] for relation_id in sorted(unique)]


def materialize_entities(
    store: EvidenceStore,
    *,
    components_directory: str | Path | None = None,
    adjudication_directories: list[str | Path] | None = None,
    component_payloads: Mapping[str, dict[str, Any]] | None = None,
    adjudication_payloads: Mapping[str, dict[str, Any]] | None = None,
    identity_shard_aggregations: Mapping[str, IdentityShardAggregation] | None = None,
    run_id: str,
    model_version: str = LOCAL_PAIR_MODEL_VERSION,
    solver_version: str = "cp-sat-entity-v1",
) -> tuple[list[dict[str, Any]], EntityMaterializationReport]:
    if component_payloads is None:
        if components_directory is None:
            raise ValueError("Entity materialization requires components")
        components = _load_json_files(Path(components_directory), "RC-*.json")
    else:
        components = {}
        for key, value in component_payloads.items():
            payload = dict(value)
            component_id = payload.get("componentId")
            if not isinstance(component_id, str) or component_id != str(key):
                raise ValueError(
                    f"Entity component mapping key does not match componentId: {key}"
                )
            components[component_id] = payload
    if adjudication_payloads is None:
        receipts = load_adjudications(adjudication_directories or [])
    else:
        receipts = {}
        for key, value in adjudication_payloads.items():
            payload = dict(value)
            component_id = payload.get("componentId")
            if not isinstance(component_id, str) or component_id != str(key):
                raise ValueError(
                    f"Entity adjudication mapping key does not match componentId: {key}"
                )
            receipts[component_id] = payload
    shard_aggregations = dict(identity_shard_aggregations or {})
    unknown_shard_aggregations = set(shard_aggregations) - set(components)
    if unknown_shard_aggregations:
        raise ValueError(
            "Identity shard aggregations have unknown components: "
            f"{sorted(unknown_shard_aggregations)}"
        )
    overlap = set(receipts) & set(shard_aggregations)
    if overlap:
        raise ValueError(
            "Identity component cannot have both a full receipt and shard aggregation: "
            f"{sorted(overlap)}"
        )
    for component_id, aggregation in shard_aggregations.items():
        if aggregation.parent_component_id != component_id:
            raise ValueError(
                "Identity shard aggregation mapping key does not match parent componentId: "
                f"{component_id}"
            )
    unknown_receipts = set(receipts) - set(components)
    if unknown_receipts:
        raise ValueError(f"Adjudications have unknown components: {sorted(unknown_receipts)}")

    subject_ids = [
        str(row[0])
        for row in store.connection.execute(
            "SELECT subject_id FROM local_subjects ORDER BY subject_id"
        ).fetchall()
    ]
    covered_component_members: set[str] = set()
    clusters: list[tuple[str, ...]] = []
    component_solutions: dict[str, Any] = {}
    component_solver_inputs: dict[str, tuple[list[str], dict[tuple[str, str], int], list[HardConstraint], PartitionSolution]] = {}
    solver_rows: list[tuple[Any, ...]] = []
    status_counts: Counter[str] = Counter()
    adjudicated_count = 0

    for component_id, component in sorted(components.items()):
        member_ids = list(component["memberIds"])
        overlap = covered_component_members & set(member_ids)
        if overlap:
            raise ValueError(f"Resolution components overlap: {sorted(overlap)}")
        covered_component_members.update(member_ids)
        needs_adjudication = component_requires_agent(component)
        receipt = receipts.get(component_id)
        shard_aggregation = shard_aggregations.get(component_id)
        if needs_adjudication and receipt is None and shard_aggregation is None:
            raise ValueError(f"Missing adjudication for {component_id}")
        constraints = [_hard_constraint(row) for row in component["hardConstraints"]]
        if receipt is not None:
            validate_adjudication_receipt(receipt, component)
            constraints.extend(_agent_partition_constraints(receipt))
            adjudicated_count += 1
        elif shard_aggregation is not None:
            constraints.extend(shard_aggregation.constraints)
            adjudicated_count += 1
        pair_weights = _component_pair_weights(
            store,
            member_ids,
            model_version=model_version,
        )
        try:
            solution = solve_consistent_partition(
                member_ids,
                pair_weights,
                constraints,
            )
        except PartitionNotOptimalError as error:
            _record_failed_solver_run(
                store,
                run_id=run_id,
                component_id=component_id,
                solution=error.solution,
            )
            raise
        if receipt is not None:
            expected_partition = _normalized_partition([
                group["memberIds"] for group in receipt["entityGroups"]
            ])
            if _normalized_partition(solution.clusters) != expected_partition:
                raise ValueError(f"Solver partition disagrees with adjudication for {component_id}")
        status_counts[solution.status] += 1
        component_solutions[component_id] = {
            "clusters": [list(cluster) for cluster in solution.clusters],
            "objectiveValue": solution.objective_value,
            "bestObjectiveBound": solution.best_objective_bound,
            "status": solution.status,
            "wallTimeSeconds": solution.wall_time_seconds,
            "deterministicTimeSeconds": solution.deterministic_time_seconds,
            "conflicts": solution.conflicts,
            "branches": solution.branches,
            "adjudicated": receipt is not None,
        }
        component_solver_inputs[component_id] = (member_ids, pair_weights, constraints, solution)
        solver_rows.append(_solver_run_row(run_id, component_id, solution))
        clusters.extend(tuple(cluster) for cluster in solution.clusters)

    singleton_ids = sorted(set(subject_ids) - covered_component_members)
    clusters.extend((subject_id,) for subject_id in singleton_ids)
    flattened = [subject_id for cluster in clusters for subject_id in cluster]
    if len(flattened) != len(set(flattened)) or set(flattened) != set(subject_ids):
        raise ValueError("Entity partition does not cover every local subject exactly once")

    entities = [
        _entity_document(store, tuple(sorted(cluster)), solver_version=solver_version)
        for cluster in clusters
    ]
    entities.sort(key=lambda row: row["entityId"])
    entity_by_member = {
        member_id: entity["entityId"]
        for entity in entities
        for member_id in entity["memberIds"]
    }

    related_rows: list[dict[str, Any]] = []
    human_rows: list[tuple[str, list[dict[str, Any]]]] = []
    judgement_rows: list[tuple[Any, ...]] = []
    components_without_agent = {
        component_id: component
        for component_id, component in components.items()
        if not component_requires_agent(component)
    }
    for component_id, component in sorted(components_without_agent.items()):
        rows, judgements = _local_related_rows(
            store,
            run_id=run_id,
            component_id=component_id,
            component=component,
            entity_by_member=entity_by_member,
        )
        related_rows.extend(rows)
        judgement_rows.extend(judgements)

    # RELATED_ONLY is a separate relationship graph in v5. It is intentionally
    # absent from identity components, so materialize its pair ledger directly
    # after the entity partition is known.
    for left_id, right_id in store.connection.execute(
        "SELECT left_id, right_id FROM pair_scores "
        "WHERE model_version = ? AND terminal_state = 'RELATED_ONLY' "
        "ORDER BY left_id, right_id",
        [model_version],
    ).fetchall():
        left_id, right_id = str(left_id), str(right_id)
        source_entity_id = entity_by_member[left_id]
        target_entity_id = entity_by_member[right_id]
        if source_entity_id == target_entity_id:
            continue
        evidence_ids = sorted({
            str(block_id)
            for row in store.connection.execute(
                "SELECT evidence_block_ids FROM local_subjects WHERE subject_id IN (?, ?)",
                [left_id, right_id],
            ).fetchall()
            for block_id in (row[0] or [])
        })
        relation = "local_related_object_candidate"
        relation_id = _stable_id(
            "REL", [source_entity_id, target_entity_id, relation, *evidence_ids], ordered=True,
        )
        related_rows.append({
            "relationId": relation_id,
            "sourceEntityId": source_entity_id,
            "targetEntityId": target_entity_id,
            "relation": relation,
            "evidenceBlockIds": evidence_ids,
        })
        judgement_rows.append((
            run_id,
            "RELATION-GRAPH",
            f"local-related:{left_id}::{right_id}",
            "RELATED",
            [left_id, right_id],
            relation,
            evidence_ids,
        ))

    for component_id, receipt in sorted(receipts.items()):
        for group in receipt["entityGroups"]:
            judgement_rows.append((
                run_id,
                component_id,
                f"group:{group['groupKey']}",
                "ENTITY_GROUP",
                group["memberIds"],
                None,
                group["evidenceBlockIds"],
            ))
        for index, link in enumerate(receipt["relatedLinks"], 1):
            source_entity_id = entity_by_member[link["leftId"]]
            target_entity_id = entity_by_member[link["rightId"]]
            if source_entity_id == target_entity_id:
                raise ValueError(f"RELATED link collapsed inside one entity in {component_id}")
            relation_id = _stable_id(
                "REL",
                [source_entity_id, target_entity_id, link["relation"], *link["evidenceBlockIds"]],
                ordered=True,
            )
            related_rows.append({
                "relationId": relation_id,
                "sourceEntityId": source_entity_id,
                "targetEntityId": target_entity_id,
                "relation": link["relation"],
                "evidenceBlockIds": link["evidenceBlockIds"],
            })
            judgement_rows.append((
                run_id,
                component_id,
                f"related:{index:04d}",
                "RELATED",
                [link["leftId"], link["rightId"]],
                link["relation"],
                link["evidenceBlockIds"],
            ))
        if receipt["unresolvedPairs"]:
            human_rows.append((component_id, receipt["unresolvedPairs"]))
            for index, pair in enumerate(receipt["unresolvedPairs"], 1):
                judgement_rows.append((
                    run_id,
                    component_id,
                    f"unresolved:{index:04d}",
                    "UNRESOLVED",
                    [pair["leftId"], pair["rightId"]],
                    pair["relation"],
                    pair["evidenceBlockIds"],
                ))

    visual_member_ids = {
        str(row[0]) for row in store.connection.execute(
            "SELECT DISTINCT subject_id FROM appearances "
            "WHERE presence_mode IN ('direct', 'clear_media')"
        ).fetchall()
    }
    for component_id, aggregation in sorted(shard_aggregations.items()):
        if not aggregation.unresolved_decisions:
            continue
        # One human decision is one irreducible transitive ambiguity. Pairs
        # sharing a supernode are one choice; independent pairs remain separate
        # rows even when they originated in the same parent component.
        decision_edges = [
            (decision.left_id, decision.right_id)
            for decision in aggregation.unresolved_decisions
        ]
        decision_groups = connected_components(
            (endpoint for edge in decision_edges for endpoint in edge),
            decision_edges,
        )
        human_decision_ids: set[str] = set()
        for ordinal, member_group in enumerate(decision_groups, 1):
            grouped_decisions = [
                decision for decision in aggregation.unresolved_decisions if (
                    decision.left_id in member_group or decision.right_id in member_group
                )
            ]
            solver_members, pair_weights, constraints, base_solution = component_solver_inputs[component_id]
            alternatives = build_partition_alternatives(
                member_ids=solver_members,
                pair_weights=pair_weights,
                constraints=constraints,
                base_solution=base_solution,
                unresolved_decisions=grouped_decisions,
                visual_member_ids=visual_member_ids,
            )
            if not alternatives:
                continue
            unresolved_pairs = [{
                "decisionId": decision.decision_id,
                "leftId": decision.left_id,
                "rightId": decision.right_id,
                "memberIds": list(decision.member_ids),
                "relation": decision.relation,
                "evidenceBlockIds": list(decision.evidence_block_ids),
                "affectedMemberIds": sorted({
                    member for value in grouped_decisions for member in value.member_ids
                }),
                "visualMemberIds": sorted({
                    member for value in grouped_decisions for member in value.member_ids
                    if member in visual_member_ids
                }),
                "partitionAlternatives": alternatives,
            } for decision in grouped_decisions]
            human_rows.append((f"{component_id}:D{ordinal:03d}", unresolved_pairs))
            human_decision_ids.update(decision.decision_id for decision in grouped_decisions)
        for decision in aggregation.unresolved_decisions:
            if decision.decision_id not in human_decision_ids:
                continue
            judgement_rows.append((
                run_id,
                component_id,
                f"shard-unresolved:{decision.shard_id}:{decision.edge_id}",
                "UNRESOLVED",
                [decision.left_id, decision.right_id],
                decision.relation,
                list(decision.evidence_block_ids),
            ))

    # Preserve every script relation at entity level. Pairwise RELATED_ONLY is
    # an additional audit relation, not a replacement for member_of, wears,
    # holding, part_of and the other facts needed by production routing.
    for relation_id, source_subject_id, predicate, target_subject_id, evidence_ids in (
        store.connection.execute(
            "SELECT relation_id, source_subject_id, predicate, target_subject_id, "
            "evidence_block_ids FROM relations ORDER BY relation_id"
        ).fetchall()
    ):
        source_entity_id = entity_by_member.get(str(source_subject_id))
        target_entity_id = entity_by_member.get(str(target_subject_id))
        if (
            source_entity_id is None
            or target_entity_id is None
            or source_entity_id == target_entity_id
        ):
            continue
        related_rows.append({
            "relationId": f"SCRIPT-{relation_id}",
            "sourceEntityId": source_entity_id,
            "targetEntityId": target_entity_id,
            "relation": str(predicate),
            "evidenceBlockIds": evidence_ids or [],
        })

    related_rows = _deduplicate_related_rows(related_rows)

    connection = store.connection
    connection.execute("BEGIN TRANSACTION")
    try:
        for table in [
            "entity_memberships", "entities", "solver_runs", "agent_judgements",
            "entity_relations", "human_components",
        ]:
            connection.execute(f"DELETE FROM {table} WHERE run_id = ?", [run_id])
        connection.executemany(
            "INSERT INTO entities "
            "(run_id, entity_id, domain, canonical_surface, aliases, first_episode, "
            "last_episode, has_visual_presence, produces_asset_candidate, solver_version) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [(
                run_id,
                entity["entityId"],
                entity["domain"],
                entity["canonicalSurface"],
                entity["aliases"],
                entity["firstEpisode"],
                entity["lastEpisode"],
                entity["hasVisualPresence"],
                entity["producesAssetCandidate"],
                solver_version,
            ) for entity in entities],
        )
        connection.executemany(
            "INSERT INTO entity_memberships "
            "(run_id, entity_id, subject_id, solver_version) VALUES (?, ?, ?, ?)",
            [
                (run_id, entity["entityId"], member_id, solver_version)
                for entity in entities
                for member_id in entity["memberIds"]
            ],
        )
        if solver_rows:
            connection.executemany(
                "INSERT INTO solver_runs "
                "(run_id, component_id, status, objective_value, best_objective_bound, "
                "wall_time_seconds, deterministic_time_seconds, conflicts, branches) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                solver_rows,
            )
        if judgement_rows:
            connection.executemany(
                "INSERT INTO agent_judgements "
                "(run_id, component_id, decision_key, decision_kind, member_ids, relation, "
                "evidence_block_ids) VALUES (?, ?, ?, ?, ?, ?, ?)",
                judgement_rows,
            )
        if related_rows:
            connection.executemany(
                "INSERT INTO entity_relations "
                "(run_id, relation_id, source_entity_id, target_entity_id, relation, "
                "evidence_block_ids) VALUES (?, ?, ?, ?, ?, ?)",
                [(
                    run_id,
                    row["relationId"],
                    row["sourceEntityId"],
                    row["targetEntityId"],
                    row["relation"],
                    row["evidenceBlockIds"],
                ) for row in related_rows],
            )
        if human_rows:
            connection.executemany(
                "INSERT INTO human_components "
                "(run_id, component_id, unresolved_pairs) VALUES (?, ?, ?)",
                [
                    (run_id, component_id, json.dumps(pairs, ensure_ascii=False))
                    for component_id, pairs in human_rows
                ],
            )
        connection.execute("COMMIT")
    except Exception:
        connection.execute("ROLLBACK")
        raise

    report = EntityMaterializationReport(
        run_id=run_id,
        subject_count=len(subject_ids),
        entity_count=len(entities),
        singleton_entity_count=len(singleton_ids),
        solved_component_count=len(components),
        adjudicated_component_count=adjudicated_count,
        related_entity_count=len(related_rows),
        human_component_count=len(human_rows),
        solver_status_counts=dict(sorted(status_counts.items())),
    )
    return [{**entity} for entity in entities], report


def write_entity_materialization(
    output_directory: str | Path,
    entities: list[dict[str, Any]],
    report: EntityMaterializationReport,
    *,
    component_solutions: dict[str, Any] | None = None,
) -> None:
    root = Path(output_directory)
    root.mkdir(parents=True, exist_ok=True)
    (root / "entities.json").write_text(
        json.dumps(entities, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    payload = asdict(report)
    if component_solutions is not None:
        payload["componentSolutions"] = component_solutions
    (root / "report.json").write_text(
        json.dumps(payload, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
