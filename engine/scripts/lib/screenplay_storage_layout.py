"""Resolve versioned screenplay Cache roots without choosing a new layout yet."""

from __future__ import annotations

import json
from pathlib import Path


class ScreenplayStorageLayoutError(Exception):
    """The project contains unsafe, ambiguous, or unsupported storage evidence."""


_SPEC_PATH = Path(__file__).with_name("screenplay_storage_layout.json")
_SPEC = json.loads(_SPEC_PATH.read_text(encoding="utf-8"))
SUPPORTED_SCREENPLAY_LAYOUT_VERSIONS = tuple(sorted(int(version) for version in _SPEC["layouts"]))
DEFAULT_SCREENPLAY_LAYOUT_VERSION = int(_SPEC["defaultLayoutVersion"])


def _layout_root(project_root: Path, version: int) -> Path:
    parts = _SPEC["layouts"].get(str(version))
    if not isinstance(parts, list) or not parts or any(not isinstance(part, str) for part in parts):
        raise ScreenplayStorageLayoutError(f"不支持的剧本存储布局版本：{version}")
    return project_root.joinpath(*parts)


def _manifest_version(root: Path, expected_version: int) -> int | None:
    target = root / _SPEC["manifestFilename"]
    if target.is_symlink():
        raise ScreenplayStorageLayoutError("剧本存储 manifest 不能是链接")
    if not target.exists():
        return None
    if not target.is_file():
        raise ScreenplayStorageLayoutError("剧本存储 manifest 不是普通文件")
    try:
        value = json.loads(target.read_text(encoding="utf-8-sig"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ScreenplayStorageLayoutError(f"剧本存储 manifest 无法读取：{exc}") from None
    if (
        not isinstance(value, dict)
        or value.get("owner") != _SPEC["manifestOwner"]
        or value.get("layoutVersion") != expected_version
    ):
        raise ScreenplayStorageLayoutError("剧本存储 manifest 与所在目录版本不一致")
    return expected_version


def _has_v2_evidence(root: Path) -> bool:
    if root.is_symlink():
        raise ScreenplayStorageLayoutError("剧本存储目录不能是链接")
    if not root.exists():
        return False
    if not root.is_dir():
        raise ScreenplayStorageLayoutError("剧本存储路径不是目录")
    return any(root.iterdir())


def resolve_screenplay_cache_root(
    project_root: Path,
    *,
    default_layout_version: int | None = None,
) -> Path:
    declared_root = project_root.expanduser().absolute()
    if not declared_root.is_dir() or declared_root.is_symlink():
        raise ScreenplayStorageLayoutError("项目根不存在、不是目录或属于链接")
    root = declared_root.resolve()
    migration_journal = root / "cache" / _SPEC["migrationJournalFilename"]
    if migration_journal.exists():
        raise ScreenplayStorageLayoutError("剧本存储布局迁移尚未完成")
    versions = SUPPORTED_SCREENPLAY_LAYOUT_VERSIONS
    roots = {version: _layout_root(root, version) for version in versions}
    manifest_versions = [
        version for version in versions if _manifest_version(roots[version], version) is not None
    ]
    if len(manifest_versions) > 1:
        raise ScreenplayStorageLayoutError("项目同时存在多套剧本存储 manifest")
    if manifest_versions:
        return roots[manifest_versions[0]]

    evidence_versions: list[int] = []
    legacy_root = roots[1]
    if legacy_root.exists() and any((legacy_root / name).exists() for name in _SPEC["legacyEvidence"]):
        evidence_versions.append(1)
    if 2 in roots and _has_v2_evidence(roots[2]):
        evidence_versions.append(2)
    if len(evidence_versions) > 1:
        raise ScreenplayStorageLayoutError("项目同时存在多套无 manifest 的剧本存储数据")
    if evidence_versions:
        return roots[evidence_versions[0]]

    selected = default_layout_version or DEFAULT_SCREENPLAY_LAYOUT_VERSION
    return _layout_root(root, selected)


def screenplay_cache_layout_version(project_root: Path, cache_root: Path) -> int:
    root = project_root.expanduser().resolve()
    selected = cache_root.expanduser().resolve()
    for version in SUPPORTED_SCREENPLAY_LAYOUT_VERSIONS:
        if selected == _layout_root(root, version):
            return version
    raise ScreenplayStorageLayoutError("剧本存储根不属于任何受支持的布局")
