"""Bounded release and same-process recovery for the transaction mutex."""

from __future__ import annotations

import os
import time
from pathlib import Path

from pipeline_lock_protocol import (
    ProtocolError,
    _PipelineLockedError,
    _lock_path,
    _now,
    acquire_pipeline_lock,
    read_json,
    release_pipeline_lock,
)


TRANSACTION_GUARD_LOCK_NAME = ".pipeline.transaction.lock"
_LOCK_MUTATION_GUARD_NAME = ".pipeline.mutation.lock"
_GUARD_RELEASE_PENDING = "PIPELINE_TRANSACTION_GUARD_RELEASE_PENDING"
_WAIT_SECONDS = 0.01
_ACQUIRE_TIMEOUT_SECONDS = 5.0
_RELEASE_ATTEMPTS = 3
_PENDING_RELEASES: dict[str, dict[str, object]] = {}


def _key(cache_dir: Path) -> str:
    return os.path.normcase(str(_lock_path(cache_dir, TRANSACTION_GUARD_LOCK_NAME).resolve()))


def _capture_mutation_lock(cache_dir: Path, guard: dict[str, object]) -> None:
    if str(guard.get("mutationToken", "")).strip():
        return
    mutation_path = _lock_path(cache_dir, _LOCK_MUTATION_GUARD_NAME)
    if not mutation_path.exists():
        return
    mutation = read_json(mutation_path)
    if isinstance(mutation, dict) and (
        mutation.get("kind") == "lock_mutation"
        and mutation.get("key") == TRANSACTION_GUARD_LOCK_NAME
        and mutation.get("leaseMode") == "transient"
        and mutation.get("processId") == os.getpid()
        and mutation.get("host") == guard.get("host")
        and mutation.get("processStartTime") == guard.get("processStartTime")
        and str(mutation.get("token", "")).strip()
    ):
        guard["mutationToken"] = mutation["token"]


def _clean_captured_mutation_lock(cache_dir: Path, guard: dict[str, object]) -> None:
    token = str(guard.get("mutationToken", "")).strip()
    if not token:
        return
    mutation_path = _lock_path(cache_dir, _LOCK_MUTATION_GUARD_NAME)
    if not mutation_path.exists():
        guard.pop("mutationToken", None)
        return
    current = read_json(mutation_path)
    if not isinstance(current, dict) or current.get("token") != token:
        raise ProtocolError("流水线锁变更守卫在保留清理前已被替换")
    mutation_path.unlink(missing_ok=True)
    guard.pop("mutationToken", None)


def release_with_retry(
    cache_dir: Path, guard: dict[str, object]
) -> tuple[bool, Exception | None, int]:
    guard_path = _lock_path(cache_dir, TRANSACTION_GUARD_LOCK_NAME)
    last_error: Exception | None = None
    for attempt in range(1, _RELEASE_ATTEMPTS + 1):
        try:
            _clean_captured_mutation_lock(cache_dir, guard)
            if not guard_path.exists():
                return True, None, attempt - 1
            release_pipeline_lock(cache_dir, guard, lock_name=TRANSACTION_GUARD_LOCK_NAME)
            return True, None, attempt
        except Exception as exc:
            last_error = exc
            try:
                _capture_mutation_lock(cache_dir, guard)
                _clean_captured_mutation_lock(cache_dir, guard)
                if not guard_path.exists():
                    return True, None, attempt
            except Exception as probe_error:
                last_error = probe_error
            if attempt < _RELEASE_ATTEMPTS:
                time.sleep(_WAIT_SECONDS)
    return False, last_error, _RELEASE_ATTEMPTS


def _retain(
    cache_dir: Path,
    guard: dict[str, object],
    error: Exception | None,
    attempts: int,
) -> dict[str, object]:
    key = _key(cache_dir)
    previous = _PENDING_RELEASES.get(key)
    previous_evidence = previous.get("evidence") if isinstance(previous, dict) else None
    now = _now()
    evidence: dict[str, object] = {
        "code": _GUARD_RELEASE_PENDING,
        "guardName": TRANSACTION_GUARD_LOCK_NAME,
        "attempts": int(previous_evidence.get("attempts", 0)) + attempts
        if isinstance(previous_evidence, dict)
        else attempts,
        "firstFailedAt": previous_evidence.get("firstFailedAt", now)
        if isinstance(previous_evidence, dict)
        else now,
        "lastFailedAt": now,
        "processId": os.getpid(),
        "causeType": type(error).__name__ if error is not None else None,
    }
    _PENDING_RELEASES[key] = {
        "guard": guard,
        "evidence": evidence,
    }
    return dict(evidence)


def release_evidence(cache_dir: Path) -> dict[str, object] | None:
    pending = _PENDING_RELEASES.get(_key(cache_dir))
    evidence = pending.get("evidence") if isinstance(pending, dict) else None
    return dict(evidence) if isinstance(evidence, dict) else None


def _retry_pending(cache_dir: Path) -> None:
    key = _key(cache_dir)
    pending = _PENDING_RELEASES.get(key)
    if not isinstance(pending, dict) or not isinstance(pending.get("guard"), dict):
        return
    released, error, attempts = release_with_retry(cache_dir, pending["guard"])
    if released:
        if _PENDING_RELEASES.get(key) is pending:
            _PENDING_RELEASES.pop(key, None)
        return
    evidence = _retain(cache_dir, pending["guard"], error, attempts)
    failure = ProtocolError(
        "上一次事务守卫释放仍然失败；已保留脱敏失败证据，禁止继续等待或覆盖"
    )
    failure.code = _GUARD_RELEASE_PENDING
    failure.guard_release_evidence = evidence
    raise failure


def acquire(cache_dir: Path) -> dict[str, object]:
    _retry_pending(cache_dir)
    deadline = time.monotonic() + _ACQUIRE_TIMEOUT_SECONDS
    last_error: ProtocolError | None = None
    while time.monotonic() <= deadline:
        try:
            return acquire_pipeline_lock(
                cache_dir,
                "pipeline_transaction",
                "cache_transaction",
                lease_mode="transient",
                lock_name=TRANSACTION_GUARD_LOCK_NAME,
            )
        except _PipelineLockedError as exc:
            last_error = exc
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        time.sleep(min(_WAIT_SECONDS, remaining))
    if last_error is not None:
        raise last_error
    raise ProtocolError("事务互斥守卫获取超时")


def finish(cache_dir: Path, guard: dict[str, object]) -> dict[str, object] | None:
    released, error, attempts = release_with_retry(cache_dir, guard)
    if released:
        _PENDING_RELEASES.pop(_key(cache_dir), None)
        return None
    return _retain(cache_dir, guard, error, attempts)


def release_error(evidence: dict[str, object]) -> ProtocolError:
    failure = ProtocolError("事务守卫释放失败；已保留脱敏失败证据")
    failure.code = _GUARD_RELEASE_PENDING
    failure.guard_release_evidence = dict(evidence)
    return failure
