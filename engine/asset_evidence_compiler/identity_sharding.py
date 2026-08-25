"""Deterministic, evidence-preserving capacity plans for identity components.

This module deliberately plans only the Agent work boundary.  It does not
change the authoritative component or solve a final partition; that remains a
single global CP-SAT step.  A future receipt aggregator can therefore consume
these shards without confusing a transport budget with entity truth.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from .adjudication_prompt import build_adjudication_prompt


class IdentityShardCapacityError(ValueError):
    """One indivisible identity decision cannot fit the configured budget."""


@dataclass(frozen=True, slots=True)
class IdentityShard:
    parent_component_id: str
    shard_id: str
    member_ids: tuple[str, ...]
    owned_ambiguous_edge_ids: tuple[str, ...]
    prompt_utf8_bytes: int
    component: dict[str, Any]


def _member_ids(component: dict[str, Any]) -> list[str]:
    values = component.get("memberIds")
    if (
        not isinstance(values, list)
        or not values
        or any(not isinstance(value, str) or not value for value in values)
        or len(set(values)) != len(values)
    ):
        raise ValueError("Identity component memberIds are invalid")
    return sorted(values)


def _must_link_units(component: dict[str, Any], member_ids: list[str]) -> dict[str, tuple[str, ...]]:
    parent = {member_id: member_id for member_id in member_ids}

    def find(member_id: str) -> str:
        while parent[member_id] != member_id:
            parent[member_id] = parent[parent[member_id]]
            member_id = parent[member_id]
        return member_id

    constraints = component.get("hardConstraints", [])
    if not isinstance(constraints, list) or not all(isinstance(row, dict) for row in constraints):
        raise ValueError("Identity component hardConstraints are invalid")
    for constraint in constraints:
        if constraint.get("kind") != "MUST_LINK":
            continue
        left_id = constraint.get("leftId")
        right_id = constraint.get("rightId")
        if left_id not in parent or right_id not in parent:
            raise ValueError("Identity component MUST_LINK references an unknown member")
        left_root, right_root = find(left_id), find(right_id)
        if left_root != right_root:
            parent[right_root] = left_root
    groups: dict[str, list[str]] = {}
    for member_id in member_ids:
        groups.setdefault(find(member_id), []).append(member_id)
    return {
        member_id: tuple(sorted(groups[find(member_id)]))
        for member_id in member_ids
    }


def _ambiguous_edges(component: dict[str, Any], member_ids: set[str]) -> list[dict[str, Any]]:
    edges = component.get("scoredEdges", [])
    if not isinstance(edges, list) or not all(isinstance(row, dict) for row in edges):
        raise ValueError("Identity component scoredEdges are invalid")
    result = []
    for edge in edges:
        if edge.get("terminalState") != "AMBIGUOUS":
            continue
        edge_id = edge.get("edgeId")
        left_id, right_id = edge.get("leftId"), edge.get("rightId")
        if (
            not isinstance(edge_id, str) or not edge_id
            or left_id not in member_ids or right_id not in member_ids
        ):
            raise ValueError("Identity ambiguous edge is invalid")
        result.append(edge)
    if len({edge["edgeId"] for edge in result}) != len(result):
        raise ValueError("Identity ambiguous edge IDs must be unique")
    return sorted(result, key=lambda row: row["edgeId"])


def _relevant_retrieved_evidence(
    component: dict[str, Any],
    member_ids: set[str],
) -> list[dict[str, Any]]:
    members = component.get("members", [])
    if not isinstance(members, list):
        raise ValueError("Identity component members are invalid")
    terms = {
        str(term).strip()
        for member in members
        if isinstance(member, dict) and member.get("subjectId") in member_ids
        for term in [member.get("surface"), *(member.get("aliases") or [])]
        if isinstance(term, str) and term.strip()
    }
    retrieved = component.get("retrievedEvidence", [])
    if not isinstance(retrieved, list) or not all(isinstance(row, dict) for row in retrieved):
        raise ValueError("Identity component retrievedEvidence is invalid")
    return [
        row for row in retrieved
        if not row.get("matchedTerms")
        or bool(terms & set(row.get("matchedTerms", [])))
    ]


def _shard_component(
    component: dict[str, Any],
    *,
    shard_id: str,
    member_ids: set[str],
    owned_edge_ids: set[str],
) -> dict[str, Any]:
    members = component.get("members", [])
    selected_members = [
        row for row in members
        if isinstance(row, dict) and row.get("subjectId") in member_ids
    ]
    if {row.get("subjectId") for row in selected_members} != member_ids:
        raise ValueError("Identity shard member dossier coverage is invalid")
    constraints = component.get("hardConstraints", [])
    edges = component.get("scoredEdges", [])
    return {
        "schemaVersion": component.get("schemaVersion"),
        "componentId": shard_id,
        "modelVersion": component.get("modelVersion"),
        "memberIds": sorted(member_ids),
        "members": selected_members,
        "retrievedEvidence": _relevant_retrieved_evidence(component, member_ids),
        "hardConstraints": [
            row for row in constraints
            if row.get("leftId") in member_ids and row.get("rightId") in member_ids
        ],
        "scoredEdges": [
            row for row in edges
            if (
                row.get("edgeId") in owned_edge_ids
                or (
                    row.get("terminalState") == "AUTO_SAME"
                    and row.get("leftId") in member_ids
                    and row.get("rightId") in member_ids
                )
            )
        ],
    }


def plan_identity_shards(
    component: dict[str, Any],
    *,
    max_prompt_utf8_bytes: int,
) -> list[IdentityShard]:
    """Partition AMBIGUOUS decisions into byte-bounded, overlap-safe shards.

    Every AMBIGUOUS edge is owned by exactly one shard.  Its two endpoint
    MUST_LINK closures always travel together, so no deterministic identity
    constraint is split by the capacity planner.  The output uses the same
    compact prompt builder as production, making the byte budget observable
    rather than a character-count proxy.
    """

    if not isinstance(max_prompt_utf8_bytes, int) or max_prompt_utf8_bytes <= 0:
        raise ValueError("Identity shard prompt budget must be a positive integer")
    parent_component_id = component.get("componentId")
    if not isinstance(parent_component_id, str) or not parent_component_id:
        raise ValueError("Identity componentId is invalid")
    member_ids = _member_ids(component)
    units = _must_link_units(component, member_ids)
    edges = _ambiguous_edges(component, set(member_ids))
    if not edges:
        return []

    shards: list[IdentityShard] = []
    pending_members: set[str] = set()
    pending_edges: set[str] = set()

    def candidate(edge_ids: set[str], selected_members: set[str], ordinal: int) -> IdentityShard:
        shard_id = f"{parent_component_id}-S{ordinal:03d}"
        shard_component = _shard_component(
            component,
            shard_id=shard_id,
            member_ids=selected_members,
            owned_edge_ids=edge_ids,
        )
        prompt_bytes = len(build_adjudication_prompt(shard_component).encode("utf-8"))
        return IdentityShard(
            parent_component_id=parent_component_id,
            shard_id=shard_id,
            member_ids=tuple(sorted(selected_members)),
            owned_ambiguous_edge_ids=tuple(sorted(edge_ids)),
            prompt_utf8_bytes=prompt_bytes,
            component=shard_component,
        )

    for edge in edges:
        edge_members = set(units[edge["leftId"]]) | set(units[edge["rightId"]])
        edge_ids = {edge["edgeId"]}
        if not pending_edges:
            singleton = candidate(edge_ids, edge_members, len(shards) + 1)
            if singleton.prompt_utf8_bytes > max_prompt_utf8_bytes:
                raise IdentityShardCapacityError(
                    f"{parent_component_id} ambiguous edge {edge['edgeId']} needs "
                    f"{singleton.prompt_utf8_bytes} bytes, above budget {max_prompt_utf8_bytes}; "
                    "its MUST_LINK closure is indivisible"
                )
            pending_members, pending_edges = edge_members, edge_ids
            continue
        expanded = candidate(
            pending_edges | edge_ids,
            pending_members | edge_members,
            len(shards) + 1,
        )
        if expanded.prompt_utf8_bytes <= max_prompt_utf8_bytes:
            pending_members |= edge_members
            pending_edges |= edge_ids
            continue
        shards.append(candidate(pending_edges, pending_members, len(shards) + 1))
        singleton = candidate(edge_ids, edge_members, len(shards) + 2)
        if singleton.prompt_utf8_bytes > max_prompt_utf8_bytes:
                raise IdentityShardCapacityError(
                    f"{parent_component_id} ambiguous edge {edge['edgeId']} needs "
                    f"{singleton.prompt_utf8_bytes} bytes, above budget {max_prompt_utf8_bytes}; "
                    "its MUST_LINK closure is indivisible"
            )
        pending_members, pending_edges = edge_members, edge_ids
    if pending_edges:
        shards.append(candidate(pending_edges, pending_members, len(shards) + 1))

    covered = [edge_id for shard in shards for edge_id in shard.owned_ambiguous_edge_ids]
    expected = [edge["edgeId"] for edge in edges]
    if sorted(covered) != expected or len(covered) != len(set(covered)):
        raise RuntimeError("Identity shard plan does not cover each ambiguous edge exactly once")
    if any(shard.prompt_utf8_bytes > max_prompt_utf8_bytes for shard in shards):
        raise RuntimeError("Identity shard plan exceeds its prompt budget")
    return shards


__all__ = ["IdentityShard", "IdentityShardCapacityError", "plan_identity_shards"]
