"""Read-only discovery of reusable parallel candidate checkpoints."""

from __future__ import annotations

from pathlib import Path

from asset_coreference_contracts import (
    AssetCoreferenceError,
    load_coreference_rules,
    validate_candidate_checkpoint,
)
from screenplay_cache import read_json
from source_manifest_protocol import UserError


def reusable_candidate_episodes(
    project_root: Path,
    candidate_dir: Path,
    raw_by_episode: dict[int, dict[str, object]],
) -> list[int]:
    """Return only checkpoints bound to the current raw snapshots and rules."""
    candidate_paths = {
        episode: candidate_dir / f"第{episode:03d}集.json"
        for episode in raw_by_episode
        if (candidate_dir / f"第{episode:03d}集.json").is_file()
    }
    if not candidate_paths:
        return []
    try:
        rules = load_coreference_rules(
            project_root / "assets" / "剧本分析" / "候选召回规则.json"
        )
    except AssetCoreferenceError as exc:
        raise UserError(str(exc)) from None
    completed = []
    for episode, candidate_path in sorted(candidate_paths.items()):
        try:
            validate_candidate_checkpoint(
                read_json(candidate_path), raw_by_episode[episode], episode, rules,
            )
            completed.append(episode)
        except (AssetCoreferenceError, UserError, OSError, KeyError):
            # Keep the invalid file for diagnosis. The fixed writer atomically
            # replaces it when that episode is scheduled again.
            continue
    return completed
