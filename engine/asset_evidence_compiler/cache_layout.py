from __future__ import annotations

import json
from dataclasses import dataclass, fields
from pathlib import Path


_SPEC = json.loads(Path(__file__).with_name("cache_layout.json").read_text(encoding="utf-8"))
ASSET_ENGINE_CACHE_SCHEMA_VERSION = int(_SPEC["schemaVersion"])


def _segments(value: object, label: str) -> tuple[str, ...]:
    if not isinstance(value, list) or not value:
        raise ValueError(f"{label} must be a non-empty path segment array")
    result: list[str] = []
    for segment in value:
        if (
            not isinstance(segment, str)
            or not segment
            or segment in {".", ".."}
            or "/" in segment
            or "\\" in segment
        ):
            raise ValueError(f"{label} contains an unsafe path segment")
        result.append(segment)
    return tuple(result)


_ROOT_SEGMENTS = _segments(_SPEC["root"], "root")
_GROUPS = {
    group: {
        key: _segments(value, f"{group}.{key}")
        for key, value in entries.items()
    }
    for group, entries in _SPEC.items()
    if group not in {"schemaVersion", "root"}
}


@dataclass(frozen=True, slots=True)
class AssetEnginePaths:
    root: Path
    run: Path
    database: Path
    fts: Path
    review_cases: Path
    review_decisions: Path
    lock: Path
    timings: Path
    pause: Path
    receipts: Path


def asset_engine_root(project_root: str | Path) -> Path:
    root = Path(project_root).expanduser().resolve()
    if not root.is_dir() or root.is_symlink():
        raise ValueError("Project root must be an ordinary directory")
    return root.joinpath(*_ROOT_SEGMENTS)


def _path(root: Path, group: str, key: str) -> Path:
    return root.joinpath(*_GROUPS[group][key])


def asset_engine_paths(project_root: str | Path) -> AssetEnginePaths:
    root = asset_engine_root(project_root)
    return AssetEnginePaths(
        root=root,
        run=_path(root, "state", "run"),
        database=_path(root, "state", "database"),
        fts=_path(root, "state", "fts"),
        review_cases=_path(root, "review", "cases"),
        review_decisions=_path(root, "review", "decisions"),
        lock=_path(root, "runtime", "lock"),
        timings=_path(root, "runtime", "timings"),
        pause=_path(root, "runtime", "pause"),
        receipts=_path(root, "runtime", "receipts"),
    )


def initialize_asset_engine_layout(project_root: str | Path) -> AssetEnginePaths:
    paths = asset_engine_paths(project_root)
    directories = {
        path if path.suffix == "" else path.parent
        for field in fields(paths)
        if (path := getattr(paths, field.name))
        if path != paths.root
    }
    paths.root.mkdir(parents=True, exist_ok=True)
    for directory in sorted(directories):
        directory.mkdir(parents=True, exist_ok=True)
    return paths


__all__ = [
    "ASSET_ENGINE_CACHE_SCHEMA_VERSION",
    "AssetEnginePaths",
    "asset_engine_paths",
    "asset_engine_root",
    "initialize_asset_engine_layout",
]
