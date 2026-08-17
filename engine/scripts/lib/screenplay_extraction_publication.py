"""Publication targets for immutable raw episode snapshots."""

from pathlib import Path

from screenplay_sources import canonical_json_sha256


def prepare_episode_snapshot_publication(
    discovered: dict[int, dict[str, object]],
    raw_dir: Path,
) -> tuple[dict[Path, object], list[dict[str, object]], tuple[Path, ...]]:
    """Return transaction targets, source fingerprints, and stale snapshots."""
    targets: dict[Path, object] = {}
    episode_manifest = []
    for episode, record in sorted(discovered.items()):
        filename = f"第{episode:03d}集.json"
        targets[raw_dir / filename] = record
        episode_manifest.append({
            "episode": episode,
            "sha256": canonical_json_sha256(record),
        })
    expected_files = {f"第{episode:03d}集.json" for episode in discovered}
    stale_paths = tuple(
        path
        for path in raw_dir.glob("第*集.json")
        if path.name not in expected_files
    )
    return targets, episode_manifest, stale_paths


__all__ = ["prepare_episode_snapshot_publication"]
