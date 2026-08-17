"""Versioned ownership manifest for screenplay-bound Cache state."""

from __future__ import annotations

import json
import re
from datetime import datetime
from pathlib import Path

from source_manifest_protocol import UserError
from project_storage_layout import screenplay_storage_paths
from screenplay_storage_layout import SUPPORTED_SCREENPLAY_LAYOUT_VERSIONS


SCREENPLAY_MANIFEST_FILENAME = "screenplay-manifest.json"
SCREENPLAY_MANIFEST_PROTOCOL_VERSION = 1
SCREENPLAY_MANIFEST_OWNER = "screenplay-pipeline"
_MANIFEST_KEYS = {
    "protocolVersion",
    "layoutVersion",
    "owner",
    "sourceManifest",
    "createdAt",
    "updatedAt",
}
_SHA256_RE = re.compile(r"^[a-f0-9]{64}$")


def _valid_timestamp(value: object) -> bool:
    if not isinstance(value, str) or not value.strip():
        return False
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return False
    return parsed.tzinfo is not None


def _valid_source_manifest(value: object) -> bool:
    if not isinstance(value, list) or not value:
        return False
    names: list[str] = []
    for item in value:
        if not isinstance(item, dict) or set(item) != {"name", "size", "sha256"}:
            return False
        if (
            not isinstance(item["name"], str)
            or not item["name"].strip()
            or item["name"] in {".", ".."}
            or "/" in item["name"]
            or "\\" in item["name"]
        ):
            return False
        names.append(item["name"])
        if type(item["size"]) is not int or item["size"] <= 0:
            return False
        if not isinstance(item["sha256"], str) or not _SHA256_RE.fullmatch(item["sha256"]):
            return False
    return len(names) == len(set(names))


def read_screenplay_manifest(
    cache_dir: Path,
    expected_layout_version: int | None = None,
) -> dict[str, object] | None:
    path = screenplay_storage_paths(cache_dir).manifest
    if path.is_symlink():
        raise UserError("剧本 Cache manifest 必须是 Cache 内的普通文件。")
    if not path.exists():
        return None
    if not path.is_file():
        raise UserError("剧本 Cache manifest 必须是 Cache 内的普通文件。")
    try:
        value = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, json.JSONDecodeError) as exc:
        raise UserError(f"剧本 Cache manifest 无法读取：{path}（{exc}）") from None
    if (
        not isinstance(value, dict)
        or set(value) != _MANIFEST_KEYS
        or value.get("protocolVersion") != SCREENPLAY_MANIFEST_PROTOCOL_VERSION
        or value.get("layoutVersion") not in SUPPORTED_SCREENPLAY_LAYOUT_VERSIONS
        or (
            expected_layout_version is not None
            and value.get("layoutVersion") != expected_layout_version
        )
        or value.get("owner") != SCREENPLAY_MANIFEST_OWNER
        or not _valid_source_manifest(value.get("sourceManifest"))
        or not _valid_timestamp(value.get("createdAt"))
        or not _valid_timestamp(value.get("updatedAt"))
    ):
        raise UserError("剧本 Cache manifest 格式或协议无效，禁止继续写入。")
    return value


def make_screenplay_manifest(
    source_manifest: list[dict[str, object]],
    updated_at: str,
    previous: dict[str, object] | None = None,
    *,
    layout_version: int = 1,
) -> dict[str, object]:
    if layout_version not in SUPPORTED_SCREENPLAY_LAYOUT_VERSIONS:
        raise ValueError(f"unsupported screenplay Cache layout: {layout_version}")
    return {
        "protocolVersion": SCREENPLAY_MANIFEST_PROTOCOL_VERSION,
        "layoutVersion": layout_version,
        "owner": SCREENPLAY_MANIFEST_OWNER,
        "sourceManifest": source_manifest,
        "createdAt": previous["createdAt"] if previous else updated_at,
        "updatedAt": updated_at,
    }
