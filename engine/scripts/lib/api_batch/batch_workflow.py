"""Queue planning and execution workflow for the API image batch entrypoint."""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

from api_batch.batch_execution import canvas_records, execute_jobs
from api_batch.batch_lock import acquire_batch_lock, release_batch_lock, retain_batch_lock
from api_batch.canvas_layout import save_canvas_nodes
from api_batch.file_runtime import read_json, resolve_output, write_json_atomic
from api_batch.image_validation import valid_png
from api_batch.item_runner import (
    current_state_for_item,
    remote_images_for_redownload,
    remote_output_needs_reconciliation,
)
from api_batch.progress_store import ProgressStore, clean_text
from api_batch.queue_runtime import (
    api_execution_fingerprint,
    load_queue,
    queue_freshness_errors,
    queue_operation,
)
from api_batch.remote_client import AuthSession, SubmissionGate, upload_image


@dataclass(frozen=True)
class BatchWorkflowConfig:
    progress_path: Path
    generation_started_path: Path
    progress_version: int
    directory_redraw_mode: bool
    only_key: str
    base_url: str
    project_id: str
    model_id: str
    aspect_ratio: str
    image_size: str
    max_image_attempts: int


@dataclass(frozen=True)
class BatchPlan:
    freshness_errors: list[str]
    resume_runnable: list[tuple[int, dict]]
    new_runnable: list[tuple[int, dict]]
    exit_code: int


def progress_has_remote_tasks(store: ProgressStore | None) -> bool:
    if store is None:
        return False
    items = store.snapshot().get("items", {})
    return any(
        isinstance(state, dict)
        and state.get("backend") == "api"
        and state.get("status") == "generating"
        for state in items.values()
    )


def plan_queue(
    queue: dict,
    store: ProgressStore,
    config: BatchWorkflowConfig,
    *,
    resumed_frozen_run: bool = False,
) -> BatchPlan:
    freshness_errors = queue_freshness_errors(queue, check_production_source=False) if resumed_frozen_run else queue_freshness_errors(queue)
    exit_code = 1 if freshness_errors else 0
    current_execution = api_execution_fingerprint()
    active_api_keys: set[str] = set()
    resume_runnable: list[tuple[int, dict]] = []
    new_runnable: list[tuple[int, dict]] = []
    selected_item_found = not config.only_key

    for index, item in enumerate(queue["items"], start=1):
        selected = not config.only_key or item["key"] == config.only_key
        if selected:
            selected_item_found = True
        state = current_state_for_item(store, item)
        output_path = resolve_output(item["outputPath"])
        saved_execution = clean_text(state.get("executionFingerprint"))
        if (
            state.get("backend") == "api"
            and saved_execution
            and saved_execution != current_execution
        ):
            raise SystemExit(
                f"当前 API 配置与已有任务不一致：{item['key']}；"
                "禁止在同一队列混用服务、项目、模型、比例或尺寸"
            )
        if state.get("status") == "generating" and state.get("backend") == "builtin":
            raise SystemExit(
                f"内置出图任务仍未进入终态：{item['key']}；禁止切换到 API 批量任务"
            )
        if state.get("status") == "generating" and state.get("backend") == "api":
            if not selected:
                raise SystemExit(
                    f"其他 API 任务仍在运行：{item['key']}；单项执行不能忽略远端任务"
                )
            active_api_keys.add(item["key"])
            if clean_text(state.get("projectId")) not in {"", config.project_id}:
                raise SystemExit(f"API 项目已变化，禁止恢复远端任务：{item['key']}")
            if clean_text(state.get("modelId")) not in {"", config.model_id}:
                raise SystemExit(f"API 模型已变化，禁止恢复远端任务：{item['key']}")
            if clean_text(state.get("baseUrl")) not in {"", config.base_url}:
                raise SystemExit(f"API 服务地址已变化，禁止恢复远端任务：{item['key']}")
        if not selected:
            continue
        if freshness_errors and item["key"] not in active_api_keys:
            exit_code = 1
            continue
        if state.get("status") == "completed" and valid_png(output_path):
            continue
        remote_recovery = bool(remote_images_for_redownload(state, output_path))
        remote_reconciliation = remote_output_needs_reconciliation(state, output_path)
        if remote_recovery or remote_reconciliation or (
            state.get("status") == "generating" and state.get("backend") == "api"
        ):
            resume_runnable.append((index, item))
            continue
        if (
            state.get("terminal") is True
            or int(state.get("attempts") or 0) >= config.max_image_attempts
        ):
            exit_code = 1
            continue
        new_runnable.append((index, item))

    if not selected_item_found:
        raise SystemExit(f"出图队列中不存在指定任务：{config.only_key}")
    if freshness_errors and not active_api_keys:
        raise SystemExit(
            "出图队列已失效，请重新建立后再调用 API：" + "；".join(freshness_errors)
        )
    return BatchPlan(freshness_errors, resume_runnable, new_runnable, exit_code)


