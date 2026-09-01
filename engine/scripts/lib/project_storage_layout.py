"""Centralized project layout v4 paths shared by fixed pipeline scripts."""

from __future__ import annotations

import json
import os
import uuid
from dataclasses import dataclass
from pathlib import Path

from atomic_file_protocol import replace_with_retry

_SPEC_PATH = Path(__file__).with_name("project_storage_layout.json")
_SPEC = json.loads(_SPEC_PATH.read_text(encoding="utf-8"))
PROJECT_STORAGE_LAYOUT_VERSION = int(_SPEC["version"])
PROJECT_STORAGE_LAYOUT_MARKER_OWNER = str(_SPEC["markerOwner"])
PROJECT_STORAGE_LAYOUT_MARKER_SEGMENTS = tuple(_SPEC["marker"])


def _segments(value: object, label: str) -> tuple[str, ...]:
    if not isinstance(value, list) or not value:
        raise ValueError(f"{label} 必须是非空路径数组")
    result = []
    for segment in value:
        if not isinstance(segment, str) or not segment or segment in {".", ".."} \
                or "/" in segment or "\\" in segment:
            raise ValueError(f"{label} 包含不安全路径段")
        result.append(segment)
    return tuple(result)


_OWNER_SEGMENTS = {
    key: _segments(value, f"owners.{key}")
    for key, value in _SPEC["owners"].items()
}
_LEGACY_OWNER_SEGMENTS = {
    key: _segments(value, f"legacyOwners.{key}")
    for key, value in _SPEC["legacyOwners"].items()
}
_PROJECT_PATH_SEGMENTS = {
    key: _segments(value, f"projectPaths.{key}")
    for key, value in _SPEC["projectPaths"].items()
}
_LEGACY_PROJECT_PATH_SEGMENTS = {
    key: _segments(value, f"legacyProjectPaths.{key}")
    for key, value in _SPEC["legacyProjectPaths"].items()
}
REQUIRED_SCREENPLAY_DIRECTORIES = tuple(
    _segments(value, f"requiredScreenplayDirectories[{index}]")
    for index, value in enumerate(_SPEC["requiredScreenplayDirectories"])
)
_SCREENPLAY_SEGMENTS = {
    key: _segments(value, f"screenplayPaths.{key}")
    for key, value in _SPEC["screenplayPaths"].items()
}
_LEGACY_SCREENPLAY_SEGMENTS = {
    key: _segments(value, f"legacyScreenplayPaths.{key}")
    for key, value in _SPEC["legacyScreenplayPaths"].items()
}


@dataclass(frozen=True)
class ScreenplayStoragePaths:
    manifest: Path
    reading_progress: Path
    episode_originals: Path
    episode_results: Path
    coreference: Path
    coreference_alias_ledger: Path
    cumulative_records: Path
    asset_id_history: Path
    pending_records: Path
    appearance_statistics: Path
    world_overview: Path
    world_pagination_progress: Path
    visual_spec_progress: Path
    formal_assets: Path
    image_queue: Path
    image_progress: Path
    image_generation_started: Path
    external_asset_registration: Path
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
    parallel_analysis_progress_lock: Path
    prompt_branch_staging: Path
    visual_spec_staging: Path


def project_owner_path(project_root: Path, owner: str) -> Path:
    try:
        configured = _OWNER_SEGMENTS[owner]
    except KeyError as exc:
        raise ValueError(f"未知项目存储所有者：{owner}") from exc
    return project_root.expanduser().absolute().joinpath(*configured)


def legacy_project_owner_path(project_root: Path, owner: str) -> Path:
    try:
        configured = _LEGACY_OWNER_SEGMENTS[owner]
    except KeyError as exc:
        raise ValueError(f"未知旧版项目存储所有者：{owner}") from exc
    return project_root.expanduser().absolute().joinpath(*configured)


def project_storage_paths(project_root: Path) -> dict[str, Path]:
    root = project_root.expanduser().absolute()
    return {
        key: root.joinpath(*segments)
        for key, segments in _PROJECT_PATH_SEGMENTS.items()
    }


