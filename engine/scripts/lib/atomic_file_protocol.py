"""Bounded atomic replacement shared by durable pipeline writers."""

from __future__ import annotations

import errno
import os
import shutil
import time
from collections.abc import Callable
from typing import TypeAlias


PathValue: TypeAlias = str | bytes | os.PathLike[str] | os.PathLike[bytes]
ReplaceOperation: TypeAlias = Callable[[PathValue, PathValue], object]
DelayOperation: TypeAlias = Callable[[float], object]

ATOMIC_REPLACE_MAX_RETRIES = 20 if os.name == "nt" else 8
ATOMIC_REPLACE_BASE_DELAY_SECONDS = 0.025
ATOMIC_REPLACE_MAX_DELAY_SECONDS = 0.5
_RETRYABLE_ERRNOS = frozenset({errno.EACCES, errno.EPERM})
_RETRYABLE_WINDOWS_ERRORS = frozenset({5, 32, 33})


def _is_transient_access_error(error: OSError) -> bool:
    return (
        isinstance(error, PermissionError)
        or error.errno in _RETRYABLE_ERRNOS
        or getattr(error, "winerror", None) in _RETRYABLE_WINDOWS_ERRORS
    )


def replace_with_retry(
    source: PathValue,
    target: PathValue,
    *,
    replace_operation: ReplaceOperation | None = None,
    delay_operation: DelayOperation | None = None,
    max_retries: int = ATOMIC_REPLACE_MAX_RETRIES,
    base_delay_seconds: float = ATOMIC_REPLACE_BASE_DELAY_SECONDS,
    max_delay_seconds: float = ATOMIC_REPLACE_MAX_DELAY_SECONDS,
) -> None:
    """Atomically replace *target*, retrying only transient access failures.

    Windows virus scanners and indexers can briefly hold a newly fsynced file.
    The source stays in the same directory, so every retry retains the original
    atomic-replacement and crash-recovery guarantees.
    """
    if max_retries < 0 or base_delay_seconds < 0 or max_delay_seconds < 0:
        raise ValueError("原子替换重试参数必须为非负数")
    replace = replace_operation or os.replace
    delay = delay_operation or time.sleep
    for retry in range(max_retries + 1):
        try:
            replace(source, target)
            return
        except OSError as error:
            if retry >= max_retries or not _is_transient_access_error(error):
                raise
            delay(min(base_delay_seconds * (2 ** retry), max_delay_seconds))


def publish_file_exclusive(
    source: PathValue,
    target: PathValue,
    *,
    platform: str | None = None,
    link_operation: ReplaceOperation | None = None,
) -> None:
    """Publish a prepared file with one-winner semantics.

    POSIX hard links make the prepared bytes visible atomically. Windows uses
    exclusive creation and copying because hard-linked targets can become
    impossible to replace while filesystem filter drivers inspect them.
    """
    active_platform = os.name if platform is None else platform
    if active_platform != "nt":
        (link_operation or os.link)(source, target)
        return

    descriptor: int | None = None
    created = False
    try:
        descriptor = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        created = True
        with open(source, "rb") as source_handle, os.fdopen(descriptor, "wb") as target_handle:
            descriptor = None
            shutil.copyfileobj(source_handle, target_handle, length=1024 * 1024)
            target_handle.flush()
            os.fsync(target_handle.fileno())
    except Exception:
        if descriptor is not None:
            os.close(descriptor)
        if created:
            try:
                os.unlink(target)
            except OSError:
                pass
        raise


__all__ = [
    "ATOMIC_REPLACE_BASE_DELAY_SECONDS",
    "ATOMIC_REPLACE_MAX_DELAY_SECONDS",
    "ATOMIC_REPLACE_MAX_RETRIES",
    "publish_file_exclusive",
    "replace_with_retry",
]