def upload_references(
    runnable: list[tuple[int, dict]],
    auth: AuthSession,
    store: ProgressStore,
) -> dict[str, str]:
    items = [item for _, item in runnable]
    reference_paths = list(
        dict.fromkeys(path for item in items for path in item.get("references", []))
    )
    uploaded_urls: dict[str, str] = {}
    for item in items:
        saved = current_state_for_item(store, item)
        saved_urls = saved.get("referenceUrls", [])
        local_paths = item.get("references", [])
        if isinstance(saved_urls, list) and len(saved_urls) == len(local_paths):
            for local_path, remote_url in zip(local_paths, saved_urls):
                if clean_text(remote_url):
                    uploaded_urls.setdefault(local_path, remote_url)
    for reference_path in reference_paths:
        if reference_path not in uploaded_urls:
            uploaded_urls[reference_path] = upload_image(auth, reference_path)
    return uploaded_urls


def sync_canvas(
    queue: dict,
    store: ProgressStore,
    auth: AuthSession,
    project_id: str,
) -> tuple[dict[str, int], str]:
    store.set_canvas_status("syncing")
    try:
        saved = save_canvas_nodes(
            auth,
            project_id,
            canvas_records(queue, store.snapshot()),
        )
        store.set_canvas_status("completed", nodes=saved["nodes"], edges=saved["edges"])
        return saved, ""
    except Exception as error:
        message = clean_text(error)
        store.set_canvas_status("failed", error=message, nodes=0, edges=0)
        return {"nodes": 0, "edges": 0}, message


def run_batch(config: BatchWorkflowConfig) -> None:
    queue = load_queue()
    if queue.get("emptyDelivery", {}).get("reason") in ("no_validated_assets", "all_assets_adopted", "independent_derivation_required"):
        freshness_errors = queue_freshness_errors(queue)
        if freshness_errors:
            raise SystemExit(
                "空出图交付已经失效，请重新校验并建立队列：" + "；".join(freshness_errors)
            )
        print(json.dumps({
            "status": "empty_delivery",
            "reason": queue["emptyDelivery"]["reason"],
            "total": 0,
            "remote_requests": 0,
            "canvas_skipped": True,
        }, ensure_ascii=False), flush=True)
        return

    lock = acquire_batch_lock(queue)
    store: ProgressStore | None = None
    exit_code = 0
    try:
        store = ProgressStore(
            queue,
            progress_path=config.progress_path,
            generation_started_path=config.generation_started_path,
            progress_version=config.progress_version,
            directory_redraw_mode=config.directory_redraw_mode,
            read_json=read_json,
            write_json_atomic=write_json_atomic,
            queue_operation=queue_operation,
            base_url=config.base_url,
            project_id=config.project_id,
            model_id=config.model_id,
            aspect_ratio=config.aspect_ratio,
            image_size=config.image_size,
            api_execution_fingerprint=api_execution_fingerprint,
        )
        store.set_batch_configuration(queue)
        # Only a successfully adopted durable lock can continue the original
        # production snapshot after restart. A fresh start still checks formal.
        plan = plan_queue(queue, store, config, resumed_frozen_run=bool(lock.get("resumedAt")))
        exit_code = plan.exit_code
        canvas_skipped = bool(config.only_key) or config.directory_redraw_mode
        auth = (
            AuthSession()
            if plan.resume_runnable or plan.new_runnable or not canvas_skipped
            else None
        )
        # This process already admitted the immutable queue above. Later formal
        # edits belong to the next batch; file references remain integrity checked.
        submission_gate = SubmissionGate(lambda: queue_freshness_errors(queue, check_production_source=False))
        if plan.resume_runnable:
            resume_results, stopped, resume_deferred = execute_jobs(
                plan.resume_runnable, auth, {}, store, submission_gate,
            )
        else:
            resume_results, stopped, resume_deferred = [], False, 0
        if resume_deferred or any(
            result.get("status") != "completed" for result in resume_results
        ):
            exit_code = 1

        new_deferred = 0
        if not stopped and plan.new_runnable:
            uploaded_urls = upload_references(plan.new_runnable, auth, store)
            new_results, stopped, new_deferred = execute_jobs(
                plan.new_runnable, auth, uploaded_urls, store, submission_gate,
            )
            if any(result.get("status") != "completed" for result in new_results):
                exit_code = 1
        elif plan.new_runnable:
            new_deferred = len(plan.new_runnable)
        if new_deferred:
            exit_code = 1
            print(json.dumps({
                "status": "deferred",
                "count": new_deferred,
                "reason": "new submissions stopped after an uncertain or rate-limit response",
            }, ensure_ascii=False), flush=True)

        saved = {"nodes": 0, "edges": 0}
        canvas_error = ""
        if not canvas_skipped:
            saved, canvas_error = sync_canvas(queue, store, auth, config.project_id)
            if canvas_error:
                exit_code = 1
        print(json.dumps({
            "project_url": f"{config.base_url}/canvas/{config.project_id}",
            "saved_nodes": saved["nodes"],
            "saved_edges": saved["edges"],
            "canvas_error": canvas_error,
            "canvas_skipped": canvas_skipped,
            "queue_warnings": plan.freshness_errors,
        }, ensure_ascii=False), flush=True)
    finally:
        if progress_has_remote_tasks(store):
            retain_batch_lock(lock)
        else:
            release_batch_lock(lock)
    if exit_code:
        raise SystemExit(exit_code)
