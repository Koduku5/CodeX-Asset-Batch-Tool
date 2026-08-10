"""Cross-process lock and crash-recoverable Cache transaction helpers."""

from __future__ import annotations

import json
import os
import tempfile
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

from pipeline_lock_execution import (
    EXECUTION_PROTECTED_LOCKS,
    ProtocolError,
    classify_owner as _classify_owner,
    process_metadata,
    read_execution_binding,
    require_api_batch_adoption,
    require_current_execution,
    require_expected_lock,
    rotated_lock,
    validated_lock_metadata,
)


LOCK_PROTOCOL_VERSION = 2
_MUTATION_GUARD_LOCK_NAME = ".pipeline.mutation.lock"
_MUTATION_GUARD_WAIT_SECONDS = 0.01
_MUTATION_GUARD_TIMEOUT_SECONDS = 5.0


class _PipelineLockedError(ProtocolError):
    pass


def _now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _validated_lock_metadata(metadata: object) -> dict[str, object]:
    return validated_lock_metadata(metadata)


def _execution_binding(
    cache_dir: Path,
    lock_name: str,
) -> tuple[dict[str, object] | None, str | None]:
    return read_execution_binding(
        cache_dir,
        lock_name,
        read_json=read_json,
        protocol_version=LOCK_PROTOCOL_VERSION,
    )


def _require_current_execution(
    cache_dir: Path,
    lock_name: str,
    current: dict[str, object],
) -> tuple[dict[str, object] | None, str | None]:
    execution_lock, execution_id = _execution_binding(cache_dir, lock_name)
    if Path(lock_name).name in EXECUTION_PROTECTED_LOCKS:
        require_current_execution(current, execution_id)
    return execution_lock, execution_id


