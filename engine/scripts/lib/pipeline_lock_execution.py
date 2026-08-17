"""Execution-lease binding and metadata contracts for pipeline locks."""

from __future__ import annotations

import ctypes
import os
import re
import socket
from pathlib import Path
from typing import Callable
from ctypes import wintypes
from datetime import datetime, timezone

from project_storage_layout import screenplay_storage_paths


EXECUTION_LOCK_NAME = ".pipeline.execution.lock"
EXECUTION_PROTECTED_LOCKS = frozenset({".pipeline.lock", ".pipeline.operation.lock"})
LOCK_METADATA_RESERVED_FIELDS = frozenset({
    "protocolVersion", "kind", "key", "leaseMode", "token", "createdAt", "updatedAt",
    "processId", "processStartTime", "host", "executionId",
})
API_BATCH_ADOPT_FIELDS = (
    "kind", "key", "operation", "inputFingerprint", "targetKey", "token",
)
API_BATCH_LOCK_IDENTITIES = {
    "generate": ("api_batch", "generate"),
    "directory_redraw": ("directory_redraw", "directory_redraw"),
}
_EXECUTION_ID_PATTERN = re.compile(r"execution-[a-f0-9]{32}")


class ProtocolError(Exception):
    pass


def _now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _parse_time(value: object) -> datetime | None:
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        text = value.strip()
        if text.endswith("Z"):
            text = f"{text[:-1]}+00:00"
        parsed = datetime.fromisoformat(text)
        return parsed if parsed.tzinfo is not None else None
    except ValueError:
        return None


def _windows_process_state(process_id: int) -> tuple[str, str | None]:
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
    kernel32.GetExitCodeProcess.restype = wintypes.BOOL
    kernel32.GetProcessTimes.argtypes = [
        wintypes.HANDLE,
        ctypes.POINTER(wintypes.FILETIME),
        ctypes.POINTER(wintypes.FILETIME),
        ctypes.POINTER(wintypes.FILETIME),
        ctypes.POINTER(wintypes.FILETIME),
    ]
    kernel32.GetProcessTimes.restype = wintypes.BOOL
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL
    handle = kernel32.OpenProcess(0x1000, False, process_id)
    if not handle:
        return ("dead", None) if ctypes.get_last_error() == 87 else ("unknown", None)
    try:
        exit_code = wintypes.DWORD()
        if not kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
            return "unknown", None
        if exit_code.value != 259:
            return "dead", None
        creation = wintypes.FILETIME()
        exit_time = wintypes.FILETIME()
        kernel_time = wintypes.FILETIME()
        user_time = wintypes.FILETIME()
        if not kernel32.GetProcessTimes(
            handle,
            ctypes.byref(creation),
            ctypes.byref(exit_time),
            ctypes.byref(kernel_time),
            ctypes.byref(user_time),
        ):
            return "unknown", None
        creation_ticks = (creation.dwHighDateTime << 32) | creation.dwLowDateTime
        started = datetime.fromtimestamp(
            (creation_ticks - 116444736000000000) / 10_000_000,
            timezone.utc,
        )
        return "alive", started.isoformat().replace("+00:00", "Z")
    finally:
        kernel32.CloseHandle(handle)


def _process_state(process_id: int) -> tuple[str, str | None]:
    if os.name == "nt":
        return _windows_process_state(process_id)
    try:
        os.kill(process_id, 0)
    except ProcessLookupError:
        return "dead", None
    except (PermissionError, OSError):
        return "unknown", None
    return "alive", None


def _current_process_start_time() -> str:
    state, started = _process_state(os.getpid())
    return started if state == "alive" and started else _now()


CURRENT_PROCESS_START_TIME = _current_process_start_time()
CURRENT_HOST = socket.gethostname()


def process_metadata() -> dict[str, object]:
    return {
        "processId": os.getpid(),
        "processStartTime": CURRENT_PROCESS_START_TIME,
        "host": CURRENT_HOST,
    }


def classify_owner(record: object, *, transient_required: bool = True) -> str:
    if not isinstance(record, dict):
        return "unknown"
    if record.get("protocolVersion") != 2:
        return "unknown"
    if transient_required and record.get("leaseMode") != "transient":
        return "unknown"
    if record.get("host", "").casefold() != CURRENT_HOST.casefold():
        return "unknown"
    process_id = record.get("processId")
    expected_start = _parse_time(record.get("processStartTime"))
    if type(process_id) is not int or process_id < 1 or expected_start is None:
        return "unknown"
    state, actual_start_text = _process_state(process_id)
    if state != "alive":
        return state
    actual_start = _parse_time(actual_start_text)
    if actual_start is None:
        return "alive" if process_id == os.getpid() else "unknown"
    return (
        "alive"
        if abs((actual_start - expected_start).total_seconds()) <= 5
        else "identity_mismatch"
    )


def validated_lock_metadata(metadata: object) -> dict[str, object]:
    if metadata is None:
        return {}
    if not isinstance(metadata, dict) or any(not isinstance(key, str) for key in metadata):
        raise ProtocolError("流水线锁 metadata 必须是字符串键对象")
    reserved = sorted(LOCK_METADATA_RESERVED_FIELDS.intersection(metadata))
    if reserved:
        raise ProtocolError(f"流水线锁 metadata 不得覆盖协议字段：{', '.join(reserved)}")
    return dict(metadata)


