"""After the episode barrier, build compact recall-and-alias Scout packages."""

from __future__ import annotations

import json
import sys
from pathlib import Path

LIB_DIR = Path(__file__).resolve().parents[1] / "lib"
if str(LIB_DIR) not in sys.path:
    sys.path.insert(0, str(LIB_DIR))

from asset_coreference import (  # noqa: E402
    AssetCoreferenceError,
    build_semantic_bridge_packages,
    load_coreference_rules,
    prepare_coreference_artifacts,
    semantic_bridge_manifest,
    validate_candidate_checkpoint,
    validate_episode_snapshot,
    validate_semantic_bridge_decision,
)
from asset_coreference_storage import (  # noqa: E402
    CoreferenceStorageError, ensure_coreference_cache_layout,
)
from pipeline_protocol import ProtocolError, atomic_write_json, read_json  # noqa: E402
from project_storage_layout import screenplay_storage_paths  # noqa: E402
from screenplay_storage_layout import ScreenplayStorageLayoutError, resolve_screenplay_cache_root  # noqa: E402


class UserError(Exception):
    pass


def fail(message: str) -> None:
    raise UserError(message)


def main() -> None:
    if len(sys.argv) != 2:
        fail("用法：prepare_semantic_bridge.py <project-root>")
    root = Path(sys.argv[1]).resolve(strict=True)
    try:
        cache = resolve_screenplay_cache_root(root)
        storage = screenplay_storage_paths(cache)
        coreference_paths = ensure_coreference_cache_layout(cache)
    except (CoreferenceStorageError, ScreenplayStorageLayoutError) as exc:
        fail(str(exc))
    progress = read_json(storage.reading_progress)
    discovered = progress.get("discoveredEpisodes") if isinstance(progress, dict) else None
    if progress.get("analysisProtocolVersion") != 2 or not isinstance(discovered, list) or not discovered:
        fail("阅读进度尚未初始化并发候选协议")
    rules = load_coreference_rules(root / "assets" / "剧本分析" / "候选召回规则.json")
    analyses, raw_by_episode = [], {}
    for episode in discovered:
        raw = read_json(storage.episode_originals / f"第{episode:03d}集.json")
        validate_episode_snapshot(progress, raw, episode)
        supplied = read_json(coreference_paths.candidates / f"第{episode:03d}集.json")
        analyses.append(validate_candidate_checkpoint(supplied, raw, episode, rules))
        raw_by_episode[episode] = raw
    exact = prepare_coreference_artifacts(analyses, raw_by_episode, rules)
    packages = build_semantic_bridge_packages(
        exact.candidates, exact.retrieval_edges, rules, analyses, raw_by_episode,
    )
    manifest = semantic_bridge_manifest(
        packages, len(exact.candidates), len(exact.retrieval_edges),
    )
    package_dir = coreference_paths.scout_inputs
    receipt_dir = coreference_paths.scout_receipts
    package_dir.mkdir(parents=True, exist_ok=True)
    receipt_dir.mkdir(parents=True, exist_ok=True)
    expected = set()
    completed_bridge_ids = []
    for package, descriptor in zip(packages, manifest["packages"]):
        filename = descriptor["filename"]
        expected.add(filename)
        atomic_write_json(package_dir / filename, package)
        receipt_path = receipt_dir / filename
        if receipt_path.is_file():
            try:
                receipt = read_json(receipt_path)
                if not isinstance(receipt, dict) \
                        or receipt.get("bridgeSha256") != descriptor["bridgeSha256"]:
                    raise AssetCoreferenceError("stale receipt")
                validate_semantic_bridge_decision(
                    {key: value for key, value in receipt.items() if key != "bridgeSha256"},
                    package,
                )
                completed_bridge_ids.append(package["bridgeId"])
            except (AssetCoreferenceError, ProtocolError, OSError, KeyError):
                pass
    for stale in package_dir.glob("BRIDGE-*.json"):
        if stale.name not in expected:
            stale.unlink()
    for stale in receipt_dir.glob("BRIDGE-*.json"):
        if stale.name not in expected:
            stale.unlink()
    atomic_write_json(coreference_paths.scout_manifest, manifest)
    print(json.dumps({
        "ok": True,
        "candidateCount": len(exact.candidates),
        "exactEdgeCount": len(exact.retrieval_edges),
        "packages": manifest["packages"],
        "completedBridgeIds": completed_bridge_ids,
    }, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (UserError, AssetCoreferenceError, ProtocolError, OSError, KeyError) as exc:
        print(f"错误：{exc}", file=sys.stderr)
        raise SystemExit(1) from None
