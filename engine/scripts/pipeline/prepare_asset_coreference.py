"""Barrier action: validate every candidate file and construct immutable case packages."""

from __future__ import annotations

import json
import sys
from pathlib import Path

LIB_DIR = Path(__file__).resolve().parents[1] / "lib"
if str(LIB_DIR) not in sys.path:
    sys.path.insert(0, str(LIB_DIR))

from asset_coreference import (  # noqa: E402
    AssetCoreferenceError,
    load_coreference_rules,
    prepare_coreference_artifacts,
    validate_case_decision,
    validate_candidate_checkpoint,
    validate_episode_snapshot,
)
from asset_coreference_storage import (  # noqa: E402
    CoreferenceStorageError, ensure_coreference_cache_layout,
)
from pipeline_protocol import ProtocolError, atomic_write_json, read_json  # noqa: E402
from project_storage_layout import screenplay_storage_paths  # noqa: E402
from screenplay_storage_layout import ScreenplayStorageLayoutError, resolve_screenplay_cache_root  # noqa: E402
from screenplay_sources import canonical_json_sha256  # noqa: E402
from semantic_bridge_checkpoint import load_semantic_bridge_decisions  # noqa: E402


class UserError(Exception):
    pass


def fail(message: str) -> None:
    raise UserError(message)


def main() -> None:
    if len(sys.argv) != 2:
        fail("用法：prepare_asset_coreference.py <project-root>")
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
    exact_artifacts = prepare_coreference_artifacts(analyses, raw_by_episode, rules)
    bridge_decisions = load_semantic_bridge_decisions(
        cache, exact_artifacts.candidates, exact_artifacts.retrieval_edges, rules,
        analyses, raw_by_episode,
    )
    artifacts = exact_artifacts if bridge_decisions is None else prepare_coreference_artifacts(
        analyses, raw_by_episode, rules, bridge_decisions,
    )
    case_dir = coreference_paths.resolver_inputs
    decision_dir = coreference_paths.resolver_receipts
    case_dir.mkdir(parents=True, exist_ok=True)
    decision_dir.mkdir(parents=True, exist_ok=True)
    expected = set()
    manifest = []
    completed_case_ids = []
    for case in artifacts.cases:
        filename = f"{case['caseId']}.json"
        expected.add(filename)
        atomic_write_json(case_dir / filename, case)
        case_sha256 = canonical_json_sha256(case)
        manifest.append({
            "caseId": case["caseId"], "filename": filename,
            "candidateCount": len(case["candidates"]), "category": case["category"],
            "caseSha256": case_sha256,
        })
        receipt_path = decision_dir / filename
        if receipt_path.is_file():
            try:
                receipt = read_json(receipt_path)
                if not isinstance(receipt, dict) or receipt.get("caseSha256") != case_sha256:
                    raise AssetCoreferenceError("stale receipt")
                validate_case_decision(
                    {key: value for key, value in receipt.items() if key != "caseSha256"}, case,
                )
                completed_case_ids.append(case["caseId"])
            except (AssetCoreferenceError, ProtocolError, OSError, KeyError):
                # An invalid checkpoint is never reused. The resolver will
                # atomically replace it with a newly validated receipt.
                pass
    for stale in case_dir.glob("CASE-*.json"):
        if stale.name not in expected:
            stale.unlink()
    for stale in decision_dir.glob("CASE-*.json"):
        if stale.name not in expected:
            stale.unlink()
    atomic_write_json(coreference_paths.resolver_manifest, {
        "schemaVersion": 1, "candidateCount": len(artifacts.candidates),
        "edgeCount": len(artifacts.retrieval_edges), "cases": manifest,
    })
    print(json.dumps({
        "ok": True, "candidateCount": len(artifacts.candidates),
        "edgeCount": len(artifacts.retrieval_edges), "cases": manifest,
        "completedCaseIds": completed_case_ids,
    }, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (UserError, AssetCoreferenceError, ProtocolError, OSError, KeyError) as exc:
        print(f"错误：{exc}", file=sys.stderr)
        raise SystemExit(1) from None
