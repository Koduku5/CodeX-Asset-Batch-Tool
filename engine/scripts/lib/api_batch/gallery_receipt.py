"""Immutable exact-Prompt gallery receipts for normal API generation."""

from __future__ import annotations

import errno
import hashlib
import json
import os
import shutil
import stat as stat_module
import tempfile
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath

from api_batch.image_validation import read_validated_png_snapshot
from project_storage_layout import (
    PROJECT_STORAGE_LAYOUT_VERSION,
    project_owner_path,
    project_storage_layout_version_for_screenplay_root,
)


_SKILL_ROOT = Path(".")
_IMAGE_OUTPUT_ROOT = Path(".")
_DIRECTORY_REDRAW_MODE = False
_SHEET_TO_TYPE = {
    "角色": "characters",
    "生物": "creatures",
    "群演": "extras",
    "场景": "scenes",
    "道具": "props",
}


class GalleryReceiptError(RuntimeError):
    """Raised when an exact gallery receipt cannot be durably installed."""


def configure_gallery_receipts(
    *,
    skill_root: Path,
    image_output_root: Path,
    directory_redraw_mode: bool,
) -> None:
    global _SKILL_ROOT, _IMAGE_OUTPUT_ROOT, _DIRECTORY_REDRAW_MODE
    _SKILL_ROOT = skill_root.resolve()
    _IMAGE_OUTPUT_ROOT = image_output_root.resolve()
    _DIRECTORY_REDRAW_MODE = directory_redraw_mode


def _is_within(path: Path, root: Path) -> bool:
    try:
        return os.path.normcase(os.path.commonpath([str(path), str(root)])) == os.path.normcase(
            str(root)
        )
    except ValueError:
        return False


def _is_link_or_reparse(path: Path) -> bool:
    info = os.lstat(path)
    attributes = int(getattr(info, "st_file_attributes", 0) or 0)
    reparse_flag = int(getattr(stat_module, "FILE_ATTRIBUTE_REPARSE_POINT", 0) or 0)
    return stat_module.S_ISLNK(info.st_mode) or bool(reparse_flag and attributes & reparse_flag)


def _require_plain_directory(path: Path, parent: Path) -> None:
    resolved_parent = parent.resolve()
    if not _is_within(path.resolve(), resolved_parent) or path.resolve() == resolved_parent:
        raise GalleryReceiptError(f"图库收据目录越出项目目录：{path}")
    try:
        if _is_link_or_reparse(path) or not path.is_dir():
            raise GalleryReceiptError(f"图库收据目录不是安全普通目录：{path}")
    except FileNotFoundError:
        try:
            path.mkdir(exist_ok=True)
        except OSError as error:
            raise GalleryReceiptError(f"无法创建图库收据目录：{path}") from error
        if _is_link_or_reparse(path) or not path.is_dir():
            raise GalleryReceiptError(f"图库收据目录创建后不安全：{path}")


def _safe_relative_output(value: object) -> str:
    text = str(value or "").replace("\\", "/")
    pure = PurePosixPath(text)
    if (
        not text
        or pure.is_absolute()
        or str(pure) != text
        or any(part in {"", ".", ".."} or ":" in part for part in pure.parts)
        or tuple(pure.parts[:2]) != ("输出", "资产图")
    ):
        raise GalleryReceiptError(f"图库输出路径无效：{value}")
    return text


def _blob_relative_path(sha256: str) -> str:
    if len(sha256) != 64 or any(char not in "0123456789abcdef" for char in sha256):
        raise GalleryReceiptError("图库 blob sha256 无效")
    prefix = ".ka/state/gallery" if _uses_grouped_layout(_SKILL_ROOT) else "cache/图库"
    return f"{prefix}/blobs/{sha256[:2]}/{sha256}.png"


def _uses_grouped_layout(root: Path) -> bool:
    screenplay_root = root / "cache" / "screenplay"
    return (
        project_storage_layout_version_for_screenplay_root(screenplay_root)
        == PROJECT_STORAGE_LAYOUT_VERSION
    )


def _gallery_directory(root: Path) -> Path:
    return project_owner_path(root, "gallery") if _uses_grouped_layout(root) \
        else root / "cache" / "图库"


