"""Validate reusable episode candidate checkpoints before scheduling Agent turns."""

from __future__ import annotations

import json
import sys
from pathlib import Path

LIB_DIR = Path(__file__).resolve().parents[1] / "lib"
if str(LIB_DIR) not in sys.path:
    sys.path.insert(0, str(LIB_DIR))

from asset_coreference import (  # noqa: E402
    AssetCoreferenceError, load_coreference_rules, validate_candidate_checkpoint,
    validate_episode_snapshot,
)
from asset_coreference_storage import (  # noqa: E402
    CoreferenceStorageError, ensure_coreference_cache_layout,
)
from pipeline_protocol import ProtocolError, read_json  # noqa: E402
from project_storage_layout import screenplay_storage_paths  # noqa: E402
from screenplay_storage_layout import ScreenplayStorageLayoutError, resolve_screenplay_cache_root  # noqa: E402


class UserError(Exception):
    pass


def main() -> None:
    if len(sys.argv) != 2:
        raise UserError("用法：inspect_episode_candidates.py <project-root>")
    root = Path(sys.argv[1]).resolve(strict=True)
    try:
        cache = resolve_screenplay_cache_root(root)
        storage = screenplay_storage_paths(cache)
        coreference_paths = ensure_coreference_cache_layout(cache)
    except (CoreferenceStorageError, ScreenplayStorageLayoutError) as exc:
        raise UserError(str(exc)) from exc
    progress = read_json(storage.reading_progress)
    discovered = progress.get("discoveredEpisodes") if isinstance(progress, dict) else None
    if progress.get("analysisProtocolVersion") != 2 or not isinstance(discovered, list):
        raise UserError("阅读进度尚未初始化并发候选协议")
    rules = load_coreference_rules(root / "assets" / "剧本分析" / "候选召回规则.json")
    completed = []
    for episode in discovered:
        path = coreference_paths.candidates / f"第{episode:03d}集.json"
        if not path.is_file():
            continue
        raw = read_json(storage.episode_originals / f"第{episode:03d}集.json")
        validate_episode_snapshot(progress, raw, episode)
        try:
            supplied = read_json(path)
            validate_candidate_checkpoint(supplied, raw, episode, rules)
            completed.append(episode)
        except (AssetCoreferenceError, ProtocolError, OSError, KeyError):
            # Invalid or stale files are not checkpoints. They remain available
            # for diagnosis until the fixed writer atomically replaces them.
            continue
    print(json.dumps({"ok": True, "completedEpisodes": completed}, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (UserError, AssetCoreferenceError, ProtocolError, OSError, KeyError) as exc:
        print(f"错误：{exc}", file=sys.stderr)
        raise SystemExit(1) from None