def legacy_project_storage_paths(project_root: Path) -> dict[str, Path]:
    root = project_root.expanduser().absolute()
    return {
        key: root.joinpath(*segments)
        for key, segments in _LEGACY_PROJECT_PATH_SEGMENTS.items()
    }


def project_storage_layout_version_for_screenplay_root(screenplay_root: Path) -> int | None:
    root = screenplay_root.expanduser().absolute()
    cache_root = root.parent if root.name == "screenplay" else root
    marker = cache_root / ".layout.json"
    if marker.is_symlink():
        raise ValueError("项目存储布局标记不能是链接")
    if not marker.exists():
        return None
    if not marker.is_file() or marker.stat().st_size < 1 or marker.stat().st_size > 64 * 1024:
        raise ValueError("项目存储布局标记不是安全普通文件")
    try:
        value = json.loads(marker.read_text(encoding="utf-8-sig"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError("项目存储布局标记无效") from exc
    if value != {
        "version": PROJECT_STORAGE_LAYOUT_VERSION,
        "owner": PROJECT_STORAGE_LAYOUT_MARKER_OWNER,
    }:
        raise ValueError("项目存储布局版本不受支持")
    return PROJECT_STORAGE_LAYOUT_VERSION


def initialize_empty_project_storage_layout(screenplay_root: Path) -> bool:
    """Publish layout v4 for a new, still-empty screenplay store.

    Existing unmarked data is never guessed or moved here; that requires the
    journaled application migration. The extractor uses this only before its
    first lock is created so direct fixed-script runs also start on v4.
    """
    root = screenplay_root.expanduser().absolute()
    if root.name != "screenplay":
        raise ValueError("新版项目存储根必须是 cache/screenplay")
    cache_root = root.parent
    marker = cache_root / ".layout.json"
    if cache_root.is_symlink() or (cache_root.exists() and not cache_root.is_dir()):
        raise ValueError("项目 Cache 不是安全普通目录")
    cache_root.mkdir(parents=True, exist_ok=True)
    version = project_storage_layout_version_for_screenplay_root(root)
    if version == PROJECT_STORAGE_LAYOUT_VERSION:
        root.mkdir(exist_ok=True)
        for segments in REQUIRED_SCREENPLAY_DIRECTORIES:
            root.joinpath(*segments).mkdir(parents=True, exist_ok=True)
        return False
    if root.is_symlink() or (root.exists() and not root.is_dir()):
        raise ValueError("剧本存储根不是安全普通目录")
    if root.exists() and any(root.iterdir()):
        raise ValueError("未标记的剧本存储含既有数据，必须先运行项目布局迁移")
    for owner in ("gallery", "imageRevisions"):
        legacy_owner = legacy_project_owner_path(cache_root.parent, owner)
        if legacy_owner.exists() or legacy_owner.is_symlink():
            raise ValueError("发现旧版项目存储所有者，必须先运行项目布局迁移")
    for legacy_path in legacy_project_storage_paths(cache_root.parent).values():
        if legacy_path.exists() or legacy_path.is_symlink():
            raise ValueError("发现旧版项目状态文件，必须先运行项目布局迁移")

    temporary = cache_root / f".layout.json.{os.getpid()}.{uuid.uuid4().hex}.tmp"
    try:
        with temporary.open("x", encoding="utf-8", newline="\n") as handle:
            json.dump(
                {
                    "version": PROJECT_STORAGE_LAYOUT_VERSION,
                    "owner": PROJECT_STORAGE_LAYOUT_MARKER_OWNER,
                },
                handle,
                ensure_ascii=False,
                indent=2,
            )
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        if marker.exists() or marker.is_symlink():
            project_storage_layout_version_for_screenplay_root(root)
        else:
            replace_with_retry(temporary, marker)
    finally:
        if temporary.exists() and not temporary.is_symlink():
            temporary.unlink()
    root.mkdir(exist_ok=True)
    for segments in REQUIRED_SCREENPLAY_DIRECTORIES:
        root.joinpath(*segments).mkdir(parents=True, exist_ok=True)
    return True


def _screenplay_paths(root: Path, configured: dict[str, tuple[str, ...]]) -> ScreenplayStoragePaths:
    values = {
        key: root.joinpath(*segments)
        for key, segments in configured.items()
        if key != "episodeStructures"
    }
    return ScreenplayStoragePaths(
        manifest=values["manifest"],
        reading_progress=values["readingProgress"],
        episode_originals=values["episodeOriginals"],
        episode_results=values["episodeResults"],
        coreference=values["coreference"],
        coreference_alias_ledger=values["coreferenceAliasLedger"],
        cumulative_records=values["cumulativeRecords"],
        asset_id_history=values["assetIdHistory"],
        pending_records=values["pendingRecords"],
        appearance_statistics=values["appearanceStatistics"],
        world_overview=values["worldOverview"],
        world_pagination_progress=values["worldPaginationProgress"],
        visual_spec_progress=values["visualSpecProgress"],
        formal_assets=values["formalAssets"],
        image_queue=values["imageQueue"],
        image_progress=values["imageProgress"],
        image_generation_started=values["imageGenerationStarted"],
        external_asset_registration=values["externalAssetRegistration"],
        directory_redraw=values["directoryRedraw"],
        builtin_generation=values["builtinGeneration"],
        builtin_prompt_preset=values["builtinPromptPreset"],
        prompt_branch_matches=values["promptBranchMatches"],
        validation_receipt=values["validationReceipt"],
        workbook_scope=values["workbookScope"],
        pipeline_lock=values["pipelineLock"],
        operation_lock=values["operationLock"],
        execution_lock=values["executionLock"],
        api_guard=values["apiGuard"],
        mutation_lock=values["mutationLock"],
        transaction_guard=values["transactionGuard"],
        transaction_journal=values["transactionJournal"],
        transaction_stages=values["transactionStages"],
        workbook_delivery_transaction=values["workbookDeliveryTransaction"],
        prompt_branch_lock=values["promptBranchLock"],
        parallel_analysis_progress_lock=values["parallelAnalysisProgressLock"],
        prompt_branch_staging=values["promptBranchStaging"],
        visual_spec_staging=values["visualSpecStaging"],
    )


def screenplay_storage_paths(screenplay_root: Path) -> ScreenplayStoragePaths:
    configured = (
        _SCREENPLAY_SEGMENTS
        if project_storage_layout_version_for_screenplay_root(screenplay_root)
        == PROJECT_STORAGE_LAYOUT_VERSION
        else _LEGACY_SCREENPLAY_SEGMENTS
    )
    return _screenplay_paths(screenplay_root.expanduser().absolute(), configured)


def current_screenplay_storage_paths(screenplay_root: Path) -> ScreenplayStoragePaths:
    return _screenplay_paths(screenplay_root.expanduser().absolute(), _SCREENPLAY_SEGMENTS)


def legacy_screenplay_storage_paths(screenplay_root: Path) -> ScreenplayStoragePaths:
    return _screenplay_paths(screenplay_root.expanduser().absolute(), _LEGACY_SCREENPLAY_SEGMENTS)


def screenplay_storage_segments(key: str) -> tuple[str, ...]:
    try:
        return _SCREENPLAY_SEGMENTS[key]
    except KeyError as exc:
        raise ValueError(f"未知剧本存储路径：{key}") from exc


__all__ = [
    "PROJECT_STORAGE_LAYOUT_MARKER_OWNER", "PROJECT_STORAGE_LAYOUT_MARKER_SEGMENTS",
    "PROJECT_STORAGE_LAYOUT_VERSION", "ScreenplayStoragePaths",
    "REQUIRED_SCREENPLAY_DIRECTORIES", "current_screenplay_storage_paths",
    "initialize_empty_project_storage_layout",
    "legacy_project_owner_path", "legacy_project_storage_paths", "legacy_screenplay_storage_paths",
    "project_owner_path", "project_storage_paths",
    "project_storage_layout_version_for_screenplay_root", "screenplay_storage_paths",
    "screenplay_storage_segments",
]
