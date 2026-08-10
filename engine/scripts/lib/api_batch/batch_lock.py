"""Durable cross-process locking for API image-generation batches."""

from __future__ import annotations

import os
import time
from pathlib import Path

from api_batch.progress_store import clean_text
from api_batch.queue_runtime import queue_execution_fingerprint, queue_operation
from pipeline_lock_protocol import (
    ProtocolError,
    acquire_pipeline_lock_with_metadata,
    adopt_api_batch_pipeline_lock,
    read_json,
    release_pipeline_lock,
    rotate_pipeline_lock,
)


CACHE_DIR = Path(".")
GUARD_PATH = Path(".")
LOCK_PATH = Path(".")
DIRECTORY_REDRAW_MODE = False
ONLY_KEY = ""
RESUME = False
PROCESS_START_TIME = ""
PROCESS_HOST = ""
BASE_URL = ""
PROJECT_ID = ""
MODEL_ID = ""
DEFAULT_ASPECT_RATIO = ""
DEFAULT_IMAGE_SIZE = ""


def configure_batch_lock(
    *,
    cache_dir: Path,
    guard_path: Path,
    lock_path: Path,
    directory_redraw_mode: bool,
    only_key: str,
    resume: bool,
    process_start_time: str,
    process_host: str,
    base_url: str,
    project_id: str,
    model_id: str,
    default_aspect_ratio: str,
    default_image_size: str,
) -> None:
    """Configure process and queue identity used by the lock receipt."""
    global CACHE_DIR, GUARD_PATH, LOCK_PATH, DIRECTORY_REDRAW_MODE, ONLY_KEY, RESUME
    global PROCESS_START_TIME, PROCESS_HOST, BASE_URL, PROJECT_ID, MODEL_ID
    global DEFAULT_ASPECT_RATIO, DEFAULT_IMAGE_SIZE

    CACHE_DIR = cache_dir
    GUARD_PATH = guard_path
    LOCK_PATH = lock_path
    DIRECTORY_REDRAW_MODE = directory_redraw_mode
    ONLY_KEY = only_key
    RESUME = resume
    PROCESS_START_TIME = process_start_time
    PROCESS_HOST = process_host
    BASE_URL = base_url
    PROJECT_ID = project_id
    MODEL_ID = model_id
    DEFAULT_ASPECT_RATIO = default_aspect_ratio
    DEFAULT_IMAGE_SIZE = default_image_size


class BatchLock:
    def __init__(self, payload: dict, handle):
        self.payload = payload
        self.handle = handle

    def get(self, key: str, default=None):
        return self.payload.get(key, default)









def lock_file_handle(handle) -> None:
    handle.seek(0)
    if os.name == "nt":
        import msvcrt

        msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
    else:
        import fcntl

        fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)


def unlock_file_handle(handle) -> None:
    if handle.closed:
        return
    handle.seek(0)
    if os.name == "nt":
        import msvcrt

        msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
    else:
        import fcntl

        fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


def acquire_guard_handle():
    descriptor = os.open(GUARD_PATH, os.O_RDWR | os.O_CREAT)
    try:
        if os.fstat(descriptor).st_size == 0:
            os.write(descriptor, b"\0")
            os.fsync(descriptor)
        handle = os.fdopen(descriptor, "r+b", buffering=0)
    except Exception:
        os.close(descriptor)
        raise
    try:
        lock_file_handle(handle)
    except OSError as error:
        handle.close()
        raise SystemExit("已有 API 批次或恢复进程持有批次锁，禁止并发运行") from error
    return handle


def _batch_lock_metadata(queue: dict) -> dict[str, object]:
    metadata: dict[str, object] = {
        "inputFingerprint": queue_execution_fingerprint(queue),
        "targetKey": ONLY_KEY,
        "operation": queue_operation(queue),
        "baseUrl": BASE_URL,
        "projectId": PROJECT_ID,
        "modelId": MODEL_ID,
        "aspectRatio": DEFAULT_ASPECT_RATIO,
        "imageSize": DEFAULT_IMAGE_SIZE,
    }
    if DIRECTORY_REDRAW_MODE:
        metadata["batchId"] = clean_text(queue.get("batchId"))
        metadata["queueFingerprint"] = clean_text(queue.get("queueFingerprint"))
    return metadata


def acquire_batch_lock(queue: dict) -> BatchLock:
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    guard = acquire_guard_handle()
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    key = "directory_redraw" if DIRECTORY_REDRAW_MODE else "api_batch"
    metadata = _batch_lock_metadata(queue)
    try:
        existing = read_json(LOCK_PATH) if LOCK_PATH.exists() else None
        if existing is not None:
            kind = existing.get("kind", "unknown") if isinstance(existing, dict) else "unknown"
            existing_key = existing.get("key", "unknown") if isinstance(existing, dict) else "unknown"
            if not RESUME or not isinstance(existing, dict):
                raise SystemExit(f"已有流水线任务占用：{kind}:{existing_key}")
            expected = {
                "kind": "image_generation_batch",
                "key": key,
                "operation": metadata["operation"],
                "inputFingerprint": metadata["inputFingerprint"],
                "targetKey": metadata["targetKey"],
                "token": clean_text(existing.get("token")),
            }
            payload = adopt_api_batch_pipeline_lock(
                CACHE_DIR,
                expected,
                {**metadata, "resumedAt": now},
                lock_name=LOCK_PATH.name,
            )
            return BatchLock(payload, guard)
        payload = acquire_pipeline_lock_with_metadata(
            CACHE_DIR,
            "image_generation_batch",
            key,
            metadata,
            lease_mode="durable",
            lock_name=LOCK_PATH.name,
        )
        return BatchLock(payload, guard)
    except BaseException as error:
        try:
            unlock_file_handle(guard)
        finally:
            guard.close()
        if isinstance(error, ProtocolError):
            raise SystemExit(str(error)) from error
        raise


def release_batch_lock(lock: BatchLock) -> None:
    guard = lock.handle
    try:
        try:
            release_pipeline_lock(CACHE_DIR, lock.payload, lock_name=LOCK_PATH.name)
        except ProtocolError as error:
            raise RuntimeError("流水线锁已被替换，禁止自动删除") from error
    finally:
        try:
            unlock_file_handle(guard)
        finally:
            guard.close()


def retain_batch_lock(lock: BatchLock) -> None:
    guard = lock.handle
    try:
        try:
            lock.payload = rotate_pipeline_lock(
                CACHE_DIR,
                lock.payload,
                lock_name=LOCK_PATH.name,
            )
        except ProtocolError as error:
            raise RuntimeError("流水线锁已被替换，禁止更新远端任务锁") from error
    finally:
        try:
            unlock_file_handle(guard)
        finally:
            guard.close()
