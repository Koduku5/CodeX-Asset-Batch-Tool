from __future__ import annotations

from typing import Any, Iterable

from .constraint_solver import (
    PartitionNotOptimalError,
    PartitionSolution,
    solve_consistent_partition,
)
from .contracts import ConstraintKind, HardConstraint


def _normalized_partition(
    clusters: Iterable[Iterable[str]], affected: set[str],
) -> tuple[tuple[str, ...], ...]:
    return tuple(sorted(
        (tuple(sorted(set(cluster) & affected)) for cluster in clusters if set(cluster) & affected),
        key=lambda group: group[0],
    ))


def build_partition_alternatives(
    *,
    member_ids: list[str],
    pair_weights: dict[tuple[str, str], int],
    constraints: list[HardConstraint],
    base_solution: PartitionSolution,
    unresolved_decisions: Iterable[Any],
    visual_member_ids: set[str],
) -> list[dict[str, Any]]:
    """Return at most three globally verified, materially equivalent choices.

    Agent ``INSUFFICIENT`` establishes that both identity readings remain
    evidence-supported. CP-SAT then verifies their global consistency. A
    forced partition is presented only when its objective remains within one
    weak pair (or two percent of the optimum), preventing low-confidence model
    output from creating review work when the global solution is decisive.
    """

    decisions = list(unresolved_decisions)
    affected = {member for decision in decisions for member in decision.member_ids}
    if not affected:
        return []
    tolerance = max(1000.0, abs(base_solution.objective_value) * 0.02)
    candidates: list[tuple[str, str, PartitionSolution]] = [
        ("keep_partition", "保留全局最优分区", base_solution),
    ]
    for option_id, label, kind in (
        ("same", "合并这组身份链", ConstraintKind.MUST_LINK),
        ("different", "拆分这组身份链", ConstraintKind.CANNOT_LINK),
    ):
        forced = [
            HardConstraint(
                left_id=decision.left_id,
                right_id=decision.right_id,
                kind=kind,
                reason=f"Human review alternative {option_id}:{decision.decision_id}",
                evidence_block_ids=decision.evidence_block_ids,
            )
            for decision in decisions
        ]
        try:
            solution = solve_consistent_partition(member_ids, pair_weights, [*constraints, *forced])
        except PartitionNotOptimalError:
            raise
        except RuntimeError:
            continue
        if base_solution.objective_value - solution.objective_value <= tolerance:
            candidates.append((option_id, label, solution))

    result: list[dict[str, Any]] = []
    seen: set[tuple[tuple[str, ...], ...]] = set()
    base_visual_count = 0
    for cluster in base_solution.clusters:
        if set(cluster) & affected & visual_member_ids:
            base_visual_count += 1
    for option_id, label, solution in candidates:
        partition = _normalized_partition(solution.clusters, affected)
        if partition in seen:
            continue
        seen.add(partition)
        visual_count = sum(bool(set(group) & visual_member_ids) for group in partition)
        result.append({
            "caseOptionId": option_id,
            "label": label,
            "partition": [list(group) for group in partition],
            "objectiveValue": solution.objective_value,
            "objectiveDelta": base_solution.objective_value - solution.objective_value,
            "productionImpact": {
                "visualEntityCount": visual_count,
                "changesVisualEntityCount": visual_count != base_visual_count,
                "changesIdentityAssignment": partition != _normalized_partition(
                    base_solution.clusters, affected,
                ),
                "affectedVisualMemberCount": len(affected & visual_member_ids),
            },
        })
        if len(result) == 3:
            break
    return result if len(result) >= 2 else []


__all__ = ["build_partition_alternatives"]