def _sha256_text(*parts: str) -> str:
    digest = hashlib.sha256()
    for part in parts:
        digest.update(part.encode("utf-8"))
    return digest.hexdigest()


def _generation_image_id(
    *, asset_key: str, output_sha256: str, generation_identity: str
) -> str:
    identity = str(generation_identity or "").strip()
    if (
        not identity
        or "\0" in identity
        or len(identity.encode("utf-8")) > 4096
    ):
        raise GalleryReceiptError("API 图库回执缺少稳定的远端生成事件身份")
    return "img-" + _sha256_text(
        "gallery-generation-v1",
        chr(0),
        "api",
        chr(0),
        asset_key,
        chr(0),
        output_sha256,
        chr(0),
        identity,
    )


def _created_at(mtime_ns: int) -> str:
    value = datetime.fromtimestamp(mtime_ns / 1_000_000_000, timezone.utc)
    return value.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def make_api_generation_gallery_receipt(
    item: dict,
    output_path: Path,
    generation_identity: str,
) -> dict:
    """Build one server-compatible receipt from a stable installed PNG."""
    if not isinstance(item, dict):
        raise GalleryReceiptError("API 图库收据缺少队列项")
    if str(item.get("operation") or "generate").strip() != "generate":
        raise GalleryReceiptError("只有普通 API generate 可写图库收据")
    asset_type = _SHEET_TO_TYPE.get(str(item.get("sheetName") or "").strip())
    asset_id = str(item.get("assetId") or "").strip()
    asset_name = str(item.get("assetName") or "").strip()
    used_prompt = item.get("prompt")
    input_fingerprint = str(item.get("inputFingerprint") or "").strip().lower()
    output_relative = _safe_relative_output(item.get("outputPath"))
    if not asset_type or not asset_id or not asset_name:
        raise GalleryReceiptError("API 图库收据资产身份无效")
    if not isinstance(used_prompt, str) or not used_prompt.strip() or len(used_prompt) > 120_000:
        raise GalleryReceiptError("API 图库收据 usedPrompt 无效")
    if len(input_fingerprint) != 64 or any(char not in "0123456789abcdef" for char in input_fingerprint):
        raise GalleryReceiptError("API 图库收据 inputFingerprint 无效")

    resolved_output = output_path.resolve()
    expected_output = (_SKILL_ROOT / Path(*PurePosixPath(output_relative).parts)).resolve()
    if os.path.normcase(str(resolved_output)) != os.path.normcase(str(expected_output)):
        raise GalleryReceiptError("API 图库输出与队列 outputPath 不一致")
    if not _is_within(resolved_output, _IMAGE_OUTPUT_ROOT) or resolved_output == _IMAGE_OUTPUT_ROOT:
        raise GalleryReceiptError("API 图库输出越出资产图目录")
    snapshot = read_validated_png_snapshot(resolved_output)
    if snapshot is None:
        raise GalleryReceiptError("API 图库输出不是稳定有效的 PNG")
    asset_key = f"{asset_type}:{asset_id}"
    image_id = _generation_image_id(
        asset_key=asset_key,
        output_sha256=snapshot["sha256"],
        generation_identity=generation_identity,
    )
    return {
        "version": 2,
        "kind": "gallery-image-receipt",
        "imageId": image_id,
        "asset": {
            "key": asset_key,
            "id": asset_id,
            "name": asset_name,
            "type": asset_type,
        },
        "parentImageId": None,
        "origin": {"backend": "api", "kind": "generation"},
        "status": "current",
        "reviewStatus": "current",
        "outputPath": output_relative,
        "blobPath": _blob_relative_path(snapshot["sha256"]),
        "usedPrompt": used_prompt,
        "promptSource": "exact",
        "revisionInstruction": "",
        "inputFingerprint": input_fingerprint,
        "sourceFile": None,
        "file": {
            "sha256": snapshot["sha256"],
            "size": snapshot["size"],
            "width": snapshot["width"],
            "height": snapshot["height"],
        },
        "createdAt": _created_at(snapshot["mtimeNs"]),
    }


