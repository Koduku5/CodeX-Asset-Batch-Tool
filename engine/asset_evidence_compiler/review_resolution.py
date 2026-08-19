from __future__ import annotations

import hashlib
import json
import os
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .cache_layout import asset_engine_paths
from .formal_publisher import formal_output_paths
from .project_pipeline import republish_review_decisions


class ReviewResolutionError(ValueError):
    pass


def _now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _read(path: Path, label: str) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ReviewResolutionError(f"{label}不可读取：{exc}") from exc


def _sha(value: object) -> str:
    payload = json.dumps(
        value, ensure_ascii=False, sort_keys=True, separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def _atomic_json(path: Path, payload: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(
        prefix=f".{path.name}.", suffix=".tmp", dir=path.parent,
    )
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as handle:
            json.dump(payload, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    except Exception:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass
        raise


def _assert_cas(
    project_root: Path,
    payload: dict[str, object],
    current_source_manifest: list[dict[str, object]],
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    formal = formal_output_paths(project_root)
    progress = _read(formal.reading_progress, "阅读进度")
    if (
        not isinstance(progress, dict)
        or progress.get("status") != "complete"
        or progress.get("sourceManifest") != current_source_manifest
        or progress.get("sourceManifest") != payload.get("expectedSourceManifest")
    ):
        raise ReviewResolutionError("剧本来源或分析状态已经变化，请刷新后重试")
    overview_path = formal.root / "世界观" / "世界观总览.json"
    overview = _read(overview_path, "世界观总览")
    if _sha(overview) != payload.get("expectedWorldOverviewFingerprint"):
        raise ReviewResolutionError("待确认页面依据的世界观总览已经过期，请刷新后重试")
    pending = _read(formal.pending_records, "待确认记录")
    if not isinstance(pending, list):
        raise ReviewResolutionError("待确认记录顶层必须是数组")
    if _sha(pending) != payload.get("expectedDecisionRevision"):
        raise ReviewResolutionError("待确认决定集已经被其他操作修订，请刷新后重试")
    return pending, progress


def _review_items(pending: list[object]) -> list[dict[str, Any]]:
    return [
        item for item in pending
        if isinstance(item, dict) and isinstance(item.get("reviewCase"), dict)
        and not item.get("appliedAt")
    ]


def _find_case(pending: list[object], review_case_id: str) -> dict[str, Any]:
    matches = [
        item for item in _review_items(pending)
        if str(item["reviewCase"].get("reviewCaseId") or "") == review_case_id
    ]
    if len(matches) != 1:
        raise ReviewResolutionError(f"reviewCaseId 无法唯一命中待确认组件：{review_case_id}")
    return matches[0]


def _decision_document(run_id: str, pending: list[object], *, finalized_at: str | None = None) -> dict[str, Any]:
    decisions = [{
        "reviewCaseId": str(item["reviewCase"]["reviewCaseId"]),
        "caseOptionId": str(item["caseOptionId"]),
        "resolvedAt": str(item.get("resolvedAt") or ""),
    } for item in _review_items(pending) if item.get("status") == "resolved" and item.get("caseOptionId")]
    return {
        "schemaVersion": 1,
        "runId": run_id,
        "decisions": decisions,
        "finalizedAt": finalized_at,
    }


def submit_review_decision(
    project_root: str | Path,
    payload: dict[str, object],
    current_source_manifest: list[dict[str, object]],
) -> dict[str, Any]:
    project = Path(project_root).expanduser().resolve()
    engine = asset_engine_paths(project)
    run = _read(engine.run, "新引擎运行清单")
    if not isinstance(run, dict) or not isinstance(run.get("runId"), str):
        raise ReviewResolutionError("新引擎运行清单无效")
    pending, _ = _assert_cas(project, payload, current_source_manifest)
    operation = str(payload.get("operation") or "")
    items = _review_items(pending)
    if not items:
        raise ReviewResolutionError("没有新引擎待确认组件")

    if operation in {"save", "undo"}:
        case_id = str(payload.get("reviewCaseId") or "")
        item = _find_case(pending, case_id)
        for field in ("caseOptionId", "resolution", "resolvedAt"):
            item.pop(field, None)
        item["status"] = "pending"
        if operation == "save":
            option_id = str(payload.get("caseOptionId") or "")
            options = {
                str(option.get("caseOptionId") or ""): option
                for option in item["reviewCase"].get("options", []) if isinstance(option, dict)
            }
            if option_id not in options:
                raise ReviewResolutionError("caseOptionId 不属于已保存案件")
            if option_id == "defer":
                raise ReviewResolutionError("暂不定稿不会保存决定；请关闭窗口后补充证据再处理")
            option = options[option_id]
            item["caseOptionId"] = option_id
            item["resolution"] = str(option.get("resultPreview") or option.get("label") or option_id)
            item["resolvedAt"] = _now()
            item["status"] = "resolved"
        remaining = sum(1 for value in items if value.get("status") != "resolved")
        decision_document = _decision_document(run["runId"], pending)
        # Sidecar is written first.  A crash before the public CAS file changes
        # is harmless because finalization always rebuilds from the public file.
        _atomic_json(engine.review_decisions, decision_document)
        _atomic_json(formal_output_paths(project).pending_records, pending)
        return {
            "finalized": False,
            "operation": operation,
            "reviewCaseId": case_id,
            "remaining": remaining,
            "readyToFinalize": remaining == 0,
            "decisionRevision": _sha(pending),
        }

    if operation != "finalize":
        raise ReviewResolutionError("人工确认操作无效")
    unresolved = [item for item in items if item.get("status") != "resolved"]
    if unresolved:
        raise ReviewResolutionError(f"仍有 {len(unresolved)} 个歧义组件未确认，不能定稿")
    choices = {
        str(item["reviewCase"]["reviewCaseId"]): str(item["caseOptionId"])
        for item in items
    }
    receipt = republish_review_decisions(project, choices)
    finalized_at = _now()
    _atomic_json(engine.review_decisions, _decision_document(
        run["runId"], pending, finalized_at=finalized_at,
    ))
    return {
        **receipt,
        "operation": "finalize",
        "decisionRevision": _sha([]),
    }


__all__ = ["ReviewResolutionError", "submit_review_decision"]
