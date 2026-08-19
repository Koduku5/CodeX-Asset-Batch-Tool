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
    formal_episode_results: Path
    cumulative_records: Path
    asset_id_history: Path
    aliases: Path
    pending_records: Path
    world_overview: Path
    world_pagination_progress: Path
    appearance_statistics: Path
    visual_spec_progress: Path
    image_queue: Path
    image_progress: Path
    directory_redraw: Path
    builtin_generation: Path
    builtin_prompt_preset: Path
    prompt_branch_matches: Path
    validation_receipt: Path
    workbook_scope: Path
    pipeline_lock: Path
    operation_lock: Path
    execution_lock: Path
    api_guard: Path
    mutation_lock: Path
    transaction_guard: Path
    transaction_journal: Path
    transaction_stages: Path
    workbook_delivery_transaction: Path
    prompt_branch_lock: Path
    prompt_branch_staging: Path
    visual_spec_staging: Path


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
        formal_episode_results=_path(root, "published", "formalEpisodeResults"),
        cumulative_records=_path(root, "published", "cumulative"),
        asset_id_history=_path(root, "published", "assetIdHistory"),
        aliases=_path(root, "published", "aliases"),
        pending_records=_path(root, "published", "pendingRecords"),
        world_overview=_path(root, "published", "worldOverview"),
        world_pagination_progress=_path(root, "published", "worldPaginationProgress"),
        appearance_statistics=_path(root, "published", "appearanceStatistics"),
        visual_spec_progress=_path(root, "downstream", "visualSpecProgress"),
        image_queue=_path(root, "downstream", "imageQueue"),
        image_progress=_path(root, "downstream", "imageProgress"),
        directory_redraw=_path(root, "downstream", "directoryRedraw"),
        builtin_generation=_path(root, "downstream", "builtinGeneration"),
        builtin_prompt_preset=_path(root, "downstream", "builtinPromptPreset"),
        prompt_branch_matches=_path(root, "downstream", "promptBranchMatches"),
        validation_receipt=_path(root, "downstream", "validationReceipt"),
        workbook_scope=_path(root, "downstream", "workbookScope"),
        pipeline_lock=_path(root, "runtime", "pipelineLock"),
        operation_lock=_path(root, "runtime", "operationLock"),
        execution_lock=_path(root, "runtime", "executionLock"),
        api_guard=_path(root, "runtime", "apiGuard"),
        mutation_lock=_path(root, "runtime", "mutationLock"),
        transaction_guard=_path(root, "runtime", "transactionGuard"),
        transaction_journal=_path(root, "runtime", "transactionJournal"),
        transaction_stages=_path(root, "runtime", "transactionStages"),
        workbook_delivery_transaction=_path(root, "runtime", "workbookDeliveryTransaction"),
        prompt_branch_lock=_path(root, "runtime", "promptBranchLock"),
        prompt_branch_staging=_path(root, "runtime", "promptBranchStaging"),
        visual_spec_staging=_path(root, "runtime", "visualSpecStaging"),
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
