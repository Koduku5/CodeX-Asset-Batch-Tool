from __future__ import annotations

from collections.abc import Iterable

import networkx as nx

from engine.asset_evidence_compiler.contracts import (
    ConstraintKind,
    HardConstraint,
    LocalSubjectRecord,
    PairTerminalState,
)


def build_resolution_graph(
    subjects: Iterable[LocalSubjectRecord],
    pair_states: Iterable[tuple[str, str, PairTerminalState, float]],
    constraints: Iterable[HardConstraint] = (),
) -> nx.MultiGraph:
    graph = nx.MultiGraph()
    for subject in subjects:
        graph.add_node(
            subject.subject_id,
            surface=subject.surface,
            domain=subject.domain,
            episode=subject.episode,
            scene_id=subject.scene_id,
        )

    for left_id, right_id, state, score in pair_states:
        if state in {
            PairTerminalState.HARD_SAME,
            PairTerminalState.AUTO_SAME,
            PairTerminalState.AMBIGUOUS,
            PairTerminalState.RELATED_ONLY,
        }:
            graph.add_edge(
                left_id,
                right_id,
                key=f"score:{state}:{left_id}:{right_id}",
                kind=state,
                score=score,
            )

    for index, constraint in enumerate(constraints):
        graph.add_edge(
            constraint.left_id,
            constraint.right_id,
            key=f"constraint:{index}",
            kind=constraint.kind,
            reason=constraint.reason,
            evidence_block_ids=constraint.evidence_block_ids,
        )
    return graph


def ambiguous_components(graph: nx.MultiGraph) -> list[set[str]]:
    uncertain = nx.Graph()
    uncertain.add_nodes_from(graph.nodes)
    for left_id, right_id, edge in graph.edges(data=True):
        if edge.get("kind") in {
            PairTerminalState.HARD_SAME,
            PairTerminalState.AUTO_SAME,
            PairTerminalState.AMBIGUOUS,
            ConstraintKind.MUST_LINK,
        }:
            uncertain.add_edge(left_id, right_id)
    return [
        component
        for component in nx.connected_components(uncertain)
        if len(component) > 1
    ]


def shortest_evidence_path(
    graph: nx.MultiGraph,
    source: str,
    target: str,
) -> list[str]:
    return nx.shortest_path(graph, source=source, target=target)
