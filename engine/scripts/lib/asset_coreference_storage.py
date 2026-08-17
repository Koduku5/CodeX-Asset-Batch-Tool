"""Versioned, centralized paths for private identity-resolution Cache state."""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from pathlib import Path

from atomic_file_protocol import replace_with_retry

class CoreferenceStorageError(Exception):
    """The private identity-resolution Cache layout is unsafe or ambiguous."""


_SPEC_PATH = Path(__file__).with_name("asset_coreference_storage_layout.json")
_SPEC = json.loads(_SPEC_PATH.read_text(encoding="utf-8"))
COREFERENCE_STORAGE_VERSION = int(_SPEC["version"])
_MARKER_FILENAME = ".layout.json"
_DIRECTORY_KEYS = (
    "candidates", "scoutInputs", "scoutReceipts",
    "resolverInputs", "resolverReceipts",
    "residualResolverInputs", "residualResolverReceipts", "ledgers",
)


def _segments(value: object, label: str) -> tuple[str, ...]:
    if not isinstance(value, list) or not value:
        raise CoreferenceStorageError(f"{label} 必须是非空路径数组")
    result = []
    for segment in value:
        if not isinstance(segment, str) or not segment or segment in {".", ".."} \
                or "/" in segment or "\\" in segment:
            raise CoreferenceStorageError(f"{label} 包含不安全路径段")
        result.append(segment)
    return tuple(result)


_ROOT_SEGMENTS = _segments([_SPEC.get("root")], "root")
_PATH_SEGMENTS = {
    key: _segments(value, f"paths.{key}")
    for key, value in _SPEC.get("paths", {}).items()
}
_LEGACY_SEGMENTS = {
    key: _segments(value, f"legacyPaths.{key}")
    for key, value in _SPEC.get("legacyPaths", {}).items()
}
if set(_LEGACY_SEGMENTS) - set(_PATH_SEGMENTS):
    raise CoreferenceStorageError("旧版身份消解路径包含未知目标")


@dataclass(frozen=True)
class CoreferenceCachePaths:
    root: Path
    candidates: Path
    scout_inputs: Path
    scout_receipts: Path
    scout_manifest: Path
    resolver_inputs: Path
    resolver_receipts: Path
    resolver_manifest: Path
    residual_resolver_inputs: Path
    residual_resolver_receipts: Path
    residual_resolver_manifest: Path
    alias_ledger: Path


def coreference_cache_paths(cache: Path) -> CoreferenceCachePaths:
    base = cache.expanduser().absolute()
    root = base.joinpath(*_ROOT_SEGMENTS)

    def target(key: str) -> Path:
        try:
            return root.joinpath(*_PATH_SEGMENTS[key])
        except KeyError as exc:
            raise CoreferenceStorageError(f"身份消解路径规范缺少 {key}") from exc

    return CoreferenceCachePaths(
        root=root,
        candidates=target("candidates"),
        scout_inputs=target("scoutInputs"),
        scout_receipts=target("scoutReceipts"),
        scout_manifest=target("scoutManifest"),
        resolver_inputs=target("resolverInputs"),
        resolver_receipts=target("resolverReceipts"),
        resolver_manifest=target("resolverManifest"),
        residual_resolver_inputs=target("residualResolverInputs"),
        residual_resolver_receipts=target("residualResolverReceipts"),
        residual_resolver_manifest=target("residualResolverManifest"),
        alias_ledger=target("aliasLedger"),
    )


def _reject_link(path: Path, label: str) -> None:
    if path.is_symlink():
        raise CoreferenceStorageError(f"{label} 不能是链接")


def _reject_tree_links(path: Path, label: str) -> None:
    _reject_link(path, label)
    if path.is_dir():
        for child in path.rglob("*"):
            if child.is_symlink():
                raise CoreferenceStorageError(f"{label} 内不能包含链接")


