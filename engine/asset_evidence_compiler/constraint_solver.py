from __future__ import annotations

from dataclasses import dataclass

from ortools.sat.python import cp_model

from .contracts import ConstraintKind, HardConstraint


@dataclass(frozen=True, slots=True)
class PartitionSolution:
    clusters: tuple[tuple[str, ...], ...]
    objective_value: float
    status: str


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
        return PartitionSolution((), 0.0, "EMPTY")

    ordered = sorted(set(node_ids))
    index_by_id = {node_id: index for index, node_id in enumerate(ordered)}
    model = cp_model.CpModel()
    labels = [model.new_int_var(0, len(ordered) - 1, f"cluster_{index}") for index in range(len(ordered))]
    model.add(labels[0] == 0)
    for index, label in enumerate(labels):
        model.add(label <= index)

    same_vars: dict[tuple[int, int], cp_model.IntVar] = {}
    objective_terms: list[cp_model.LinearExpr] = []
    for left_index in range(len(ordered)):
        for right_index in range(left_index + 1, len(ordered)):
            same = model.new_bool_var(f"same_{left_index}_{right_index}")
            model.add(labels[left_index] == labels[right_index]).only_enforce_if(same)
            model.add(labels[left_index] != labels[right_index]).only_enforce_if(same.negated())
            same_vars[(left_index, right_index)] = same
            key = (ordered[left_index], ordered[right_index])
            reverse_key = (key[1], key[0])
            weight = pair_weights.get(key, pair_weights.get(reverse_key, 0))
            if weight:
                objective_terms.append(weight * same)

    for constraint in constraints or []:
        left_index = index_by_id[constraint.left_id]
        right_index = index_by_id[constraint.right_id]
        if constraint.kind == ConstraintKind.MUST_LINK:
            model.add(labels[left_index] == labels[right_index])
        elif constraint.kind == ConstraintKind.CANNOT_LINK:
            model.add(labels[left_index] != labels[right_index])
        else:
            raise ValueError(f"Unsupported constraint kind: {constraint.kind}")

    model.maximize(sum(objective_terms))
    solver = cp_model.CpSolver()
    solver.parameters.max_time_in_seconds = max_time_seconds
    solver.parameters.num_search_workers = 1
    status = solver.solve(model)
    status_name = solver.status_name(status)
    if status not in {cp_model.OPTIMAL, cp_model.FEASIBLE}:
        raise RuntimeError(f"No consistent entity partition: {status_name}")

    by_label: dict[int, list[str]] = {}
    for index, node_id in enumerate(ordered):
        by_label.setdefault(solver.value(labels[index]), []).append(node_id)
    clusters = tuple(
        tuple(cluster)
        for _, cluster in sorted(by_label.items(), key=lambda item: min(item[1]))
    )
    return PartitionSolution(
        clusters=clusters,
        objective_value=solver.objective_value,
        status=status_name,
    )

