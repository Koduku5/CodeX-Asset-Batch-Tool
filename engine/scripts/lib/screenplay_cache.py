"""Cross-screenplay Cache identity and compatibility validation."""

from __future__ import annotations

import json
from pathlib import Path

from project_storage_layout import screenplay_storage_paths
from screenplay_manifest import read_screenplay_manifest
from source_manifest_protocol import UserError


# Read-only migration compatibility for project state written before layout v1.
LEGACY_PROJECT_STATE_FILES = {
    "prompt-studio-batch-drafts.v1.json",
}


def read_json(path: Path) -> object:
    try:
        return json.loads(path.read_text(encoding="utf-8-sig"))
    except json.JSONDecodeError as exc:
        raise UserError(f"Cache 文件格式损坏：{path}（第 {exc.lineno} 行）") from None
    except OSError as exc:
        raise UserError(f"无法读取 Cache 文件：{path}（{exc}）") from None


def value_has_data(value: object) -> bool:
    if value is None or value is False:
        return False
    if isinstance(value, str):
        return bool(value.strip()) and value not in {"not_started", "idle", "ready"}
    if isinstance(value, (int, float)):
        return value != 0
    if isinstance(value, list):
        return bool(value)
    if isinstance(value, dict):
        return any(value_has_data(item) for item in value.values())
    return True


def cache_has_project_data(cache_dir: Path) -> bool:
    if not cache_dir.exists():
        return False
    if not cache_dir.is_dir():
        raise UserError(f"Cache 路径不是文件夹：{cache_dir}")
    paths = screenplay_storage_paths(cache_dir)
    runtime_root = (
        paths.pipeline_lock.parent.parent
        if paths.pipeline_lock.parent.name == "locks"
        else None
    )
    protocol_files = {
        paths.pipeline_lock,
        paths.operation_lock,
        paths.execution_lock,
        paths.api_guard,
        paths.mutation_lock,
        paths.transaction_guard,
        paths.transaction_journal,
        paths.workbook_delivery_transaction,
        paths.prompt_branch_lock,
        paths.parallel_analysis_progress_lock,
        paths.validation_receipt,
    }
    protocol_directories = (
        paths.transaction_stages,
        paths.prompt_branch_staging,
        paths.visual_spec_staging,
    )
    for path in cache_dir.rglob("*"):
        if not path.is_file() or path.name.endswith(".tmp"):
            continue
        if (runtime_root is not None and path.is_relative_to(runtime_root)) \
                or path in protocol_files \
                or any(path.is_relative_to(directory) for directory in protocol_directories):
            continue
        # UI preferences and elapsed-time metadata may be saved before the first
        # screenplay import. They are not evidence that a screenplay project has
        # already populated this Cache.
        if path.parent == cache_dir and path.name in LEGACY_PROJECT_STATE_FILES:
            continue
        if path == paths.builtin_prompt_preset:
            continue
        if path.parent == cache_dir and (
            path.name == "阶段用时.json"
            or path.name.startswith("阶段用时.json.tmp-")
            or path.name.startswith("阶段用时.json.backup-")
        ):
            continue
        # Folder redraw is an independent API workspace. Its blank schema and
        # completed history do not identify the screenplay currently loaded in
        # this Skill, so they must not trigger the cross-screenplay Cache guard.
        if path.is_relative_to(paths.directory_redraw):
            continue
        if path.parent in {paths.episode_originals, paths.episode_results} \
                and path.suffix.casefold() == ".json":
            return True
        if path.suffix.casefold() != ".json":
            if path.stat().st_size:
                return True
            continue
        value = read_json(path)
        if path == paths.reading_progress and isinstance(value, dict):
            if any(
                value_has_data(value.get(field))
                for field in (
                    "sources",
                    "sourceManifest",
                    "discoveredEpisodes",
                    "completedEpisodes",
                    "currentEpisode",
                )
            ):
                return True
            if value.get("status") not in {None, "", "not_started", "idle"}:
                return True
            continue
        if path.name == "世界观记录.json" and isinstance(value, dict):
            if value_has_data(value.get("records")):
                return True
            continue
        if path == paths.world_pagination_progress and isinstance(value, dict):
            empty_pagination = {
                "factsFingerprint": "",
                "totalRecords": 0,
                "pageSize": 40,
                "coveredOffsets": [],
                "nextOffset": 0,
                "complete": False,
            }
            if value != empty_pagination:
                return True
            continue
        if path in {paths.image_queue, paths.image_progress} and isinstance(value, dict):
            if value_has_data(value.get("items")):
                return True
            continue
        if value_has_data(value):
            return True
    return False


def validate_existing_cache(
    cache_dir: Path,
    manifest: list[dict[str, object]],
    *,
    layout_version: int = 1,
) -> tuple[dict[str, object], dict[str, object] | None]:
    progress_path = screenplay_storage_paths(cache_dir).reading_progress
    ownership_manifest = read_screenplay_manifest(cache_dir, layout_version)
    has_data = cache_has_project_data(cache_dir)
    if not progress_path.exists():
        if has_data:
            raise UserError("检测到非空 Cache，但缺少阅读进度.json。请先运行“清空Cache.cmd”后再切分剧本。")
        return {}, ownership_manifest

    progress = read_json(progress_path)
    if not isinstance(progress, dict):
        raise UserError("阅读进度.json 顶层必须是对象。请先运行“清空Cache.cmd”重置。")
    previous_manifest = progress.get("sourceManifest")
    if ownership_manifest is not None:
        owned_sources = ownership_manifest["sourceManifest"]
        if previous_manifest != owned_sources:
            raise UserError("剧本 Cache manifest 与阅读进度中的来源指纹不一致，禁止继续写入。")
        previous_manifest = owned_sources
    if previous_manifest is None:
        if has_data:
            raise UserError("检测到旧版非空 Cache，尚无剧本指纹。请先运行“清空Cache.cmd”后再继续。")
        return progress, ownership_manifest
    if previous_manifest != manifest and has_data:
        raise UserError("当前剧本与 Cache 中记录的剧本不一致。为避免混入旧资产，请先运行“清空Cache.cmd”。")
    return progress, ownership_manifest
