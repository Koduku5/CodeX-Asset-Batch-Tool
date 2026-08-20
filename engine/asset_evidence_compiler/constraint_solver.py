from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass

from ortools.sat.python import cp_model

from .contracts import ConstraintKind, HardConstraint


@dataclass(frozen=True, slots=True)
class PartitionSolution:
    clusters: tuple[tuple[str, ...], ...]
    objective_value: float
    status: str
    best_objective_bound: float | None = None
    wall_time_seconds: float = 0.0
    deterministic_time_seconds: float = 0.0
    conflicts: int = 0
    branches: int = 0


class PartitionNotOptimalError(RuntimeError):
    """Fail-closed solver outcome which retains the complete audit metrics."""

    def __init__(self, solution: PartitionSolution):
        self.solution = solution
        super().__init__(
            f"Entity partition was not proven optimal: {solution.status}; "
            f"objective={solution.objective_value}, "
            f"best_bound={solution.best_objective_bound}, "
            f"wall_seconds={solution.wall_time_seconds}"
        )


class _UnionFind:
    def __init__(self, values: list[str]):
        self.parent = {value: value for value in values}

    def find(self, value: str) -> str:
        parent = self.parent[value]
        if parent != value:
            self.parent[value] = self.find(parent)
        return self.parent[value]

    def union(self, left: str, right: str) -> None:
        left_root = self.find(left)
        right_root = self.find(right)
        if left_root == right_root:
            return
        # Stable roots keep solver inputs and resulting ids deterministic.
        if right_root < left_root:
            left_root, right_root = right_root, left_root
        self.parent[right_root] = left_root


def solve_consistent_partition(
    node_ids: list[str],
    pair_weights: dict[tuple[str, str], int],
    constraints: list[HardConstraint] | None = None,
    *,
    max_time_seconds: float = 10.0,
) -> PartitionSolution:
    """Solve signed correlation clustering with hard identity constraints.

    Components are intentionally small. Cluster labels encode transitivity without
    adding explicit triangle constraints.
    """

    if not node_ids:
        return PartitionSolution(
            (), 0.0, "EMPTY", best_objective_bound=0.0,
        )

    ordered = sorted(set(node_ids))
    node_set = set(ordered)
    all_constraints = list(constraints or [])
    for constraint in all_constraints:
        if constraint.left_id not in node_set or constraint.right_id not in node_set:
            raise ValueError(
                "Constraint endpoint is outside the resolution component: "
                f"{constraint.left_id}::{constraint.right_id}"
            )

    # Contract deterministic equivalence classes before CP-SAT. This removes
    # redundant labels/booleans while preserving the exact objective: weights
    # inside a MUST_LINK class become a constant, and weights between classes
    # are summed onto one quotient-graph edge.
    union_find = _UnionFind(ordered)
    for constraint in all_constraints:
        if constraint.kind == ConstraintKind.MUST_LINK:
            union_find.union(constraint.left_id, constraint.right_id)
        elif constraint.kind != ConstraintKind.CANNOT_LINK:
            raise ValueError(f"Unsupported constraint kind: {constraint.kind}")

    members_by_root: dict[str, list[str]] = defaultdict(list)
    for node_id in ordered:
        members_by_root[union_find.find(node_id)].append(node_id)
    supernodes = sorted(
        (tuple(sorted(members)) for members in members_by_root.values()),
        key=lambda members: members[0],
    )
    super_index_by_node = {
        node_id: super_index
        for super_index, members in enumerate(supernodes)
        for node_id in members
    }
    cannot_super_pairs: set[tuple[int, int]] = set()
    for constraint in all_constraints:
        if constraint.kind != ConstraintKind.CANNOT_LINK:
            continue
        left_index = super_index_by_node[constraint.left_id]
        right_index = super_index_by_node[constraint.right_id]
        if left_index == right_index:
            raise RuntimeError(
                "Inconsistent identity constraints: MUST_LINK closure conflicts "
                f"with CANNOT_LINK {constraint.left_id}::{constraint.right_id}"
            )
        cannot_super_pairs.add(tuple(sorted((left_index, right_index))))

    quotient_weights: dict[tuple[int, int], int] = defaultdict(int)
    constant_objective = 0
    for left_index in range(len(ordered)):
        for right_index in range(left_index + 1, len(ordered)):
            key = (ordered[left_index], ordered[right_index])
            reverse_key = (key[1], key[0])
            weight = int(pair_weights.get(key, pair_weights.get(reverse_key, 0)))
            if not weight:
                continue
            left_super = super_index_by_node[key[0]]
            right_super = super_index_by_node[key[1]]
            if left_super == right_super:
                constant_objective += weight
            else:
                quotient_weights[tuple(sorted((left_super, right_super)))] += weight

    if len(supernodes) == 1:
        return PartitionSolution(
            clusters=(supernodes[0],),
            objective_value=float(constant_objective),
            status="OPTIMAL",
            best_objective_bound=float(constant_objective),
        )

    model = cp_model.CpModel()
    labels = [
        model.new_int_var(0, len(supernodes) - 1, f"cluster_{index}")
        for index in range(len(supernodes))
    ]
    model.add(labels[0] == 0)
    for index, label in enumerate(labels):
        model.add(label <= index)

    same_vars: dict[tuple[int, int], cp_model.IntVar] = {}
    objective_terms: list[cp_model.LinearExpr] = []
    for left_index in range(len(supernodes)):
        for right_index in range(left_index + 1, len(supernodes)):
            same = model.new_bool_var(f"same_{left_index}_{right_index}")
            model.add(labels[left_index] == labels[right_index]).only_enforce_if(same)
            model.add(labels[left_index] != labels[right_index]).only_enforce_if(same.negated())
            same_vars[(left_index, right_index)] = same
            weight = quotient_weights.get((left_index, right_index), 0)
            if weight:
                objective_terms.append(weight * same)

    for left_index, right_index in sorted(cannot_super_pairs):
        model.add(labels[left_index] != labels[right_index])

    model.maximize(sum(objective_terms))
    solver = cp_model.CpSolver()
    solver.parameters.max_time_in_seconds = max_time_seconds
    solver.parameters.num_search_workers = 1
    status = solver.solve(model)
    status_name = solver.status_name(status)
    metrics = {
        "objective_value": float(solver.objective_value + constant_objective),
        "best_objective_bound": float(
            solver.best_objective_bound + constant_objective
        ),
        "wall_time_seconds": float(solver.wall_time),
        "deterministic_time_seconds": float(solver.response_proto.deterministic_time),
        "conflicts": int(solver.num_conflicts),
        "branches": int(solver.num_branches),
    }
    if status != cp_model.OPTIMAL:
        # FEASIBLE is not a proof of optimality. Never expose its provisional
        # labels as an automatic entity partition; preserve metrics so the
        # materializer can durably record why it failed closed.
        raise PartitionNotOptimalError(
            PartitionSolution(clusters=(), status=status_name, **metrics)
        )

    by_label: dict[int, list[str]] = {}
    for super_index, members in enumerate(supernodes):
        by_label.setdefault(solver.value(labels[super_index]), []).extend(members)
    clusters = tuple(
        tuple(sorted(cluster))
        for _, cluster in sorted(by_label.items(), key=lambda item: min(item[1]))
    )
    return PartitionSolution(
        clusters=clusters,
        status=status_name,
        **metrics,
    )


__all__ = [
    "PartitionNotOptimalError",
    "PartitionSolution",
    "solve_consistent_partition",
]