def _ensure_directory(root: Path, target: Path, label: str) -> None:
    try:
        relative = target.relative_to(root)
    except ValueError as exc:
        raise CoreferenceStorageError(f"{label} 越出身份消解目录") from exc
    cursor = root
    if cursor.exists() or cursor.is_symlink():
        _reject_link(cursor, "身份消解目录")
        if not cursor.is_dir():
            raise CoreferenceStorageError("身份消解路径不是目录")
    else:
        cursor.mkdir()
    for segment in relative.parts:
        cursor /= segment
        if cursor.exists() or cursor.is_symlink():
            _reject_link(cursor, label)
            if not cursor.is_dir():
                raise CoreferenceStorageError(f"{label} 不是目录")
        else:
            cursor.mkdir()


def _read_marker(marker: Path) -> None:
    if not marker.exists() and not marker.is_symlink():
        return
    _reject_link(marker, "身份消解布局标记")
    if not marker.is_file():
        raise CoreferenceStorageError("身份消解布局标记不是普通文件")
    try:
        value = json.loads(marker.read_text(encoding="utf-8-sig"))
    except (OSError, json.JSONDecodeError) as exc:
        raise CoreferenceStorageError(f"身份消解布局标记无法读取：{exc}") from None
    if value != {"version": COREFERENCE_STORAGE_VERSION}:
        raise CoreferenceStorageError("身份消解 Cache 使用了不支持的布局版本")


def _write_marker(marker: Path) -> None:
    temporary = marker.with_name(f"{marker.name}.{os.getpid()}.tmp")
    if temporary.exists() or temporary.is_symlink():
        raise CoreferenceStorageError("身份消解布局临时标记发生冲突")
    try:
        with temporary.open("x", encoding="utf-8") as handle:
            handle.write(
                json.dumps(
                    {"version": COREFERENCE_STORAGE_VERSION}, ensure_ascii=False, indent=2,
                ) + "\n"
            )
        replace_with_retry(temporary, marker)
    finally:
        if temporary.exists() and not temporary.is_symlink():
            temporary.unlink()


def ensure_coreference_cache_layout(cache: Path) -> CoreferenceCachePaths:
    """Idempotently move the former flat entries into one private subtree.

    Each top-level rename is atomic. If a process stops between entries, the
    next locked pipeline command resumes the remaining moves before returning.
    """
    base = cache.expanduser().absolute()
    if not base.is_dir() or base.is_symlink():
        raise CoreferenceStorageError("剧本 Cache 不存在、不是目录或属于链接")
    paths = coreference_cache_paths(base)
    if paths.root.exists() or paths.root.is_symlink():
        _reject_link(paths.root, "身份消解目录")
        if not paths.root.is_dir():
            raise CoreferenceStorageError("身份消解路径不是目录")
    marker = paths.root / _MARKER_FILENAME
    _read_marker(marker)

    for key, legacy_segments in _LEGACY_SEGMENTS.items():
        source = base.joinpath(*legacy_segments)
        if not source.exists() and not source.is_symlink():
            continue
        _reject_tree_links(source, f"旧版身份消解路径 {source.name}")
        expects_directory = key in _DIRECTORY_KEYS
        if (expects_directory and not source.is_dir()) \
                or (not expects_directory and not source.is_file()):
            raise CoreferenceStorageError(f"旧版身份消解路径类型无效：{source.name}")
        target = paths.root.joinpath(*_PATH_SEGMENTS[key])
        if target.exists() or target.is_symlink():
            raise CoreferenceStorageError(
                f"新旧身份消解路径同时存在，拒绝猜测覆盖：{source.name}"
            )
        _ensure_directory(paths.root, target.parent, f"身份消解迁移目标 {key}")
        source.replace(target)

    for key in _DIRECTORY_KEYS:
        target = paths.root.joinpath(*_PATH_SEGMENTS[key])
        _ensure_directory(paths.root, target, f"身份消解目录 {key}")
    if not marker.exists() and not marker.is_symlink():
        _write_marker(marker)
    return paths


__all__ = [
    "COREFERENCE_STORAGE_VERSION", "CoreferenceCachePaths",
    "CoreferenceStorageError", "coreference_cache_paths",
    "ensure_coreference_cache_layout",
]
