"""Validate and atomically persist one Agent-produced episode candidate envelope."""

from __future__ import annotations

import json
import sys
from pathlib import Path

LIB_DIR = Path(__file__).resolve().parents[1] / "lib"
if str(LIB_DIR) not in sys.path:
    sys.path.insert(0, str(LIB_DIR))

from asset_coreference import (  # noqa: E402
    AssetCoreferenceError, load_coreference_rules, validate_candidate_analysis,
    validate_episode_snapshot,
)
from asset_coreference_storage import (  # noqa: E402
    CoreferenceStorageError, ensure_coreference_cache_layout,
)
from pipeline_protocol import ProtocolError, atomic_write_json, read_json  # noqa: E402
from project_storage_layout import screenplay_storage_paths  # noqa: E402
from screenplay_storage_layout import ScreenplayStorageLayoutError, resolve_screenplay_cache_root  # noqa: E402


MAX_CANDIDATE_BYTES = 4 * 1024 * 1024


class UserError(Exception):
    pass


class CandidateQualityError(Exception):
    pass


def fail(message: str) -> None:
    raise UserError(message)


def main() -> None:
    if len(sys.argv) != 3:
        fail("用法：write_episode_candidates.py <project-root> <episode>")
    root = Path(sys.argv[1]).resolve(strict=True)
    if not root.is_dir():
        fail("项目根不是普通目录")
    try:
        episode = int(sys.argv[2])
    except ValueError:
        fail("episode 必须是正整数")
    if episode < 1:
        fail("episode 必须是正整数")
    try:
        cache = resolve_screenplay_cache_root(root)
        storage = screenplay_storage_paths(cache)
        coreference_paths = ensure_coreference_cache_layout(cache)
    except (CoreferenceStorageError, ScreenplayStorageLayoutError) as exc:
        fail(str(exc))
    progress = read_json(storage.reading_progress)
    discovered = progress.get("discoveredEpisodes") if isinstance(progress, dict) else None
    if progress.get("analysisProtocolVersion") != 2 or not isinstance(discovered, list) or episode not in discovered:
        fail("阅读进度尚未初始化并发候选协议")
    raw = read_json(storage.episode_originals / f"第{episode:03d}集.json")
    validate_episode_snapshot(progress, raw, episode)
    payload = sys.stdin.buffer.read(MAX_CANDIDATE_BYTES + 1)
    if not payload or len(payload) > MAX_CANDIDATE_BYTES:
        fail(f"候选分析必须为 1 到 {MAX_CANDIDATE_BYTES} 字节")
    try:
        supplied = json.loads(payload.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        fail("候选分析不是有效 UTF-8 JSON")
    # source is provenance owned by the splitter, never trusted from the model.
    if isinstance(supplied, dict):
        supplied["source"] = raw.get("source")
    rules = load_coreference_rules(root / "assets" / "剧本分析" / "候选召回规则.json")
    try:
        normalized = validate_candidate_analysis(supplied, raw, episode, rules)
    except AssetCoreferenceError as exc:
        raise CandidateQualityError(str(exc)) from None
    atomic_write_json(coreference_paths.candidates / f"第{episode:03d}集.json", normalized)
    print(json.dumps({
        "ok": True, "episode": episode,
        "candidateCount": sum(len(items) for items in normalized["candidates"].values()),
    }, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except CandidateQualityError as exc:
        print(f"错误：候选回执质量不合格：{exc}", file=sys.stderr)
        raise SystemExit(1) from None
    except (UserError, AssetCoreferenceError, ProtocolError, OSError) as exc:
        print(f"错误：{exc}", file=sys.stderr)
        raise SystemExit(1) from None
