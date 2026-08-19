"""Stable input snapshots and receipts for asset delivery validation."""

from __future__ import annotations

import hashlib
import json
import os
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath

from asset_record_validation import VALIDATION_RECEIPT_VERSION, VALIDATOR_PROTOCOL_VERSION
from pipeline_protocol import atomic_write_json
from project_storage_layout import screenplay_storage_paths
from screenplay_storage_layout import resolve_screenplay_cache_root
from world_records_protocol import canonical_sha256


VALIDATION_INPUT_MANIFEST_VERSION = 3
VALIDATION_INPUT_MANIFEST_PATH = Path(__file__).with_name("asset_validation_inputs.json")


def fixed_validation_input_paths(root: Path, cache: Path | None = None) -> list[Path]:
    try:
        manifest = json.loads(VALIDATION_INPUT_MANIFEST_PATH.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise RuntimeError(f"资产校验输入清单无法读取：{exc}") from None
    if (
        not isinstance(manifest, dict)
        or set(manifest) != {"version", "fixedScreenplayRelativePaths"}
        or manifest.get("version") != VALIDATION_INPUT_MANIFEST_VERSION
        or not isinstance(manifest.get("fixedScreenplayRelativePaths"), list)
    ):
        raise RuntimeError("资产校验输入清单结构或版本无效")
    relative_paths = manifest["fixedScreenplayRelativePaths"]
    if (
        not relative_paths
        or any(not isinstance(value, str) or not value.strip() for value in relative_paths)
        or len(set(relative_paths)) != len(relative_paths)
    ):
        raise RuntimeError("资产校验输入清单路径必须是非空且不重复的字符串")
    cache_root = cache if cache is not None else resolve_screenplay_cache_root(root)
    paths = screenplay_storage_paths(cache_root)
    actual_by_canonical = {
        "元数据/screenplay-manifest.json": paths.manifest,
        "元数据/阅读进度.json": paths.reading_progress,
        "待确认/记录.json": paths.pending_records,
        "世界观/分页进度.json": paths.world_pagination_progress,
        "世界观/总览.json": paths.world_overview,
        "视觉规格/回填进度.json": paths.visual_spec_progress,
        **{
            f"累计记录/{name}记录.json": paths.cumulative_records / f"{name}记录.json"
            for name in ("世界观", "角色", "生物", "群演", "场景", "道具")
        },
    }
    fixed: list[Path] = []
    for relative in relative_paths:
        candidate = PurePosixPath(relative)
        if (
            candidate.is_absolute()
            or "\\" in relative
            or any(part in {"", ".", ".."} for part in candidate.parts)
        ):
            raise RuntimeError(f"资产校验输入清单路径不安全：{relative}")
        try:
            fixed.append(actual_by_canonical[relative])
        except KeyError:
            raise RuntimeError(f"资产校验输入清单包含未知逻辑路径：{relative}") from None
    return fixed


def validation_input_paths(root: Path, cache: Path | None = None) -> list[Path]:
    cache = cache if cache is not None else resolve_screenplay_cache_root(root)
    paths = screenplay_storage_paths(cache)
    fixed = fixed_validation_input_paths(root, cache)
    discovered = []
    try:
        progress = json.loads(paths.reading_progress.read_text(encoding="utf-8-sig"))
        if isinstance(progress, dict) and isinstance(progress.get("discoveredEpisodes"), list):
            discovered = [
                value
                for value in progress["discoveredEpisodes"]
                if type(value) is int and value > 0
            ]
    except (OSError, json.JSONDecodeError):
        pass
    new_engine = isinstance(progress, dict) and progress.get("assetEngineProtocolVersion") == 1
    episode_directories = (paths.episode_results,) if new_engine else (
        paths.episode_originals, paths.episode_results,
    )
    episode_paths = [
        directory / f"第{episode:03d}集.json"
        for episode in discovered
        for directory in episode_directories
    ]
    sources = []
    screenplay = root / "剧本"
    if screenplay.is_dir():
        sources = sorted(
            (
                path
                for path in screenplay.iterdir()
                if path.is_file()
                and not path.name.startswith("~$")
                and path.suffix.casefold() in {".docx", ".md", ".txt"}
            ),
            key=lambda path: path.name.casefold(),
        )
    return sorted(
        {path.resolve(strict=False) for path in (*sources, *fixed, *episode_paths)},
        key=lambda path: path.as_posix().casefold(),
    )


def stable_file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    try:
        with path.open("rb") as handle:
            before = os.fstat(handle.fileno())
            for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                digest.update(chunk)
            after_handle = os.fstat(handle.fileno())
        after_path = path.stat()
    except OSError as exc:
        raise RuntimeError(f"无法稳定读取校验输入：{path}（{exc}）") from None
    stable_fields = ("st_dev", "st_ino", "st_size", "st_mtime_ns")
    if any(
        getattr(before, field, None) != getattr(after_handle, field, None)
        or getattr(before, field, None) != getattr(after_path, field, None)
        for field in stable_fields
    ):
        raise RuntimeError(f"校验输入在计算指纹期间发生变化：{path}")
    return digest.hexdigest()


def validation_snapshot(root: Path, cache: Path | None = None) -> list[dict[str, str]]:
    files: list[dict[str, str]] = []
    resolved_root = root.resolve()
    for path in validation_input_paths(root, cache):
        try:
            relative = path.relative_to(resolved_root).as_posix()
        except ValueError:
            raise RuntimeError(f"校验输入越出 Skill 根目录：{path}") from None
        files.append(
            {
                "path": relative,
                "sha256": stable_file_sha256(path) if path.is_file() else "missing",
            }
        )
    return files


def write_validation_receipt(
    root: Path,
    snapshot: list[dict[str, str]],
    cache: Path | None = None,
) -> None:
    cache_root = cache if cache is not None else resolve_screenplay_cache_root(root)
    paths = screenplay_storage_paths(cache_root)
    atomic_write_json(
        paths.validation_receipt,
        {
            "version": VALIDATION_RECEIPT_VERSION,
            "validatorProtocolVersion": VALIDATOR_PROTOCOL_VERSION,
            "snapshotFingerprint": canonical_sha256({"files": snapshot}),
            "files": snapshot,
            "validatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        },
    )
