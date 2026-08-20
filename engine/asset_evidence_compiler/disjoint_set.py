"""Small deterministic disjoint-set primitives for hot-path graph grouping."""

from __future__ import annotations

from collections.abc import Iterable
from typing import Generic, TypeVar


T = TypeVar("T")


class DisjointSet(Generic[T]):
    """Union-find with stable roots and path compression.

    Values must be mutually orderable. Choosing the smallest value as the root
    makes component IDs and downstream ordering independent of edge arrival.
    """

    def __init__(self, values: Iterable[T] = ()) -> None:
        self._parent: dict[T, T] = {}
        for value in values:
            self.add(value)

    def add(self, value: T) -> None:
        self._parent.setdefault(value, value)

    def find(self, value: T) -> T:
        self.add(value)
        parent = self._parent[value]
        if parent != value:
            self._parent[value] = self.find(parent)
        return self._parent[value]

    def union(self, left: T, right: T) -> None:
        left_root = self.find(left)
        right_root = self.find(right)
        if left_root == right_root:
            return
        if right_root < left_root:
            left_root, right_root = right_root, left_root
        self._parent[right_root] = left_root

    def components(self) -> list[set[T]]:
        grouped: dict[T, set[T]] = {}
        for value in sorted(self._parent):
            grouped.setdefault(self.find(value), set()).add(value)
        return [grouped[root] for root in sorted(grouped)]


def connected_components(
    nodes: Iterable[T],
    edges: Iterable[tuple[T, T]],
) -> list[set[T]]:
    forest = DisjointSet(nodes)
    for left, right in edges:
        forest.union(left, right)
    return forest.components()


__all__ = ["DisjointSet", "connected_components"]
