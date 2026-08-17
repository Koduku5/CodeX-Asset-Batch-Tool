"""Crash-recoverable Cache transaction helpers."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import tempfile
import uuid
from pathlib import Path

from atomic_file_protocol import publish_file_exclusive, replace_with_retry
from project_storage_layout import screenplay_storage_paths
from pipeline_lock_protocol import (
    LOCK_PROTOCOL_VERSION,
    ProtocolError,
    _assert_safe_cache_root,
    _classify_owner,
    _inside_cache,
    _is_reparse_point,
    _now,
    _safe_cache_path,
    atomic_write_json,
    process_metadata,
    read_json,
)
from pipeline_transaction_guard import (
    acquire as _acquire_transaction_guard,
    finish as _finish_transaction_guard,
    release_error as _transaction_guard_release_error,
    release_evidence as transaction_guard_release_evidence,
)


TRANSACTION_PROTOCOL_VERSION = 1
_TOKEN_PATTERN = re.compile(r"[a-f0-9]{32}")
_HASH_PATTERN = re.compile(r"[a-f0-9]{64}")
_PHASES = frozenset({"prepared", "committing", "committed", "rolling_back"})


def _journal_path(cache_dir: Path) -> Path:
    return screenplay_storage_paths(cache_dir).transaction_journal


def _stage_root(cache_dir: Path) -> Path:
    return screenplay_storage_paths(cache_dir).transaction_stages


def _stage_root_relative(cache_dir: Path) -> Path:
    return _inside_cache(cache_dir, _stage_root(cache_dir))


def _reserved_target_paths(cache_dir: Path) -> tuple[str, ...]:
    paths = screenplay_storage_paths(cache_dir)
    targets = (paths.transaction_journal, paths.transaction_stages, paths.transaction_guard)
    return tuple(
        _inside_cache(cache_dir, target).as_posix().casefold()
        for target in targets
    )


def _target_overlaps_protocol_state(cache_dir: Path, relative_value: str) -> bool:
    key = relative_value.casefold()
    return any(
        key == reserved or key.startswith(f"{reserved}/")
        for reserved in _reserved_target_paths(cache_dir)
    )


def _sha256_bytes(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def _write_bytes_fsync(path: Path, value: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("wb") as handle:
        handle.write(value)
        handle.flush()
        os.fsync(handle.fileno())


def _publish_json_exclusive(path: Path, value: object) -> None:
    serialized = (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    descriptor, candidate_name = tempfile.mkstemp(
        prefix=f"{path.name}.publish-", suffix=".tmp", dir=path.parent
    )
    candidate = Path(candidate_name)
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(serialized)
            handle.flush()
            os.fsync(handle.fileno())
        try:
            publish_file_exclusive(candidate, path)
        except FileExistsError:
            raise ProtocolError("已有活动事务，禁止覆盖事务日志") from None
    finally:
        candidate.unlink(missing_ok=True)


def _replace_bytes_atomic(target: Path, value: bytes, label: str) -> None:
    descriptor, temp_name = tempfile.mkstemp(
        prefix=f".{target.name}.{label}.", suffix=".tmp", dir=target.parent
    )
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(value)
            handle.flush()
            os.fsync(handle.fileno())
        replace_with_retry(temp_name, target)
    finally:
        try:
            os.unlink(temp_name)
        except OSError:
            pass


def _canonical_relative_parts(value: object, label: str) -> tuple[str, ...]:
    if not isinstance(value, str) or not value.strip() or "\\" in value:
        raise ProtocolError(f"事务日志 {label} 必须是规范的 POSIX 相对路径")
    if value.startswith("/") or re.match(r"^[A-Za-z]:", value):
        raise ProtocolError(f"事务日志 {label} 越出 Cache")
    parts = tuple(value.split("/"))
    if any(not part or part in {".", ".."} for part in parts):
        raise ProtocolError(f"事务日志 {label} 不是规范路径或越出 Cache")
    return parts


def _safe_stage_dir(cache_dir: Path, journal: dict[str, object]) -> Path:
    token = journal.get("token")
    if not isinstance(token, str) or _TOKEN_PATTERN.fullmatch(token) is None:
        raise ProtocolError("事务日志 token 无效")
    expected = (_stage_root_relative(cache_dir) / token).as_posix()
    stage_value = journal.get("stageDir")
    if stage_value != expected:
        raise ProtocolError("事务日志 stageDir 与 token 不一致")
    _canonical_relative_parts(stage_value, "stageDir")
    return _safe_cache_path(cache_dir, stage_value, "stageDir")


def _validate_snapshot(entry: dict[str, object], prefix: str) -> None:
    exists = entry.get(f"{prefix}Exists")
    snapshot = entry.get(prefix)
    fingerprint = entry.get(f"{prefix}Sha256")
    if type(exists) is not bool:
        raise ProtocolError(f"事务条目 {prefix}Exists 无效")
    if exists:
        if (
            not isinstance(snapshot, str)
            or not isinstance(fingerprint, str)
            or _HASH_PATTERN.fullmatch(fingerprint) is None
        ):
            raise ProtocolError(f"事务条目 {prefix} 副本无效")
    elif snapshot is not None or fingerprint is not None:
        raise ProtocolError(f"事务条目不存在的 {prefix} 副本必须使用 null 字段")


def _validate_journal(
    cache_dir: Path, journal: object
) -> list[dict[str, object]]:
    if (
        not isinstance(journal, dict)
        or journal.get("protocolVersion") != TRANSACTION_PROTOCOL_VERSION
        or not isinstance(journal.get("token"), str)
        or _TOKEN_PATTERN.fullmatch(journal["token"]) is None
        or not isinstance(journal.get("kind"), str)
        or not journal["kind"].strip()
        or journal.get("phase") not in _PHASES
        or type(journal.get("appliedCount")) is not int
        or journal["appliedCount"] < 0
        or not isinstance(journal.get("entries"), list)
    ):
        raise ProtocolError("事务日志结构无效，禁止自动处理")
    entries = journal["entries"]
    if journal["appliedCount"] > len(entries):
        raise ProtocolError("事务日志 appliedCount 超出条目范围")
    stage = _safe_stage_dir(cache_dir, journal)
    target_keys: set[str] = set()
    snapshot_keys: set[str] = set()
    validated: list[dict[str, object]] = []
    for raw_entry in entries:
        if not isinstance(raw_entry, dict):
            raise ProtocolError("事务日志条目无效")
        _validate_snapshot(raw_entry, "before")
        _validate_snapshot(raw_entry, "after")
        target_value = raw_entry.get("target")
        target_parts = _canonical_relative_parts(target_value, "target")
        if _target_overlaps_protocol_state(cache_dir, target_value):
            raise ProtocolError(f"事务目标与协议状态重叠：{target_value}")
        target_key = target_value.casefold()
        if target_key in target_keys:
            raise ProtocolError(f"事务包含重复目标：{target_value}")
        target_keys.add(target_key)
        _safe_cache_path(cache_dir, target_value, "target")
        for prefix in ("before", "after"):
            if not raw_entry[f"{prefix}Exists"]:
                continue
            snapshot_value = raw_entry[prefix]
            _canonical_relative_parts(snapshot_value, prefix)
            snapshot_key = snapshot_value.casefold()
            if snapshot_key in snapshot_keys:
                raise ProtocolError("事务日志重复使用副本路径")
            snapshot_keys.add(snapshot_key)
            snapshot_path = _safe_cache_path(cache_dir, snapshot_value, prefix)
            try:
                snapshot_path.relative_to(stage)
            except ValueError:
                raise ProtocolError(f"事务 {prefix} 副本不在本事务暂存目录中") from None
            if snapshot_path.parent != stage:
                raise ProtocolError(f"事务 {prefix} 副本不在本事务暂存目录中")
        validated.append(raw_entry)
    return validated


def _entry_bytes(cache_dir: Path, journal: dict[str, object], entry: dict[str, object], field: str) -> bytes:
    relative = entry.get(field)
    path = _safe_cache_path(cache_dir, relative, field)
    stage = _safe_stage_dir(cache_dir, journal)
    try:
        path.relative_to(stage)
    except ValueError:
        raise ProtocolError(f"事务条目 {field} 不在本事务暂存目录中") from None
    try:
        return path.read_bytes()
    except OSError as exc:
        raise ProtocolError(f"事务暂存文件无法读取：{path}（{exc}）") from None


def _target_matches(cache_dir: Path, entry: dict[str, object], prefix: str) -> bool:
    target = _safe_cache_path(cache_dir, entry.get("target"), "target")
    exists = bool(entry[f"{prefix}Exists"])
    if not exists:
        return not target.exists()
    if not target.is_file():
        return False
    try:
        return _sha256_bytes(target.read_bytes()) == entry[f"{prefix}Sha256"]
    except OSError:
        return False


def _restore_before(cache_dir: Path, journal: dict[str, object]) -> None:
    entries = _validate_journal(cache_dir, journal)
    journal["phase"] = "rolling_back"
    journal["updatedAt"] = _now()
    atomic_write_json(_journal_path(cache_dir), journal)
    for entry in reversed(entries):
        if _target_matches(cache_dir, entry, "before"):
            continue
        if not _target_matches(cache_dir, entry, "after"):
            raise ProtocolError("事务目标在回滚前已处于未知状态，禁止覆盖")
        target = _safe_cache_path(cache_dir, entry["target"], "target")
        target.parent.mkdir(parents=True, exist_ok=True)
        if entry["beforeExists"]:
            data = _entry_bytes(cache_dir, journal, entry, "before")
            if _sha256_bytes(data) != entry["beforeSha256"]:
                raise ProtocolError(f"事务回滚副本指纹不匹配：{target}")
            _replace_bytes_atomic(target, data, "rollback")
        else:
            target.unlink(missing_ok=True)
    if not all(_target_matches(cache_dir, entry, "before") for entry in entries):
        raise ProtocolError("事务回滚后的目标指纹校验失败")


def _assert_targets_match_known_state(cache_dir: Path, entries: list[dict[str, object]]) -> None:
    for entry in entries:
        if not (
            _target_matches(cache_dir, entry, "before")
            or _target_matches(cache_dir, entry, "after")
        ):
            raise ProtocolError("未提交事务的目标已处于未知状态，禁止自动回滚")


def _journal_owned_by_current_process(journal: dict[str, object]) -> bool:
    current = process_metadata()
    journal_host = journal.get("host")
    current_host = current["host"]
    return (
        type(journal.get("processId")) is int
        and journal.get("processId") == current["processId"]
        and journal.get("processStartTime") == current["processStartTime"]
        and isinstance(journal_host, str)
        and isinstance(current_host, str)
        and journal_host.casefold() == current_host.casefold()
    )


def _durable_commit_state(cache_dir: Path, token: str) -> str:
    try:
        persisted = read_json(_journal_path(cache_dir))
    except ProtocolError:
        return "unknown"
    if not (
        isinstance(persisted, dict)
        and persisted.get("protocolVersion") == TRANSACTION_PROTOCOL_VERSION
        and persisted.get("token") == token
    ):
        return "unknown"
    if persisted.get("phase") == "committed":
        return "committed"
    if persisted.get("phase") in {"prepared", "committing", "rolling_back"}:
        return "precommit"
    return "unknown"


def _cleanup_transaction(cache_dir: Path, journal: dict[str, object]) -> None:
    entries = _validate_journal(cache_dir, journal)
    stage = _safe_stage_dir(cache_dir, journal)
    if stage.exists():
        expected_files: set[Path] = set()
        for entry in entries:
            for field in ("before", "after"):
                value = entry.get(field)
                if value is None:
                    continue
                item = _safe_cache_path(cache_dir, value, field)
                try:
                    item.relative_to(stage)
                except ValueError:
                    raise ProtocolError(f"事务条目 {field} 不在本事务暂存目录中") from None
                expected_files.add(item)
        actual_files = set(stage.iterdir())
        if not actual_files.issubset(expected_files) or any(
            _is_reparse_point(item) or not item.is_file() for item in actual_files
        ):
            raise ProtocolError("事务暂存目录含未知内容，禁止递归删除")
        for item in actual_files:
            item.unlink()
        stage.rmdir()
    journal_path = _journal_path(cache_dir)
    if journal_path.exists():
        persisted = read_json(journal_path)
        if not isinstance(persisted, dict) or persisted.get("token") != journal.get("token"):
            raise ProtocolError("事务清理期间日志已被其他事务替换，禁止删除")
        journal_path.unlink()
    stage_root = _stage_root(cache_dir)
    try:
        stage_root.rmdir()
    except OSError:
        pass


def _recover_pending_transaction_unlocked(
    cache_dir: Path, *, allow_current_owner: bool = False
) -> bool:
    journal_path = _journal_path(cache_dir)
    if not journal_path.exists():
        return False
    journal = read_json(journal_path)
    entries = _validate_journal(cache_dir, journal)
    if journal["phase"] == "committed":
        if not all(_target_matches(cache_dir, entry, "after") for entry in entries):
            raise ProtocolError("已提交事务的目标指纹不匹配，禁止自动回滚")
        _cleanup_transaction(cache_dir, journal)
        return True
    owner = {
        **journal,
        "protocolVersion": LOCK_PROTOCOL_VERSION,
        "leaseMode": "transient",
    }
    state = _classify_owner(owner)
    is_recoverable_current_owner = (
        allow_current_owner
        and state == "alive"
        and _journal_owned_by_current_process(journal)
    )
    if state == "alive" and not is_recoverable_current_owner:
        raise ProtocolError(f"事务仍由活动进程持有：{journal.get('kind', 'unknown')}")
    if state not in {"dead", "identity_mismatch"} and not is_recoverable_current_owner:
        raise ProtocolError("无法确认事务进程已退出，禁止自动恢复")
    _assert_targets_match_known_state(cache_dir, entries)
    _restore_before(cache_dir, journal)
    _cleanup_transaction(cache_dir, journal)
    return True


def recover_pending_transaction(cache_dir: Path) -> bool:
    _assert_safe_cache_root(cache_dir)
    guard = _acquire_transaction_guard(cache_dir)
    try:
        return _recover_pending_transaction_unlocked(cache_dir, allow_current_owner=True)
    finally:
        evidence = _finish_transaction_guard(cache_dir, guard)
        if evidence is not None:
            raise _transaction_guard_release_error(evidence)


def _transactional_commit_json_unlocked(
    cache_dir: Path,
    kind: str,
    values: dict[Path, object],
    *,
    delete_paths: tuple[Path, ...] = (),
) -> None:
    _recover_pending_transaction_unlocked(cache_dir, allow_current_owner=True)
    token = uuid.uuid4().hex
    stage_relative = _stage_root_relative(cache_dir) / token
    stage = _safe_cache_path(cache_dir, stage_relative.as_posix(), "stageDir")
    targets: list[tuple[Path, bytes | None]] = [
        (path, (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))
        for path, value in values.items()
    ] + [(path, None) for path in delete_paths]
    relative_targets = [_inside_cache(cache_dir, path) for path, _ in targets]
    if any(
        _target_overlaps_protocol_state(cache_dir, relative.as_posix())
        for relative in relative_targets
    ):
        raise ProtocolError("事务目标与协议状态重叠")
    if len({str(relative).casefold() for relative in relative_targets}) != len(targets):
        raise ProtocolError("事务包含重复目标")
    stage_root = _stage_root(cache_dir)
    if stage_root.exists():
        if not stage_root.is_dir() or _is_reparse_point(stage_root):
            raise ProtocolError("事务暂存根不是安全的普通目录")
        if any(stage_root.iterdir()):
            raise ProtocolError("事务暂存根包含孤立内容")
        stage_root.rmdir()
    entries: list[dict[str, object]] = []
    stage.mkdir(parents=True, exist_ok=False)
    try:
        for index, (target, after_bytes) in enumerate(targets):
            relative_target = _inside_cache(cache_dir, target)
            before_bytes = target.read_bytes() if target.exists() else None
            before_name = f"{index:04d}.before" if before_bytes is not None else None
            after_name = f"{index:04d}.after" if after_bytes is not None else None
            if before_name:
                _write_bytes_fsync(stage / before_name, before_bytes)
            if after_name:
                _write_bytes_fsync(stage / after_name, after_bytes)
            entries.append(
                {
                    "target": relative_target.as_posix(),
                    "beforeExists": before_bytes is not None,
                    "before": (stage_relative / before_name).as_posix() if before_name else None,
                    "beforeSha256": _sha256_bytes(before_bytes) if before_bytes is not None else None,
                    "afterExists": after_bytes is not None,
                    "after": (stage_relative / after_name).as_posix() if after_name else None,
                    "afterSha256": _sha256_bytes(after_bytes) if after_bytes is not None else None,
                }
            )
    except Exception:
        shutil.rmtree(stage, ignore_errors=True)
        raise
    now = _now()
    journal: dict[str, object] = {
        "protocolVersion": TRANSACTION_PROTOCOL_VERSION,
        "token": token,
        "kind": kind,
        "phase": "prepared",
        "createdAt": now,
        "updatedAt": now,
        **process_metadata(),
        "stageDir": stage_relative.as_posix(),
        "appliedCount": 0,
        "entries": entries,
    }
    journal_path = _journal_path(cache_dir)
    try:
        _publish_json_exclusive(journal_path, journal)
    except Exception:
        shutil.rmtree(stage, ignore_errors=True)
        raise
    committed = False
    try:
        journal["phase"] = "committing"
        atomic_write_json(journal_path, journal)
        for index, entry in enumerate(entries):
            target = _safe_cache_path(cache_dir, entry.get("target"), "target")
            target.parent.mkdir(parents=True, exist_ok=True)
            if not _target_matches(cache_dir, entry, "before"):
                raise ProtocolError("事务目标在提交前已发生变化，禁止覆盖")
            if entry["afterExists"]:
                data = _entry_bytes(cache_dir, journal, entry, "after")
                _replace_bytes_atomic(target, data, "commit")
            else:
                target.unlink(missing_ok=True)
            journal["appliedCount"] = index + 1
            journal["updatedAt"] = _now()
            atomic_write_json(journal_path, journal)
        if not all(_target_matches(cache_dir, entry, "after") for entry in entries):
            raise ProtocolError("事务提交后的目标指纹校验失败")
        journal["phase"] = "committed"
        journal["updatedAt"] = _now()
        atomic_write_json(journal_path, journal)
        committed = True
    except Exception:
        durable_state = "committed" if committed else _durable_commit_state(cache_dir, token)
        if durable_state == "committed":
            if not all(_target_matches(cache_dir, entry, "after") for entry in entries):
                raise ProtocolError("已提交事务的目标指纹不匹配，禁止自动回滚") from None
        elif durable_state == "precommit":
            try:
                _assert_targets_match_known_state(cache_dir, entries)
                _restore_before(cache_dir, journal)
                _cleanup_transaction(cache_dir, journal)
            except Exception:
                pass
            raise
        else:
            raise
    try:
        _cleanup_transaction(cache_dir, journal)
    except Exception:
        # The committed journal is the durable success boundary. Cleanup is
        # intentionally best-effort so a retry can safely finish it later.
        pass


def transactional_commit_json(
    cache_dir: Path,
    kind: str,
    values: dict[Path, object],
    *,
    delete_paths: tuple[Path, ...] = (),
) -> None:
    _assert_safe_cache_root(cache_dir)
    guard = _acquire_transaction_guard(cache_dir)
    try:
        _transactional_commit_json_unlocked(
            cache_dir,
            kind,
            values,
            delete_paths=delete_paths,
        )
    except Exception as error:
        evidence = _finish_transaction_guard(cache_dir, guard)
        if evidence is not None:
            error.guard_release_error = _transaction_guard_release_error(evidence)
            error.guard_release_evidence = evidence
        raise
    # The unlocked helper only returns after the durable committed state.
    # Guard release cannot turn a successful registration into a failure;
    # retain the capability for a bounded cleanup attempt before next acquire.
    _finish_transaction_guard(cache_dir, guard)
