"""Load a complete, fingerprint-bound semantic-bridge checkpoint."""

from __future__ import annotations

from pathlib import Path

from asset_coreference_contracts import fail, raw_snapshot_sha256
from asset_coreference_semantic_bridge import (
    build_semantic_bridge_packages,
    semantic_bridge_manifest,
    validate_semantic_bridge_decision,
)
from asset_coreference_storage import coreference_cache_paths
from pipeline_protocol import read_json


def load_semantic_bridge_decisions(
    cache: Path,
    candidates: tuple[dict[str, object], ...],
    exact_edges: tuple[dict[str, object], ...],
    rules: dict[str, object],
    analyses: list[dict[str, object]],
    raw_by_episode: dict[int, dict[str, object]],
) -> list[dict[str, object]] | None:
    """Return None when Scout was never requested, otherwise require completeness."""
    paths = coreference_cache_paths(cache)
    manifest_path = paths.scout_manifest
    if not manifest_path.is_file():
        return None
    packages = build_semantic_bridge_packages(
        candidates, exact_edges, rules, analyses, raw_by_episode,
    )
    expected_manifest = semantic_bridge_manifest(
        packages, len(candidates), len(exact_edges),
    )
    if read_json(manifest_path) != expected_manifest:
        fail("语义补漏清单与当前候选快照不一致，请重新准备补漏案件")

    decisions = []
    for package in packages:
        bridge_id = package["bridgeId"]
        stored_package = read_json(paths.scout_inputs / f"{bridge_id}.json")
        if stored_package != package:
            fail(f"语义补漏案件 {bridge_id} 与当前候选快照不一致")
        receipt = read_json(paths.scout_receipts / f"{bridge_id}.json")
        if not isinstance(receipt, dict) \
                or receipt.get("bridgeSha256") != raw_snapshot_sha256(package):
            fail(f"语义补漏案件 {bridge_id} 的回执不属于当前案件快照")
        decisions.append(validate_semantic_bridge_decision(
            {key: value for key, value in receipt.items() if key != "bridgeSha256"},
            package,
        ))
    return decisions
