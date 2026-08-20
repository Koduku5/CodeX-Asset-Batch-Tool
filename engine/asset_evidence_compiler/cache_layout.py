from __future__ import annotations

import json
import os
import re
import tempfile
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
    run_root: Path
    run: Path
    database: Path
    fts: Path
    review_cases: Path
    review_decisions: Path
    lock: Path
    timings: Path
    pause: Path
    receipts: Path
    publication: Path
    benchmark: Path
    current_run: Path
    active_run: Path


def asset_engine_root(project_root: str | Path) -> Path:
    root = Path(project_root).expanduser().resolve()
    if not root.is_dir() or root.is_symlink():
        raise ValueError("Project root must be an ordinary directory")
    current = root
    for segment in _ROOT_SEGMENTS:
        current = current / segment
        if current.is_symlink():
            raise ValueError("Asset engine cache path cannot contain a symlink")
        if current.exists() and not current.is_dir():
            raise ValueError("Asset engine cache path must contain only directories")
    return current


def _path(root: Path, group: str, key: str) -> Path:
    return root.joinpath(*_GROUPS[group][key])


_SAFE_RUN_ID = re.compile(r"^[A-Za-z0-9._-]{1,160}$")


def _validated_run_id(value: object) -> str:
    if (
        not isinstance(value, str)
        or value in {".", ".."}
        or not _SAFE_RUN_ID.fullmatch(value)
    ):
        raise ValueError("Asset engine run pointer contains an unsafe runId")
    return value


def _pointer_value(path: Path) -> str | None:
    # Check a dangling symlink before ``exists``; otherwise it would be treated
    # as a missing pointer and could redirect a later write outside the cache.
    if path.is_symlink():
        raise ValueError(f"Unsafe asset engine run pointer: {path}")
    if not path.exists():
        return None
    if not path.is_file() or path.stat().st_size > 64 * 1024:
        raise ValueError(f"Unsafe asset engine run pointer: {path}")
    value = json.loads(path.read_text(encoding="utf-8-sig"))
    if not isinstance(value, dict):
        raise ValueError(f"Malformed asset engine run pointer: {path}")
    return _validated_run_id(value.get("runId"))


def _atomic_pointer(path: Path, run_id: str) -> None:
    value = {"schemaVersion": 1, "runId": _validated_run_id(run_id)}
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary_name = tempfile.mkstemp(
        prefix=f".{path.name}.", suffix=".tmp", dir=path.parent,
    )
    temporary = Path(temporary_name)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as stream:
            json.dump(value, stream, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if temporary.exists():
            temporary.unlink()


def asset_engine_paths(
    project_root: str | Path,
    *,
    run_id: str | None = None,
    published: bool = False,
) -> AssetEnginePaths:
    root = asset_engine_root(project_root)
    current_run = _path(root, "state", "currentRun")
    active_run = _path(root, "state", "activeRun")
    selected_run_id = _validated_run_id(run_id) if run_id is not None else None
    if selected_run_id is None:
        pointer_order = (active_run,) if published else (current_run, active_run)
        for pointer in pointer_order:
            selected_run_id = _pointer_value(pointer)
            if selected_run_id is not None:
                break

    if selected_run_id is None:
        # Read-only compatibility with cache schema v2.  A new prepare always
        # passes an explicit run_id and therefore never overwrites this state.
        run = _path(root, "state", "run")
        run_root = run.parent
        database = _path(root, "state", "database")
        fts = _path(root, "state", "fts")
        review_cases = _path(root, "review", "cases")
        review_decisions = _path(root, "review", "decisions")
        lock = _path(root, "runtime", "lock")
        timings = _path(root, "runtime", "timings")
        pause = _path(root, "runtime", "pause")
        receipts = _path(root, "runtime", "receipts")
        publication = root / "publication"
        benchmark = root / "runtime" / "benchmark-report.json"
    else:
        run_root = _path(root, "state", "runs") / selected_run_id
        run = run_root / "run.json"
        database = run_root / "evidence.duckdb"
        fts = run_root / "evidence-fts.sqlite3"
        review_cases = run_root / "review" / "cases.json"
        review_decisions = run_root / "review" / "decisions.json"
        lock = run_root / "runtime" / "engine.lock"
        timings = run_root / "runtime" / "timings.json"
        pause = run_root / "runtime" / "pause.json"
        receipts = run_root / "receipts"
        publication = run_root / "publication"
        benchmark = run_root / "benchmark-report.json"
    return AssetEnginePaths(
        root=root,
        run_root=run_root,
        run=run,
        database=database,
        fts=fts,
        review_cases=review_cases,
        review_decisions=review_decisions,
        lock=lock,
        timings=timings,
        pause=pause,
        receipts=receipts,
        publication=publication,
        benchmark=benchmark,
        current_run=current_run,
        active_run=active_run,
    )


def initialize_asset_engine_layout(
    project_root: str | Path,
    *,
    run_id: str | None = None,
    published: bool = False,
) -> AssetEnginePaths:
    paths = asset_engine_paths(project_root, run_id=run_id, published=published)
    directories = {
        path if path.suffix == "" else path.parent
        for field in fields(paths)
        if (path := getattr(paths, field.name))
        if path != paths.root
    }
    project = Path(project_root).expanduser().resolve()

    def ensure_ordinary_directory(directory: Path) -> None:
        try:
            relative = directory.relative_to(project)
        except ValueError as error:
            raise ValueError("Asset engine directory escaped the project root") from error
        current = project
        for segment in relative.parts:
            current = current / segment
            if current.is_symlink():
                raise ValueError(f"Asset engine directory cannot be a symlink: {current}")
            if current.exists():
                if not current.is_dir():
                    raise ValueError(f"Asset engine directory path is not a directory: {current}")
                continue
            current.mkdir()

    ensure_ordinary_directory(paths.root)
    for directory in sorted(directories):
        ensure_ordinary_directory(directory)
    return paths


def set_current_run(project_root: str | Path, run_id: str) -> AssetEnginePaths:
    paths = initialize_asset_engine_layout(project_root, run_id=run_id)
    _atomic_pointer(paths.current_run, run_id)
    return paths


def set_active_run(project_root: str | Path, run_id: str) -> AssetEnginePaths:
    paths = initialize_asset_engine_layout(project_root, run_id=run_id)
    # The active pointer is the publication commit marker, so move the
    # operational pointer first and active-run.json last.  A crash between the
    # two writes can expose an already validated run to internal commands, but
    # it cannot advertise a publication whose pointer transition is incomplete.
    _atomic_pointer(paths.current_run, run_id)
    _atomic_pointer(paths.active_run, run_id)
    return paths


__all__ = [
    "ASSET_ENGINE_CACHE_SCHEMA_VERSION",
    "AssetEnginePaths",
    "asset_engine_paths",
    "asset_engine_root",
    "initialize_asset_engine_layout",
    "set_active_run",
    "set_current_run",
]