def read_execution_binding(
    cache_dir: Path,
    lock_name: str,
    *,
    read_json: Callable[[Path], object],
    protocol_version: int,
) -> tuple[dict[str, object] | None, str | None]:
    if Path(lock_name).name not in EXECUTION_PROTECTED_LOCKS:
        return None, None
    execution_path = screenplay_storage_paths(cache_dir).execution_lock
    if not execution_path.is_file():
        return None, None
    execution_lock = read_json(execution_path)
    execution_id = os.environ.get("KA_PROJECT_EXECUTION_ID", "")
    if (
        not isinstance(execution_lock, dict)
        or execution_lock.get("protocolVersion") != protocol_version
        or execution_lock.get("kind") != "project_execution"
        or execution_lock.get("executionVersion") != 1
        or not _EXECUTION_ID_PATTERN.fullmatch(execution_id)
        or execution_lock.get("executionId") != execution_id
        or execution_lock.get("key") != execution_id
    ):
        owner = (
            f"{execution_lock.get('kind', 'unknown')}:{execution_lock.get('key', 'unknown')}"
            if isinstance(execution_lock, dict)
            else "unknown:unknown"
        )
        raise ProtocolError(f"项目执行租约不匹配：{owner}")
    return execution_lock, execution_id


def require_current_execution(
    current: dict[str, object],
    execution_id: str | None,
) -> None:
    current_execution_id = current.get("executionId")
    if (
        (execution_id is None and current_execution_id is not None)
        or (execution_id is not None and current_execution_id != execution_id)
    ):
        raise ProtocolError(
            f"流水线锁不属于当前项目执行：{current.get('kind', 'unknown')}:{current.get('key', 'unknown')}"
        )


def require_expected_lock(
    current: object,
    expected: object,
    *,
    protocol_version: int,
) -> dict[str, object]:
    if (
        not isinstance(current, dict)
        or current.get("protocolVersion") != protocol_version
        or not isinstance(current.get("kind"), str)
        or not current["kind"].strip()
        or not isinstance(current.get("key"), str)
        or not current["key"].strip()
        or current.get("leaseMode") not in {"durable", "transient"}
    ):
        raise ProtocolError("流水线锁结构无效，禁止更新")
    if not isinstance(expected, dict):
        raise ProtocolError("流水线锁 CAS 期望必须是对象")
    token = expected.get("token")
    if not isinstance(token, str) or not token.strip():
        raise ProtocolError("流水线锁缺少 CAS 令牌")
    if any(current.get(field) != value for field, value in expected.items()):
        raise ProtocolError(
            f"流水线锁已变化：{current.get('kind', 'unknown')}:{current.get('key', 'unknown')}"
        )
    return current


def rotated_lock(
    current: dict[str, object],
    metadata: dict[str, object],
    *,
    execution_id: str | None,
    now: str,
    token: str,
    process_metadata: dict[str, object],
) -> dict[str, object]:
    rotated = {**current, **metadata}
    rotated.update({
        "protocolVersion": current["protocolVersion"],
        "kind": current["kind"],
        "key": current["key"],
        "leaseMode": current["leaseMode"],
        "token": token,
        "createdAt": current.get("createdAt") or now,
        "updatedAt": now,
        **process_metadata,
    })
    if execution_id is not None:
        rotated["executionId"] = execution_id
    return rotated


def require_api_batch_adoption(
    current: dict[str, object],
    expected: dict[str, object],
    metadata: dict[str, object],
    execution_lock: dict[str, object] | None,
    execution_id: str | None,
) -> None:
    operation = current.get("operation")
    identity = API_BATCH_LOCK_IDENTITIES.get(operation) if isinstance(operation, str) else None
    if (
        identity is None
        or current.get("protocolVersion") != 2
        or current.get("leaseMode") != "durable"
        or current.get("kind") != "image_generation_batch"
        or current.get("key") != identity[0]
    ):
        raise ProtocolError("当前项目执行租约无权接管 API 批次锁")
    if execution_lock is None:
        if execution_id is not None or current.get("executionId") is not None:
            raise ProtocolError("已绑定执行会话的 API 批次锁禁止 legacy 接管")
    elif (
        execution_id is None
        or execution_lock.get("owner") != "server-operation"
        or execution_lock.get("phase") != "generation"
        or execution_lock.get("action") != f"desktop-api-batch:{identity[1]}"
    ):
        raise ProtocolError("当前项目执行租约无权接管 API 批次锁")
    if any(field not in expected or current.get(field) != expected.get(field)
           for field in API_BATCH_ADOPT_FIELDS):
        raise ProtocolError("API 批次锁恢复身份不匹配")
    if not isinstance(expected.get("token"), str) or not expected["token"].strip():
        raise ProtocolError("API 批次锁恢复令牌无效")
    for field in ("operation", "inputFingerprint", "targetKey"):
        if field in metadata and metadata[field] != current.get(field):
            raise ProtocolError(f"API 批次恢复不得改变 {field}")