def atomic_write_json(path: Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as handle:
            json.dump(value, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp_name, path)
    except Exception:
        try:
            os.unlink(temp_name)
        except OSError:
            pass
        raise


def _publish_json_exclusive(path: Path, value: object, *, before_publish=None) -> None:
    serialized = f"{json.dumps(value, ensure_ascii=False, indent=2)}\n"
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, candidate_name = tempfile.mkstemp(
        prefix=f"{path.name}.publish-",
        suffix=".tmp",
        dir=path.parent,
    )
    candidate = Path(candidate_name)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(serialized)
            handle.flush()
            os.fsync(handle.fileno())
        if before_publish is not None:
            before_publish(candidate, path)
        os.link(candidate, path)
    finally:
        candidate.unlink(missing_ok=True)


def read_json(path: Path) -> object:
    try:
        return json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ProtocolError(f"协议文件无法读取：{path}（{exc}）") from None


def _inside_cache(cache_dir: Path, target: Path) -> Path:
    cache = cache_dir.resolve()
    resolved = target.resolve(strict=False)
    try:
        return resolved.relative_to(cache)
    except ValueError:
        raise ProtocolError(f"事务目标超出 Cache：{target}") from None


def _is_reparse_point(path: Path) -> bool:
    try:
        stat_result = path.lstat()
    except OSError:
        return False
    return path.is_symlink() or bool(getattr(stat_result, "st_file_attributes", 0) & 0x400)


def _assert_safe_cache_root(cache_dir: Path) -> None:
    if not cache_dir.is_dir() or _is_reparse_point(cache_dir):
        raise ProtocolError(f"Cache 目录不存在、不是文件夹或属于重解析点：{cache_dir}")


def _safe_cache_path(cache_dir: Path, value: object, label: str) -> Path:
    if not isinstance(value, str) or not value.strip():
        raise ProtocolError(f"事务日志缺少 {label}")
    relative = Path(value)
    if relative.is_absolute() or ".." in relative.parts:
        raise ProtocolError(f"事务日志 {label} 越出 Cache")
    _assert_safe_cache_root(cache_dir)
    cache = cache_dir.resolve()
    candidate = cache / relative
    raw_cursor = cache
    for part in relative.parts:
        raw_cursor /= part
        if _is_reparse_point(raw_cursor):
            raise ProtocolError(f"事务日志 {label} 不得经过链接或重解析点：{raw_cursor}")
    resolved_relative = _inside_cache(cache, candidate)
    cursor = cache
    for part in resolved_relative.parts:
        cursor /= part
        if _is_reparse_point(cursor):
            raise ProtocolError(f"事务日志 {label} 不得经过链接或重解析点：{cursor}")
    return cache / resolved_relative



def _acquire_pipeline_lock_uncoordinated(
    cache_dir: Path,
    kind: str,
    key: str,
    *,
    lease_mode: str = "durable",
    lock_name: str = ".pipeline.lock",
    metadata: dict[str, object] | None = None,
) -> dict[str, object]:
    if lease_mode not in {"durable", "transient"}:
        raise ProtocolError(f"未知锁模式：{lease_mode}")
    if cache_dir.exists() and _is_reparse_point(cache_dir):
        raise ProtocolError(f"Cache 目录不能是链接或重解析点：{cache_dir}")
    cache_dir.mkdir(parents=True, exist_ok=True)
    _assert_safe_cache_root(cache_dir)
    lock_path = cache_dir / lock_name
    _, execution_id = _execution_binding(cache_dir, lock_name)
    now = _now()
    lock: dict[str, object] = {
        **(metadata or {}),
        "protocolVersion": LOCK_PROTOCOL_VERSION,
        "kind": kind,
        "key": key,
        "leaseMode": lease_mode,
        "token": uuid.uuid4().hex,
        "createdAt": now,
        "updatedAt": now,
        **process_metadata(),
    }
    if execution_id is not None:
        lock["executionId"] = execution_id
    for attempt in range(2):
        try:
            _publish_json_exclusive(lock_path, lock)
        except FileExistsError:
            existing = read_json(lock_path)
            state = _classify_owner(existing)
            if attempt == 0 and state in {"dead", "identity_mismatch"}:
                if not isinstance(existing, dict) or not str(existing.get("token", "")).strip():
                    raise ProtocolError("流水线锁缺少令牌，禁止自动恢复") from None
                current = read_json(lock_path)
                if not isinstance(current, dict) or current.get("token") != existing.get("token"):
                    raise ProtocolError("流水线锁在恢复期间发生变化，禁止继续") from None
                quarantine = cache_dir / f"{lock_name}.stale.{existing['token']}.{uuid.uuid4().hex}"
                try:
                    os.replace(lock_path, quarantine)
                    quarantine.unlink(missing_ok=True)
                except FileNotFoundError:
                    continue
                except OSError as exc:
                    raise ProtocolError(f"无法隔离陈旧流水线锁：{exc}") from None
                continue
            owner = (
                f"{existing.get('kind', 'unknown')}:{existing.get('key', 'unknown')}"
                if isinstance(existing, dict)
                else "unknown:unknown"
            )
            raise _PipelineLockedError(f"已有流水线任务占用：{owner}") from None
        return lock
    raise ProtocolError("无法取得流水线锁")


def _acquire_mutation_guard(cache_dir: Path, lock_name: str) -> dict[str, object]:
    deadline = time.monotonic() + _MUTATION_GUARD_TIMEOUT_SECONDS
    guard_path = cache_dir / _MUTATION_GUARD_LOCK_NAME
    last_error: ProtocolError | None = None
    while time.monotonic() <= deadline:
        try:
            return _acquire_pipeline_lock_uncoordinated(
                cache_dir,
                "lock_mutation",
                Path(lock_name).name,
                lease_mode="transient",
                lock_name=_MUTATION_GUARD_LOCK_NAME,
            )
        except ProtocolError as exc:
            if not isinstance(exc, _PipelineLockedError) and not guard_path.exists():
                raise
            last_error = exc
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        time.sleep(min(_MUTATION_GUARD_WAIT_SECONDS, remaining))
    if last_error is not None:
        raise last_error
    raise ProtocolError("流水线锁变更守卫获取超时")


@contextmanager
def _lock_mutation(cache_dir: Path, lock_name: str):
    guard = _acquire_mutation_guard(cache_dir, lock_name)
    try:
        yield
    finally:
        _release_pipeline_lock_uncoordinated(
            cache_dir,
            guard,
            lock_name=_MUTATION_GUARD_LOCK_NAME,
        )


def _acquire_pipeline_lock(
    cache_dir: Path,
    kind: str,
    key: str,
    *,
    lease_mode: str = "durable",
    lock_name: str = ".pipeline.lock",
    metadata: object = None,
) -> dict[str, object]:
    if lease_mode not in {"durable", "transient"}:
        raise ProtocolError(f"未知锁模式：{lease_mode}")
    lock_metadata = _validated_lock_metadata(metadata)
    with _lock_mutation(cache_dir, lock_name):
        return _acquire_pipeline_lock_uncoordinated(
            cache_dir,
            kind,
            key,
            lease_mode=lease_mode,
            lock_name=lock_name,
            metadata=lock_metadata,
        )


def acquire_pipeline_lock(
    cache_dir: Path,
    kind: str,
    key: str,
    *,
    lease_mode: str = "durable",
    lock_name: str = ".pipeline.lock",
) -> dict[str, object]:
    return _acquire_pipeline_lock(
        cache_dir,
        kind,
        key,
        lease_mode=lease_mode,
        lock_name=lock_name,
    )


def acquire_pipeline_lock_with_metadata(
    cache_dir: Path,
    kind: str,
    key: str,
    metadata: dict[str, object],
    *,
    lease_mode: str = "durable",
    lock_name: str = ".pipeline.lock",
) -> dict[str, object]:
    return _acquire_pipeline_lock(
        cache_dir,
        kind,
        key,
        lease_mode=lease_mode,
        lock_name=lock_name,
        metadata=metadata,
    )


def require_pipeline_lock(
    cache_dir: Path,
    *,
    kind: str,
    key: str,
    token: str | None = None,
    lock_name: str = ".pipeline.lock",
) -> dict[str, object]:
    _assert_safe_cache_root(cache_dir)
    lock_path = cache_dir / lock_name
    if not lock_path.is_file():
        raise ProtocolError("当前任务未持有流水线锁")
    lock = read_json(lock_path)
    if not isinstance(lock, dict) or lock.get("kind") != kind or lock.get("key") != key:
        owner = (
            f"{lock.get('kind', 'unknown')}:{lock.get('key', 'unknown')}"
            if isinstance(lock, dict)
            else "unknown:unknown"
        )
        raise ProtocolError(f"流水线锁不属于当前任务：{owner}")
    if token is not None and (not token.strip() or lock.get("token") != token):
        raise ProtocolError("流水线锁会话令牌与阅读进度不一致")
    return lock


def _expected_pipeline_lock(
    cache_dir: Path,
    expected: dict[str, object],
    lock_name: str,
) -> dict[str, object]:
    lock_path = cache_dir / lock_name
    if not lock_path.is_file():
        raise ProtocolError("当前任务未持有流水线锁")
    return require_expected_lock(
        read_json(lock_path),
        expected,
        protocol_version=LOCK_PROTOCOL_VERSION,
    )


def _rotate_current_pipeline_lock(
    cache_dir: Path,
    lock_name: str,
    current: dict[str, object],
    metadata: dict[str, object],
    execution_id: str | None,
) -> dict[str, object]:
    rotated = rotated_lock(
        current,
        metadata,
        execution_id=execution_id,
        now=_now(),
        token=uuid.uuid4().hex,
        process_metadata=process_metadata(),
    )
    atomic_write_json(cache_dir / lock_name, rotated)
    return rotated


def rotate_pipeline_lock(
    cache_dir: Path,
    expected: dict[str, object],
    metadata: dict[str, object] | None = None,
    *,
    lock_name: str = ".pipeline.lock",
) -> dict[str, object]:
    lock_metadata = _validated_lock_metadata(metadata)
    _assert_safe_cache_root(cache_dir)
    with _lock_mutation(cache_dir, lock_name):
        current = _expected_pipeline_lock(cache_dir, expected, lock_name)
        if current.get("leaseMode") != "durable":
            raise ProtocolError("只有 durable 流水线锁允许轮换会话令牌")
        _, execution_id = _require_current_execution(cache_dir, lock_name, current)
        return _rotate_current_pipeline_lock(
            cache_dir, lock_name, current, lock_metadata, execution_id,
        )


def adopt_api_batch_pipeline_lock(
    cache_dir: Path,
    expected: dict[str, object],
    metadata: dict[str, object],
    *,
    lock_name: str = ".pipeline.lock",
) -> dict[str, object]:
    lock_metadata = _validated_lock_metadata(metadata)
    _assert_safe_cache_root(cache_dir)
    with _lock_mutation(cache_dir, lock_name):
        current = _expected_pipeline_lock(cache_dir, expected, lock_name)
        execution_lock, execution_id = _execution_binding(cache_dir, lock_name)
        require_api_batch_adoption(
            current, expected, lock_metadata, execution_lock, execution_id,
        )
        return _rotate_current_pipeline_lock(
            cache_dir, lock_name, current, lock_metadata, execution_id,
        )


def _release_pipeline_lock_uncoordinated(
    cache_dir: Path,
    expected: dict[str, object],
    *,
    lock_name: str = ".pipeline.lock",
) -> None:
    token = str(expected.get("token", "")).strip()
    if not token:
        raise ProtocolError("流水线锁缺少释放令牌，禁止自动删除")
    current = require_pipeline_lock(
        cache_dir,
        kind=str(expected.get("kind", "")),
        key=str(expected.get("key", "")),
        token=token,
        lock_name=lock_name,
    )
    _require_current_execution(cache_dir, lock_name, current)
    (cache_dir / lock_name).unlink()


def release_pipeline_lock(
    cache_dir: Path,
    expected: dict[str, object],
    *,
    lock_name: str = ".pipeline.lock",
) -> None:
    token = str(expected.get("token", "")).strip()
    if not token:
        raise ProtocolError("流水线锁缺少释放令牌，禁止自动删除")
    _assert_safe_cache_root(cache_dir)
    with _lock_mutation(cache_dir, lock_name):
        _release_pipeline_lock_uncoordinated(
            cache_dir,
            expected,
            lock_name=lock_name,
        )
