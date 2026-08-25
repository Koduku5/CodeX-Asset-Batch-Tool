"""Safely reduce shard-local Agent receipts to parent identity decisions.

Capacity shards deliberately overlap: a member can be supplied as context for
more than one ambiguous edge.  Consequently, a shard's complete partition is
*not* a parent-component partition.  Only the ambiguous edges explicitly
owned by a shard may become global MUST_LINK/CANNOT_LINK constraints.  The
parent component's existing CP-SAT solve remains the single authority that
combines those decisions with all pair weights and deterministic constraints.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Mapping

from .adjudication_validation import (
    preserve_continuity_ambiguities,
    validate_adjudication_receipt,
)
from .contracts import ConstraintKind, HardConstraint
from .identity_sharding import IdentityShard


class IdentityShardAggregationError(ValueError):
    """Shard receipts cannot be safely reduced to a parent component."""


@dataclass(frozen=True, slots=True)
class ShardUnresolvedDecision:
    """An owned ambiguity that must remain reviewable at parent scope."""

    parent_component_id: str
    shard_id: str
    edge_id: str
    left_id: str
    right_id: str
    relation: str
    evidence_block_ids: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class IdentityShardAggregation:
    """The narrow, globally safe result of all receipts for one shard plan."""

    parent_component_id: str
    constraints: tuple[HardConstraint, ...]
    unresolved_decisions: tuple[ShardUnresolvedDecision, ...]


def _pair_key(left_id: str, right_id: str) -> tuple[str, str]:
    return tuple(sorted((left_id, right_id)))


def _validate_plan(shards: list[IdentityShard]) -> str:
    if not shards:
        raise IdentityShardAggregationError("Identity shard aggregation requires at least one shard")
    parent_component_ids = {shard.parent_component_id for shard in shards}
    if len(parent_component_ids) != 1 or not next(iter(parent_component_ids)):
        raise IdentityShardAggregationError("Identity shards must have one non-empty parent componentId")
    shard_ids = [shard.shard_id for shard in shards]
    if len(shard_ids) != len(set(shard_ids)):
        raise IdentityShardAggregationError("Identity shard IDs must be unique")
    owned_edge_ids = [
        edge_id
        for shard in shards
        for edge_id in shard.owned_ambiguous_edge_ids
    ]
    if len(owned_edge_ids) != len(set(owned_edge_ids)):
        raise IdentityShardAggregationError("An AMBIGUOUS edge has more than one shard owner")
    for shard in shards:
        if shard.component.get("componentId") != shard.shard_id:
            raise IdentityShardAggregationError(
                f"Identity shard componentId mismatch: {shard.shard_id}"
            )
        if tuple(sorted(shard.component.get("memberIds", []))) != shard.member_ids:
            raise IdentityShardAggregationError(
                f"Identity shard member coverage mismatch: {shard.shard_id}"
            )
        edge_ids = {
            row.get("edgeId")
            for row in shard.component.get("scoredEdges", [])
            if isinstance(row, dict) and row.get("terminalState") == "AMBIGUOUS"
        }
        if edge_ids != set(shard.owned_ambiguous_edge_ids):
            raise IdentityShardAggregationError(
                f"Identity shard AMBIGUOUS ownership mismatch: {shard.shard_id}"
            )
    return next(iter(parent_component_ids))


def _owned_edges(shard: IdentityShard) -> list[dict[str, Any]]:
    edges_by_id = {
        row["edgeId"]: row
        for row in shard.component["scoredEdges"]
        if row.get("terminalState") == "AMBIGUOUS"
    }
    return [edges_by_id[edge_id] for edge_id in shard.owned_ambiguous_edge_ids]


def _groups_by_member(receipt: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {
        member_id: group
        for group in receipt["entityGroups"]
        for member_id in group["memberIds"]
    }


def _unresolved_by_pair(receipt: dict[str, Any]) -> dict[tuple[str, str], dict[str, Any]]:
    result: dict[tuple[str, str], dict[str, Any]] = {}
    for pair in receipt["unresolvedPairs"]:
        key = _pair_key(pair["leftId"], pair["rightId"])
        existing = result.get(key)
        if existing is not None and existing != pair:
            raise IdentityShardAggregationError(
                "A shard has conflicting unresolved decisions for "
                f"{key[0]} / {key[1]}"
            )
        result[key] = pair
    return result


def aggregate_identity_shard_receipts(
    shards: list[IdentityShard],
    receipts_by_shard_id: Mapping[str, dict[str, Any]],
) -> IdentityShardAggregation:
    """Validate receipts and reduce only their owned AMBIGUOUS edge decisions.

    ``relatedLinks`` are deliberately excluded.  They are non-identity data
    and must not be allowed to alter the entity partition merely because they
    travelled in a capacity shard.  Likewise, non-owned pairs in a local
    ``entityGroups`` partition are contextual observations, not parent-level
    CANNOT_LINK evidence.
    """

    parent_component_id = _validate_plan(shards)
    expected_shard_ids = {shard.shard_id for shard in shards}
    received_shard_ids = set(receipts_by_shard_id)
    missing = sorted(expected_shard_ids - received_shard_ids)
    unknown = sorted(received_shard_ids - expected_shard_ids)
    if missing or unknown:
        raise IdentityShardAggregationError(
            f"Identity shard receipts do not match plan; missing={missing}, unknown={unknown}"
        )

    constraints: list[HardConstraint] = []
    unresolved_decisions: list[ShardUnresolvedDecision] = []
    for shard in sorted(shards, key=lambda row: row.shard_id):
        receipt = receipts_by_shard_id[shard.shard_id]
        if not isinstance(receipt, dict):
            raise IdentityShardAggregationError(
                f"Identity shard receipt must be an object: {shard.shard_id}"
            )
        validate_adjudication_receipt(receipt, shard.component)
        effective_receipt = preserve_continuity_ambiguities(receipt, shard.component)
        validate_adjudication_receipt(effective_receipt, shard.component)
        groups_by_member = _groups_by_member(effective_receipt)
        unresolved_by_pair = _unresolved_by_pair(effective_receipt)
        for edge in _owned_edges(shard):
            edge_id = edge["edgeId"]
            left_id, right_id = edge["leftId"], edge["rightId"]
            pair = unresolved_by_pair.get(_pair_key(left_id, right_id))
            if pair is not None:
                unresolved_decisions.append(ShardUnresolvedDecision(
                    parent_component_id=parent_component_id,
                    shard_id=shard.shard_id,
                    edge_id=edge_id,
                    left_id=left_id,
                    right_id=right_id,
                    relation=pair["relation"],
                    evidence_block_ids=tuple(sorted(pair["evidenceBlockIds"])),
                ))
                continue
            left_group, right_group = groups_by_member[left_id], groups_by_member[right_id]
            same_entity = left_group["groupKey"] == right_group["groupKey"]
            kind = ConstraintKind.MUST_LINK if same_entity else ConstraintKind.CANNOT_LINK
            evidence_ids = set(left_group["evidenceBlockIds"])
            evidence_ids.update(right_group["evidenceBlockIds"])
            constraints.append(HardConstraint(
                left_id=left_id,
                right_id=right_id,
                kind=kind,
                reason=(
                    f"Agent shard {shard.shard_id} owns AMBIGUOUS edge {edge_id} "
                    f"as {'SAME' if same_entity else 'DIFFERENT'}"
                ),
                evidence_block_ids=tuple(sorted(evidence_ids)),
            ))
    return IdentityShardAggregation(
        parent_component_id=parent_component_id,
        constraints=tuple(sorted(
            constraints,
            key=lambda row: (row.left_id, row.right_id, row.kind.value, row.reason),
        )),
        unresolved_decisions=tuple(sorted(
            unresolved_decisions,
            key=lambda row: (row.edge_id, row.left_id, row.right_id),
        )),
    )


__all__ = [
    "IdentityShardAggregation",
    "IdentityShardAggregationError",
    "ShardUnresolvedDecision",
    "aggregate_identity_shard_receipts",
]
