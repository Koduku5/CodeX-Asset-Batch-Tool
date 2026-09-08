"""Queue path resolution, source freshness, and execution fingerprints."""

from __future__ import annotations

import hashlib
import json
import os
from datetime import datetime
from pathlib import Path

from api_batch.file_runtime import cached_file_sha256, is_within, read_json
from api_batch.image_validation import valid_reference_image
from api_batch.progress_store import clean_text
from api_batch.queue_validation import queue_operation, safe_relative_parts, valid_api_prompt_batch
from project_storage_layout import project_owner_path, screenplay_storage_paths


FORMAL_ELIGIBILITY_PREFIX = "formal:"
ASSET_TABLE_ELIGIBILITY_PREFIX = "asset-table:"


def production_publication_errors(skill_root: Path) -> list[str]:
    root = project_owner_path(skill_root, "screenplay")
    target = root / "production-workbench" / "current.json"
    review_required = ["外部资产表尚未核对锁定，请先进入出图队列检查编辑，保存并锁定后再配置出图。"]
    try:
        storage = screenplay_storage_paths(root)
        registration_path = storage.external_asset_registration
        registration = read_json(registration_path) if registration_path.exists() else None
        if target.is_symlink() or not target.is_file() or target.stat().st_size > 128 * 1024 * 1024:
            if not target.exists() and not target.is_symlink():
                return review_required if registration else []
            return ["制作内容发布记录无效"]
        value = read_json(target)
        if not isinstance(value, dict):
            return ["制作内容发布记录无效"]
        expected_hash = value.pop("hash", None)
        actual_hash = hashlib.sha256(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")).hexdigest()
        if value.get("version") != 1 or expected_hash != actual_hash:
            return ["制作内容发布记录校验失败"]
        lock = value.get("lock")
        if isinstance(lock, dict) and lock.get("state") in {"publishing", "failed"}:
            return ["出图队列的资产表发布尚未完成，请回到检查编辑完成原操作重试。"]
        if registration:
            lock = lock if isinstance(lock, dict) else {}
            snapshot = lock.get("snapshot") or {}
            reviewed = snapshot.get("externalRegistration") or {}
            formal_hash = hashlib.sha256(storage.formal_assets.read_bytes()).hexdigest()
            if (lock.get("state") != "published" or snapshot.get("sourceKind") != "external"
                    or reviewed.get("sha256") != registration.get("sha256")
                    or reviewed.get("registeredAt") != registration.get("registeredAt")
                    or (lock.get("result") or {}).get("formalAssetsSha256") != formal_hash):
                return review_required
        return []
    except (OSError, ValueError, TypeError):
        return ["制作内容发布记录无法读取"]


def external_asset_registration_binding(value) -> dict | None:
    registration = value
    if not isinstance(registration, dict):
        return None
    sha256 = registration.get("sha256")
    if not (
        set(registration) == {
            "version", "source", "filename", "sha256", "registeredAt", "assetCount",
        }
        and registration.get("version") == 1
        and registration.get("source") == "external-workbook"
        and isinstance(registration.get("filename"), str)
        and bool(registration["filename"].strip())
        and isinstance(sha256, str)
        and len(sha256) == 64
        and all(character in "0123456789abcdef" for character in sha256)
        and isinstance(registration.get("registeredAt"), str)
        and bool(registration["registeredAt"].strip())
        and isinstance(registration.get("assetCount"), int)
        and not isinstance(registration["assetCount"], bool)
        and 1 <= registration["assetCount"] <= 50_000
    ):
        return None
    try:
        datetime.fromisoformat(registration["registeredAt"].replace("Z", "+00:00"))
    except ValueError:
        return None
    return dict(registration)


def asset_table_source_binding(value) -> dict | None:
    if not isinstance(value, dict) or set(value) != {
        "version", "source", "filename", "sha256", "importedAt", "assetCount",
    }:
        return None
    if (
        value.get("version") != 1
        or value.get("source") != "selected-asset-workbook"
        or not clean_text(value.get("filename"))
        or not isinstance(value.get("sha256"), str)
        or len(value["sha256"]) != 64
        or any(character not in "0123456789abcdef" for character in value["sha256"])
        or not isinstance(value.get("assetCount"), int)
        or isinstance(value["assetCount"], bool)
        or not 1 <= value["assetCount"] <= 50_000
    ):
        return None
    try:
        datetime.fromisoformat(str(value.get("importedAt", "")).replace("Z", "+00:00"))
    except ValueError:
        return None
    return dict(value)

def resolve_skill_file(relative_path: str, label: str, skill_root: Path) -> Path:
    if not clean_text(relative_path):
        raise ValueError(f"{label} path is empty")
    target = (skill_root / relative_path).resolve()
    try:
        common = Path(os.path.commonpath([str(target), str(skill_root)]))
    except ValueError as error:
        raise ValueError(f"{label} path escapes Skill root: {relative_path}") from error
    if os.path.normcase(str(common)) != os.path.normcase(str(skill_root)):
        raise ValueError(f"{label} path escapes Skill root: {relative_path}")
    return target


def resolve_reference_file(
    relative_path: str,
    *,
    directory_redraw_mode: bool,
    directory_redraw_source_root: Path | None,
    skill_root: Path,
) -> Path:
    if not directory_redraw_mode:
        return resolve_skill_file(relative_path, "reference", skill_root)
    if directory_redraw_source_root is None:
        raise ValueError("directory redraw source root is not configured")
    parts = safe_relative_parts(relative_path, "批量重绘原图路径")
    target = directory_redraw_source_root.joinpath(*parts).resolve()
    if not is_within(target, directory_redraw_source_root):
        raise ValueError(f"reference path escapes configured source root: {relative_path}")
    return target


def file_sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def reference_freshness_errors(
    queue: dict,
    *,
    directory_redraw_mode: bool,
    directory_redraw_source_root: Path | None,
    skill_root: Path,
) -> list[str]:
    if queue_operation(queue) not in {"reference_redraw", "directory_redraw"} and not any(item.get("formalReference") for item in queue.get("items", [])):
        return []
    errors = []
    for item in queue.get("items", []):
        if queue_operation(queue) == "generate" and not item.get("formalReference"):
            continue
        key = clean_text(item.get("key")) or "未知任务"
        references = item.get("references", [])
        snapshots = item.get("referenceSnapshots", [])
        if len(references) != 1 or len(snapshots) != 1:
            errors.append(f"{key} 原图结构无效")
            continue
        snapshot = snapshots[0]
        try:
            reference = resolve_reference_file(
                references[0],
                directory_redraw_mode=directory_redraw_mode,
                directory_redraw_source_root=directory_redraw_source_root,
                skill_root=skill_root,
            )
            stat = reference.stat()
            if not reference.is_file():
                errors.append(f"{key} 原图不是文件")
                continue
            if stat.st_size != snapshot.get("size"):
                errors.append(f"{key} 原图大小已变化")
                continue
            if cached_file_sha256(reference) != snapshot.get("sha256"):
                errors.append(f"{key} 原图内容已变化")
                continue
            if not valid_reference_image(reference):
                errors.append(f"{key} 原图不是支持的有效图片")
        except (OSError, ValueError) as error:
            errors.append(f"{key} 原图无法读取：{error}")
    return errors


def queue_freshness_errors(
    queue: dict,
    *,
    cache_dir: Path,
    directory_redraw_mode: bool,
    directory_redraw_source_root: Path | None,
    directory_redraw_output_root: Path | None,
    skill_root: Path,
    image_sheet_order: tuple[str, ...],
    check_production_source: bool = True,
) -> list[str]:
    reference_errors = reference_freshness_errors(
        queue,
        directory_redraw_mode=directory_redraw_mode,
        directory_redraw_source_root=directory_redraw_source_root,
        skill_root=skill_root,
    )
    if queue_operation(queue) == "directory_redraw":
        if directory_redraw_output_root is None or not directory_redraw_output_root.is_dir():
            reference_errors.append("批量重绘结果目录不存在")
        return list(dict.fromkeys(reference_errors))

    errors = production_publication_errors(skill_root) if check_production_source else []
    if queue.get("registrationPendingBuild") is True:
        errors.append("外部资产表已注册，但尚未重新完成出图配置")
    eligibility = clean_text(queue.get("eligibilityFingerprint"))
    if eligibility.startswith(FORMAL_ELIGIBILITY_PREFIX):
        if check_production_source:
            formal_path = screenplay_storage_paths(cache_dir).formal_assets
            try:
                current = file_sha256(formal_path)
            except OSError:
                errors.append("当前正式资产不存在或无法读取")
            else:
                if eligibility != f"{FORMAL_ELIGIBILITY_PREFIX}{current}":
                    errors.append("当前正式资产已变化，请重新经过 Prompt Studio 生成出图队列")
    elif eligibility.startswith(ASSET_TABLE_ELIGIBILITY_PREFIX):
        binding = asset_table_source_binding(queue.get("assetTableSource"))
        if binding is None:
            errors.append("出图队列的资产表来源绑定无效，请重新根据资产表建立批量队列")
        elif eligibility != f"{ASSET_TABLE_ELIGIBILITY_PREFIX}{binding['sha256']}":
            errors.append("出图队列的资产表来源指纹不一致，请重新根据资产表建立批量队列")
        elif len(queue.get("items", [])) != binding["assetCount"]:
            errors.append("出图队列的资产数量与资产表来源不一致")
    else:
        errors.append("出图队列未绑定正式资产或所选资产表，请重新建立批量队列")

    if check_production_source and eligibility.startswith(FORMAL_ELIGIBILITY_PREFIX):
        storage = screenplay_storage_paths(cache_dir)
        try:
            current_registration = read_json(storage.external_asset_registration)
        except FileNotFoundError:
            current_binding = None
        except (OSError, json.JSONDecodeError):
            errors.append("当前外部资产注册不存在或无法读取")
            current_binding = None
        else:
            current_binding = external_asset_registration_binding(current_registration)
            if current_binding is None:
                errors.append("当前外部资产注册无效")
        queue_has_binding = "assetRegistration" in queue
        queue_binding = external_asset_registration_binding(queue.get("assetRegistration"))
        if queue_has_binding and queue_binding is None:
            errors.append("队列外部资产注册绑定无效")
        if current_binding != queue_binding:
            errors.append("外部资产注册已变化，请重新经过 Prompt Studio 生成出图队列")

    if valid_api_prompt_batch(queue, image_sheet_order):
        resources = queue.get("routingResourceFingerprints")
        if not isinstance(resources, dict) or not resources:
            errors.append("队列缺少路由资源指纹")
        else:
            for relative_path, expected in resources.items():
                try:
                    resource = resolve_skill_file(relative_path, "routing resource", skill_root)
                    if file_sha256(resource) != expected:
                        errors.append(f"出图路由资源已变化：{relative_path}")
                except (OSError, ValueError):
                    errors.append(f"出图路由资源缺失：{relative_path}")

    errors.extend(reference_errors)
    return list(dict.fromkeys(errors))


def api_execution_fingerprint(
    *,
    base_url: str,
    project_id: str,
    model_id: str,
    default_aspect_ratio: str,
    default_image_size: str,
) -> str:
    payload = {
        "baseUrl": base_url,
        "projectId": project_id,
        "modelId": model_id,
        "aspectRatio": default_aspect_ratio,
        "imageSize": default_image_size,
    }
    encoded = json.dumps(payload, ensure_ascii=False, sort_keys=True).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def queue_execution_fingerprint(queue: dict, *, api_fingerprint: str) -> str:
    item_payloads = []
    for item in queue.get("items", []):
        payload = {
            "key": item.get("key"),
            "inputFingerprint": item.get("inputFingerprint"),
            "prompt": item.get("prompt"),
            "outputPath": item.get("outputPath"),
        }
        if "references" in item:
            payload["references"] = item.get("references")
        if "referenceSnapshots" in item:
            payload["referenceSnapshots"] = item.get("referenceSnapshots")
        item_payloads.append(payload)
    payload = {
        "builtAt": queue.get("builtAt"),
        "routingFingerprint": queue.get("routingFingerprint"),
        "eligibilityFingerprint": queue.get("eligibilityFingerprint"),
        "assetRegistration": queue.get("assetRegistration"),
        "assetTableSource": queue.get("assetTableSource"),
        "validationReceipt": queue.get("validationReceipt"),
        "apiExecutionFingerprint": api_fingerprint,
        "items": item_payloads,
    }
    if "operation" in queue:
        payload["operation"] = queue.get("operation")
    if "referenceRedraw" in queue:
        payload["referenceRedraw"] = queue.get("referenceRedraw")
    if queue_operation(queue) == "directory_redraw":
        payload["directoryRedraw"] = {
            field: queue.get(field)
            for field in (
                "batchId",
                "sourceRoot",
                "outputRoot",
                "promptFingerprint",
                "queueFingerprint",
            )
        }
    if isinstance(queue.get("apiPromptBatch"), dict):
        payload["apiPromptBatch"] = queue["apiPromptBatch"]
    encoded = json.dumps(payload, ensure_ascii=False, sort_keys=True).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()