def _canonical(value: dict) -> bytes:
    return json.dumps(
        value,
        ensure_ascii=False,
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")


def _read_existing(path: Path) -> dict:
    try:
        if _is_link_or_reparse(path) or not path.is_file():
            raise GalleryReceiptError(f"图库收据不是安全普通文件：{path.name}")
        if path.stat().st_size > 512 * 1024:
            raise GalleryReceiptError(f"图库收据异常过大：{path.name}")
        with path.open(encoding="utf-8") as source:
            value = json.load(source)
    except FileNotFoundError:
        raise
    except GalleryReceiptError:
        raise
    except (OSError, json.JSONDecodeError) as error:
        raise GalleryReceiptError(f"无法读取既有图库收据：{path.name}") from error
    if not isinstance(value, dict):
        raise GalleryReceiptError(f"既有图库收据结构无效：{path.name}")
    return value


def _same_receipt(existing: dict, receipt: dict) -> bool:
    if _canonical(existing) == _canonical(receipt):
        return True
    if existing.get("version") == 2 and receipt.get("version") == 2:
        file_record = receipt.get("file")
        if not isinstance(file_record, dict):
            return False
        digest = str(file_record.get("sha256") or "")
        if len(digest) != 64 or any(char not in "0123456789abcdef" for char in digest):
            return False
        allowed_blob_paths = {
            f"cache/图库/blobs/{digest[:2]}/{digest}.png",
            f"state/gallery/blobs/{digest[:2]}/{digest}.png",
            f".ka/state/gallery/blobs/{digest[:2]}/{digest}.png",
        }
        if (
            existing.get("blobPath") not in allowed_blob_paths
            or receipt.get("blobPath") not in allowed_blob_paths
        ):
            return False
        existing_compatible = dict(existing)
        receipt_compatible = dict(receipt)
        existing_compatible.pop("blobPath", None)
        receipt_compatible.pop("blobPath", None)
        return _canonical(existing_compatible) == _canonical(receipt_compatible)
    if existing.get("version") != 1 or receipt.get("version") != 2:
        return False
    compatible = dict(receipt)
    compatible["version"] = 1
    compatible.pop("blobPath", None)
    return _canonical(existing) == _canonical(compatible)


def _validated_snapshot(path: Path, expected: dict, label: str) -> dict:
    try:
        if _is_link_or_reparse(path) or not path.is_file():
            raise GalleryReceiptError(f"{label}不是安全普通文件")
    except FileNotFoundError as error:
        raise GalleryReceiptError(f"{label}不存在") from error
    snapshot = read_validated_png_snapshot(path)
    if snapshot is None or any(
        snapshot[field] != expected[field]
        for field in ("sha256", "size", "width", "height")
    ):
        raise GalleryReceiptError(f"{label}与图库回执指纹不一致")
    return snapshot


_UNSUPPORTED_DIRECTORY_SYNC_ERRNOS = frozenset({
    errno.EINVAL,
    errno.EPERM,
    errno.EACCES,
    errno.ENOTSUP,
})


def _sync_directory(path: Path) -> None:
    try:
        descriptor = os.open(path, os.O_RDONLY)
    except OSError as error:
        if error.errno in _UNSUPPORTED_DIRECTORY_SYNC_ERRNOS:
            return
        raise
    try:
        os.fsync(descriptor)
    except OSError as error:
        if error.errno not in _UNSUPPORTED_DIRECTORY_SYNC_ERRNOS:
            raise
    finally:
        os.close(descriptor)


def _install_gallery_blob(root: Path, receipt: dict) -> Path:
    expected = receipt.get("file")
    if not isinstance(expected, dict):
        raise GalleryReceiptError("图库回执缺少文件指纹")
    expected_relative = _blob_relative_path(str(expected.get("sha256") or ""))
    if receipt.get("version") == 2 and receipt.get("blobPath") != expected_relative:
        raise GalleryReceiptError("图库 blobPath 与文件指纹不一致")
    gallery_dir = _gallery_directory(root)
    blob_root = gallery_dir / "blobs"
    shard = blob_root / expected["sha256"][:2]
    for directory, parent in (
        (gallery_dir.parent, root),
        (gallery_dir, gallery_dir.parent),
        (blob_root, gallery_dir),
        (shard, blob_root),
    ):
        _require_plain_directory(directory, parent)
    target = shard / f"{expected['sha256']}.png"
    if target.exists():
        _validated_snapshot(target, expected, "图库不可变 blob")
        return target

    output_relative = _safe_relative_output(receipt.get("outputPath"))
    source = (root / Path(*PurePosixPath(output_relative).parts)).resolve()
    if not _is_within(source, _IMAGE_OUTPUT_ROOT) or source == _IMAGE_OUTPUT_ROOT:
        raise GalleryReceiptError("图库交付副本越出资产图目录")
    _validated_snapshot(source, expected, "图库交付副本")

    handle, temporary_name = tempfile.mkstemp(prefix=f".{expected['sha256']}.", suffix=".tmp", dir=shard)
    temporary = Path(temporary_name)
    try:
        with source.open("rb") as input_file, os.fdopen(handle, "wb") as output_file:
            shutil.copyfileobj(input_file, output_file, length=1024 * 1024)
            output_file.flush()
            os.fsync(output_file.fileno())
        _validated_snapshot(temporary, expected, "图库 blob 临时文件")
        try:
            os.link(temporary, target)
        except FileExistsError:
            _validated_snapshot(target, expected, "并发写入的图库 blob")
        _sync_directory(shard)
    except GalleryReceiptError:
        raise
    except OSError as error:
        raise GalleryReceiptError("无法原子安装图库 blob") from error
    finally:
        temporary.unlink(missing_ok=True)
    _validated_snapshot(target, expected, "图库不可变 blob")
    return target


def write_gallery_receipt_immutable(skill_root: Path, receipt: dict) -> dict:
    """Install a receipt once; identical retries reuse it and conflicts fail closed."""
    root = skill_root.resolve()
    gallery_dir = _gallery_directory(root)
    receipt_dir = gallery_dir / "receipts"
    for directory, parent in (
        (gallery_dir.parent, root),
        (gallery_dir, gallery_dir.parent),
        (receipt_dir, gallery_dir),
    ):
        _require_plain_directory(directory, parent)
    _install_gallery_blob(root, receipt)
    image_id = str(receipt.get("imageId") or "")
    if len(image_id) != 68 or not image_id.startswith("img-") or any(
        char not in "0123456789abcdef" for char in image_id[4:]
    ):
        raise GalleryReceiptError("API 图库 imageId 无效")
    target = receipt_dir / f"{image_id}.json"
    try:
        existing = _read_existing(target)
    except FileNotFoundError:
        existing = None
    if existing is not None:
        if not _same_receipt(existing, receipt):
            raise GalleryReceiptError(f"图库收据已存在且内容不同，禁止覆盖：{image_id}")
        try:
            _sync_directory(receipt_dir)
        except OSError as error:
            raise GalleryReceiptError(f"无法持久化图库收据目录：{image_id}") from error
        return {"receipt": existing, "path": target, "reused": True}

    handle, temporary_name = tempfile.mkstemp(
        prefix=f".{image_id}.", suffix=".tmp", dir=receipt_dir
    )
    temporary = Path(temporary_name)
    result = None
    try:
        with os.fdopen(handle, "w", encoding="utf-8", newline="\n") as output:
            json.dump(receipt, output, ensure_ascii=False, indent=2)
            output.write("\n")
            output.flush()
            os.fsync(output.fileno())
        try:
            os.link(temporary, target)
            result = {"receipt": receipt, "path": target, "reused": False}
        except FileExistsError:
            existing = _read_existing(target)
            if not _same_receipt(existing, receipt):
                raise GalleryReceiptError(f"图库收据并发写入内容不同：{image_id}")
            result = {"receipt": existing, "path": target, "reused": True}
    except OSError as error:
        raise GalleryReceiptError(f"无法不可变地写入图库收据：{image_id}") from error
    finally:
        temporary.unlink(missing_ok=True)
    try:
        _sync_directory(receipt_dir)
    except OSError as error:
        raise GalleryReceiptError(f"无法持久化图库收据目录：{image_id}") from error
    return result


def write_api_generation_gallery_receipt(
    item: dict,
    output_path: Path,
    generation_identity: str,
) -> dict | None:
    """Write an exact receipt before progress may transition to completed."""
    if _DIRECTORY_REDRAW_MODE or str(item.get("operation") or "generate").strip() != "generate":
        return None
    receipt = make_api_generation_gallery_receipt(
        item,
        output_path,
        generation_identity,
    )
    return write_gallery_receipt_immutable(_SKILL_ROOT, receipt)
