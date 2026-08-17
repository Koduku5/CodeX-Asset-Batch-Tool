"""Durable staging protocol for incremental asset visual-spec generation."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import stat
import uuid
from datetime import datetime
from pathlib import Path

from pipeline_protocol import ProtocolError, atomic_write_json, read_json
from project_storage_layout import screenplay_storage_paths


STAGING_VERSION = 1
SESSION_FIELDS = {
    "version",
    "generation",
    "overviewFingerprint",
    "assetFactsFingerprint",
    "registryFingerprints",
    "total",
    "assetIds",
    "assetFingerprints",
    "sourcePaths",
    "inputSnapshots",
    "createdAt",
}
SNAPSHOT_FIELDS = {
    "path", "size", "mtimeNs", "ctimeNs", "device", "inode", "sha256",
}
HEX_32_RE = re.compile(r"^[0-9a-f]{32}$")
HEX_64_RE = re.compile(r"^[0-9a-f]{64}$")


class VisualSpecStagingError(Exception):
    pass


def _fail(message: str) -> None:
    raise VisualSpecStagingError(message)


def _is_reparse_point(path: Path) -> bool:
    try:
        value = path.lstat()
    except OSError:
        return False
    return path.is_symlink() or bool(getattr(value, "st_file_attributes", 0) & 0x400)


def _safe_relative(root: Path, path: Path) -> str:
    try:
        relative = path.resolve(strict=False).relative_to(root.resolve())
    except ValueError:
        _fail(f"视觉规格暂存输入越出项目目录：{path}")
    if not relative.parts or ".." in relative.parts:
        _fail(f"视觉规格暂存输入路径无效：{path}")
    return relative.as_posix()


def _safe_input_path(root: Path, relative_value: object) -> Path:
    if not isinstance(relative_value, str) or not relative_value.strip():
        _fail("视觉规格暂存输入路径无效")
    relative = Path(relative_value)
    if relative.is_absolute() or ".." in relative.parts:
        _fail("视觉规格暂存输入路径越出项目目录")
    cursor = root.resolve()
    for part in relative.parts:
        cursor /= part
        if _is_reparse_point(cursor):
            _fail(f"视觉规格暂存输入不得经过链接或重解析点：{cursor}")
    return cursor


def _safe_staging_root(cache: Path, *, create: bool) -> Path:
    root = screenplay_storage_paths(cache).visual_spec_staging
    if root.exists():
        if not root.is_dir() or _is_reparse_point(root):
            _fail("视觉规格暂存目录不是安全目录")
    elif create:
        root.mkdir(parents=True)
    return root


def cleanup_stale_generations(cache: Path, keep_generation: str | None) -> None:
    root = _safe_staging_root(cache, create=False)
    if not root.exists():
        return
    if keep_generation is not None and not HEX_32_RE.fullmatch(keep_generation):
        _fail("视觉规格暂存保留代次无效")
    for candidate in root.iterdir():
        if not HEX_32_RE.fullmatch(candidate.name) or candidate.name == keep_generation:
            continue
        if not candidate.is_dir() or _is_reparse_point(candidate):
            _fail(f"视觉规格旧暂存代次不安全：{candidate.name}")
        shutil.rmtree(candidate)


def _sha256_file(handle) -> str:
    digest = hashlib.sha256()
    for chunk in iter(lambda: handle.read(1024 * 1024), b""):
        digest.update(chunk)
    return digest.hexdigest()


def _snapshot(root: Path, path: Path) -> dict[str, object]:
    relative = _safe_relative(root, path)
    safe_path = _safe_input_path(root, relative)
    try:
        before_path = safe_path.stat()
        with safe_path.open("rb") as handle:
            before_handle = os.fstat(handle.fileno())
            if not stat.S_ISREG(before_handle.st_mode):
                _fail(f"视觉规格暂存输入不是普通文件：{relative}")
            fingerprint = _sha256_file(handle)
            after_handle = os.fstat(handle.fileno())
        after_path = safe_path.stat()
    except OSError as exc:
        _fail(f"无法读取视觉规格暂存输入 {relative}：{exc}")
    handle_fields = ("st_size", "st_mtime_ns", "st_dev", "st_ino")
    path_fields = ("st_size", "st_mtime_ns", "st_ctime_ns", "st_dev", "st_ino")
    if any(
        getattr(before_handle, field, None) != getattr(after_handle, field, None)
        for field in handle_fields
    ) or any(
        getattr(before_path, field, None) != getattr(after_path, field, None)
        for field in path_fields
    ) or any(
        getattr(after_handle, field, None) != getattr(after_path, field, None)
        for field in ("st_size", "st_mtime_ns", "st_dev", "st_ino")
    ):
        _fail(f"视觉规格暂存输入在计算指纹期间发生变化：{relative}")
    return {
        "path": relative,
        "size": after_path.st_size,
        "mtimeNs": after_path.st_mtime_ns,
        "ctimeNs": after_path.st_ctime_ns,
        "device": after_path.st_dev,
        "inode": after_path.st_ino,
        "sha256": fingerprint,
    }


def capture_input_snapshots(root: Path, paths: list[Path]) -> list[dict[str, object]]:
    unique: dict[str, Path] = {}
    for path in paths:
        relative = _safe_relative(root, path)
        if relative in unique:
            _fail(f"视觉规格暂存输入重复：{relative}")
        unique[relative] = path
    return [_snapshot(root, unique[key]) for key in sorted(unique)]


def _validate_snapshot(value: object) -> dict[str, object]:
    if not isinstance(value, dict) or set(value) != SNAPSHOT_FIELDS:
        _fail("视觉规格暂存输入快照格式无效")
    if any(type(value.get(field)) is not int or value[field] < 0 for field in (
        "size", "mtimeNs", "ctimeNs", "device", "inode",
    )):
        _fail("视觉规格暂存输入快照数值无效")
    if not HEX_64_RE.fullmatch(str(value.get("sha256", ""))):
        _fail("视觉规格暂存输入快照指纹无效")
    relative = Path(str(value.get("path", "")))
    if not relative.parts or relative.is_absolute() or ".." in relative.parts:
        _fail("视觉规格暂存输入快照路径无效")
    return dict(value)


def _validate_session(value: object) -> dict[str, object]:
    if not isinstance(value, dict) or set(value) != SESSION_FIELDS:
        _fail("视觉规格暂存会话格式无效")
    if value.get("version") != STAGING_VERSION or not HEX_32_RE.fullmatch(str(value.get("generation", ""))):
        _fail("视觉规格暂存会话版本或代次无效")
    for field in ("overviewFingerprint", "assetFactsFingerprint"):
        if not HEX_64_RE.fullmatch(str(value.get(field, ""))):
            _fail(f"视觉规格暂存会话 {field} 无效")
    total = value.get("total")
    asset_ids = value.get("assetIds")
    asset_fingerprints = value.get("assetFingerprints")
    if (
        type(total) is not int
        or total < 0
        or not isinstance(asset_ids, list)
        or len(asset_ids) != total
        or not isinstance(asset_fingerprints, list)
        or len(asset_fingerprints) != total
        or any(not HEX_64_RE.fullmatch(str(item)) for item in asset_fingerprints)
    ):
        _fail("视觉规格暂存会话资产索引无效")
    if any(not isinstance(item, str) or not item.strip() for item in asset_ids) or len(set(asset_ids)) != total:
        _fail("视觉规格暂存会话资产 ID 无效")
    source_paths = value.get("sourcePaths")
    if not isinstance(source_paths, list) or any(not isinstance(item, str) for item in source_paths):
        _fail("视觉规格暂存会话剧本路径无效")
    snapshots = value.get("inputSnapshots")
    if not isinstance(snapshots, list):
        _fail("视觉规格暂存会话输入快照无效")
    validated_snapshots = [_validate_snapshot(item) for item in snapshots]
    paths = [str(item["path"]) for item in validated_snapshots]
    if paths != sorted(paths) or len(paths) != len(set(paths)) or any(item not in paths for item in source_paths):
        _fail("视觉规格暂存会话输入路径集合无效")
    registry_fingerprints = value.get("registryFingerprints")
    if not isinstance(registry_fingerprints, dict) or any(
        not isinstance(key, str) or not HEX_64_RE.fullmatch(str(fingerprint))
        for key, fingerprint in registry_fingerprints.items()
    ):
        _fail("视觉规格暂存会话资产登记表指纹无效")
    created_at = value.get("createdAt")
    try:
        parsed_created_at = datetime.fromisoformat(str(created_at).replace("Z", "+00:00"))
    except ValueError:
        _fail("视觉规格暂存会话创建时间无效")
    if parsed_created_at.tzinfo is None:
        _fail("视觉规格暂存会话创建时间缺少时区")
    return {**value, "inputSnapshots": validated_snapshots}


def session_path(cache: Path) -> Path:
    return screenplay_storage_paths(cache).visual_spec_staging / "session.json"


def read_session(cache: Path) -> dict[str, object] | None:
    root = _safe_staging_root(cache, create=False)
    path = root / "session.json"
    if not path.exists():
        cleanup_stale_generations(cache, None)
        return None
    if not path.is_file() or _is_reparse_point(path):
        _fail("视觉规格暂存会话文件不安全")
    try:
        session = _validate_session(read_json(path))
    except ProtocolError as exc:
        _fail(f"视觉规格暂存会话不可用：{exc}")
    cleanup_stale_generations(cache, str(session["generation"]))
    return session


def _generation_dir(cache: Path, session: dict[str, object]) -> Path:
    generation = str(session["generation"])
    if not HEX_32_RE.fullmatch(generation):
        _fail("视觉规格暂存代次无效")
    root = _safe_staging_root(cache, create=False)
    path = root / generation
    if not path.is_dir() or _is_reparse_point(path):
        _fail("视觉规格暂存代次目录缺失或不安全")
    return path


def _indexed_path(cache: Path, session: dict[str, object], kind: str, index: int) -> Path:
    if kind not in {"work", "results"} or type(index) is not int or not 0 <= index < int(session["total"]):
        _fail("视觉规格暂存资产索引无效")
    directory = _generation_dir(cache, session) / kind
    if not directory.is_dir() or _is_reparse_point(directory):
        _fail("视觉规格暂存资产目录缺失或不安全")
    path = directory / f"{index:08d}.json"
    if path.exists() and _is_reparse_point(path):
        _fail("视觉规格暂存资产文件不安全")
    return path


def work_path(cache: Path, session: dict[str, object], index: int) -> Path:
    return _indexed_path(cache, session, "work", index)


def result_path(cache: Path, session: dict[str, object], index: int) -> Path:
    return _indexed_path(cache, session, "results", index)


def read_work(cache: Path, session: dict[str, object], index: int) -> object:
    path = work_path(cache, session, index)
    if not path.is_file():
        _fail("视觉规格暂存工作项缺失")
    try:
        return read_json(path)
    except ProtocolError as exc:
        _fail(f"视觉规格暂存工作项不可用：{exc}")


def read_result(cache: Path, session: dict[str, object], index: int) -> object:
    path = result_path(cache, session, index)
    if not path.is_file():
        _fail("视觉规格暂存结果缺失")
    try:
        return read_json(path)
    except ProtocolError as exc:
        _fail(f"视觉规格暂存结果不可用：{exc}")


def create_session(
    cache: Path,
    root: Path,
    *,
    overview_fingerprint: str,
    asset_facts_fingerprint: str,
    registry_fingerprints: dict[str, str],
    asset_facts: list[dict[str, object]],
    source_files: list[Path],
    tracked_files: list[Path],
    overview_content: str,
    created_at: str,
    seeded_results: dict[int, dict[str, object]],
) -> dict[str, object]:
    snapshots = capture_input_snapshots(root, tracked_files)
    staging_root = _safe_staging_root(cache, create=True)
    generation = uuid.uuid4().hex
    generation_dir = staging_root / generation
    published = False
    try:
        work_dir = generation_dir / "work"
        results_dir = generation_dir / "results"
        work_dir.mkdir(parents=True, exist_ok=False)
        results_dir.mkdir()
        context = {
            "version": STAGING_VERSION,
            "overviewFingerprint": overview_fingerprint,
            "content": overview_content,
        }
        atomic_write_json(generation_dir / "context.json", context)
        for index, asset in enumerate(asset_facts):
            atomic_write_json(work_dir / f"{index:08d}.json", {
                "version": STAGING_VERSION,
                "index": index,
                "overviewFingerprint": overview_fingerprint,
                "assetFactsFingerprint": asset_facts_fingerprint,
                "asset": asset,
            })
        for index, result in seeded_results.items():
            if type(index) is not int or not 0 <= index < len(asset_facts):
                _fail("视觉规格迁移结果索引无效")
            atomic_write_json(results_dir / f"{index:08d}.json", result)
        if capture_input_snapshots(root, tracked_files) != snapshots:
            _fail("视觉规格输入在建立暂存会话期间发生变化")
        session = {
            "version": STAGING_VERSION,
            "generation": generation,
            "overviewFingerprint": overview_fingerprint,
            "assetFactsFingerprint": asset_facts_fingerprint,
            "registryFingerprints": registry_fingerprints,
            "total": len(asset_facts),
            "assetIds": [str(item["assetId"]) for item in asset_facts],
            "assetFingerprints": [
                hashlib.sha256(
                    json.dumps(item, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
                ).hexdigest()
                for item in asset_facts
            ],
            "sourcePaths": sorted(_safe_relative(root, path) for path in source_files),
            "inputSnapshots": snapshots,
            "createdAt": created_at,
        }
        atomic_write_json(staging_root / "session.json", session)
        published = True
    finally:
        if not published and generation_dir.exists():
            if not generation_dir.is_dir() or _is_reparse_point(generation_dir):
                _fail("视觉规格未发布暂存代次不安全")
            shutil.rmtree(generation_dir)
    cleanup_stale_generations(cache, generation)
    return _validate_session(session)


def read_overview_content(cache: Path, session: dict[str, object]) -> str:
    path = _generation_dir(cache, session) / "context.json"
    if not path.is_file() or _is_reparse_point(path):
        _fail("视觉规格暂存上下文缺失或不安全")
    try:
        value = read_json(path)
    except ProtocolError as exc:
        _fail(f"视觉规格暂存上下文不可用：{exc}")
    if (
        not isinstance(value, dict)
        or set(value) != {"version", "overviewFingerprint", "content"}
        or value.get("version") != STAGING_VERSION
        or value.get("overviewFingerprint") != session["overviewFingerprint"]
        or not isinstance(value.get("content"), str)
        or not value["content"].strip()
    ):
        _fail("视觉规格暂存上下文格式无效")
    return value["content"]


def verify_inputs(
    root: Path,
    session: dict[str, object],
    source_files: list[Path],
    *,
    full: bool,
) -> None:
    actual_sources = sorted(_safe_relative(root, path) for path in source_files)
    if actual_sources != session["sourcePaths"]:
        _fail("剧本来源文件集合在视觉规格回填期间发生变化")
    for expected in session["inputSnapshots"]:
        path = _safe_input_path(root, expected["path"])
        if full:
            actual = _snapshot(root, path)
            fields = SNAPSHOT_FIELDS
        else:
            try:
                value = path.stat()
            except OSError as exc:
                _fail(f"视觉规格暂存输入无法读取 {expected['path']}：{exc}")
            actual = {
                "path": expected["path"],
                "size": value.st_size,
                "mtimeNs": value.st_mtime_ns,
                "ctimeNs": value.st_ctime_ns,
                "device": value.st_dev,
                "inode": value.st_ino,
            }
            fields = SNAPSHOT_FIELDS - {"sha256"}
        if any(actual.get(field) != expected.get(field) for field in fields):
            _fail(f"视觉规格输入在回填期间发生变化：{expected['path']}")
