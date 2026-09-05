"""Resident JSONL transport for the screenplay asset resolver.

The public project-pipeline functions remain the only business implementation.
This module only validates the transport envelope, serializes calls inside one
Python process, and gives the Node coordinator explicit barrier/cancel/shutdown
semantics.  Commits are deliberately synchronous in v1: ``commit_stage_item``
already makes the raw input-bound Agent envelope durable before semantic
validation, and returning ``committed`` avoids acknowledging work that has not
yet crossed the existing database transaction boundary.
"""

from __future__ import annotations

import json
import re
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, TextIO

from . import project_pipeline as _pipeline
from . import rule_snapshot as _rule_snapshot
from .project_compiler import discover_project_sources
from .cache_layout import asset_engine_paths
from .project_pipeline import (
    advance_stage,
    commit_stage_item,
    engine_status,
    list_stage_items,
    materialize_stage,
    prepare_project,
    publish_project,
    read_stage_item,
    read_stage_inputs,
)


PROTOCOL_VERSION = "asset-resolver-v2"
MAX_REQUEST_BYTES = 32 * 1024 * 1024
_SHA256 = re.compile(r"^[a-f0-9]{64}$")
_STAGES = {"observation", "exclusion", "identity", "visual", "narrative", "narrative_context", "production"}
_OPS = {
    "prepare", "status", "list", "inputs", "input", "commit", "barrier",
    "advance", "materialize", "publish", "cancel", "shutdown", "retry-narrative", "narrative-results",
}
_REQUEST_KEYS = {
    "protocolVersion", "requestId", "op", "stage", "itemId",
    "inputSha256", "payload",
}


def _require_string(value: object, label: str, *, maximum: int = 512) -> str:
    if not isinstance(value, str) or not value or len(value) > maximum:
        raise ValueError(f"{label} must be a non-empty string")
    return value


def _validate_request(value: object) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise ValueError("resolver request must be an object")
    unknown = sorted(set(value) - _REQUEST_KEYS)
    if unknown:
        raise ValueError(f"resolver request has unknown fields: {unknown}")
    if value.get("protocolVersion") != PROTOCOL_VERSION:
        raise ValueError("unsupported resolver protocolVersion")
    request_id = _require_string(value.get("requestId"), "requestId", maximum=128)
    op = _require_string(value.get("op"), "op", maximum=32)
    if op not in _OPS:
        raise ValueError(f"unsupported resolver operation: {op}")
    stage = value.get("stage")
    if stage is not None and stage not in _STAGES:
        raise ValueError(f"unsupported resolver stage: {stage}")
    item_id = value.get("itemId")
    if item_id is not None:
        _require_string(item_id, "itemId", maximum=512)
    input_sha = value.get("inputSha256")
    if input_sha is not None and (
        not isinstance(input_sha, str) or _SHA256.fullmatch(input_sha) is None
    ):
        raise ValueError("inputSha256 must be a lowercase SHA-256 digest")
    payload = value.get("payload")
    if payload is not None and not isinstance(payload, dict):
        raise ValueError("payload must be an object or null")
    return {
        "requestId": request_id,
        "op": op,
        "stage": stage,
        "itemId": item_id,
        "inputSha256": input_sha,
        "payload": payload,
    }


def execute_command(
    project_root: str | Path,
    op: str,
    *,
    stage: str | None = None,
    item_id: str | None = None,
    input_sha256: str | None = None,
    payload: dict[str, Any] | None = None,
    skills_root: str | Path | None = None,
    current_opener: _pipeline.CurrentOpener | None = None,
) -> dict[str, Any]:
    """Call the existing resolver core through one transport-neutral adapter."""

    common: dict[str, Any] = {"skills_root": skills_root}
    if current_opener is not None:
        common["current_opener"] = current_opener
    if op == "prepare":
        return prepare_project(project_root, skills_root=skills_root)
    if op == "status":
        return engine_status(project_root, **common)
    if op == "retry-narrative":
        return _pipeline.retry_narrative(project_root, **common)
    if op == "narrative-results":
        return _pipeline.narrative_results(project_root, **common)
    if op == "list":
        if stage is None:
            raise ValueError("list requires stage")
        return list_stage_items(project_root, stage, **common)
    if op == "inputs":
        if stage is None:
            raise ValueError("inputs requires stage")
        return read_stage_inputs(project_root, stage, **common)
    if op == "input":
        if stage is None or item_id is None:
            raise ValueError("input requires stage and itemId")
        return read_stage_item(project_root, stage, item_id, **common)
    if op == "commit":
        if stage is None or item_id is None:
            raise ValueError("commit requires stage and itemId")
        if not isinstance(payload, dict):
            raise ValueError("commit requires an object payload")
        envelope_sha = payload.get("inputSha256")
        if input_sha256 is not None and envelope_sha != input_sha256:
            raise ValueError("request and payload inputSha256 do not match")
        return commit_stage_item(
            project_root, stage, item_id, payload, **common
        )
    if op == "barrier":
        if stage is None:
            raise ValueError("barrier requires stage")
        manifest = list_stage_items(project_root, stage, **common)
        pending = [
            row["itemId"] for row in manifest.get("items", [])
            if row.get("status") == "PENDING"
        ]
        if pending:
            raise ValueError(
                f"Stage {stage} has uncommitted items: {pending[:10]}"
            )
        _, _, current_run, _, store = _pipeline._acquire_current(
            project_root,
            skills_root=skills_root,
            current_opener=current_opener,
        )
        try:
            _pipeline._assert_stage_complete(
                store, str(current_run["runId"]), stage
            )
        finally:
            store.close()
        return {
            "ok": True,
            "runId": manifest.get("runId"),
            "stage": stage,
            "pending": 0,
            "items": len(manifest.get("items", [])),
        }
    if op == "advance":
        if stage is None:
            raise ValueError("advance requires stage")
        return advance_stage(
            project_root,
            stage,
            runtime_identity=payload if stage == "identity" else None,
            **common,
        )
    if op == "materialize":
        if stage is None:
            raise ValueError("materialize requires stage")
        return materialize_stage(project_root, stage, **common)
    if op == "publish":
        if payload is None:
            document: dict[str, Any] = {}
        elif isinstance(payload, dict):
            document = payload
        else:
            raise ValueError("publish requires an object payload")
        if set(document) - {"mode"}:
            raise ValueError("publish payload has unknown fields")
        mode = document.get("mode", "active")
        if mode not in {"active", "shadow"}:
            raise ValueError("publish mode must be active or shadow")
        return publish_project(
            project_root, shadow=mode == "shadow", **common,
        )
    raise ValueError(f"operation is owned by the service lifecycle: {op}")


class _BorrowedEvidenceStore:
    """Delegate a leased store while making per-operation close a no-op."""

    def __init__(self, store: Any) -> None:
        self._store = store

    def __getattr__(self, name: str) -> Any:
        return getattr(self._store, name)

    def close(self) -> None:
        return None


class ResidentPipelineContext:
    """Lease one compiled project and one EvidenceStore for a resolver process.

    Public pipeline functions accept this context's explicit opener. They see a
    borrowed store proxy whose ``close`` is a no-op; the owned connection is
    closed exactly once at shutdown. No module globals or instance methods are
    monkeypatched.
    """

    def __init__(
        self,
        project_root: str | Path,
        skills_root: str | Path | None,
    ) -> None:
        self.project_root = Path(project_root).expanduser().resolve()
        self.skills_root = (
            Path(skills_root).expanduser().resolve()
            if skills_root is not None else None
        )
        self._cached: tuple[Any, ...] | None = None
        self._cheap_guard: tuple[tuple[str, int, int], ...] | None = None

    @staticmethod
    def _file_stamp(path: Path, *, root: Path | None = None) -> tuple[str, int, int]:
        if path.is_symlink() or not path.is_file():
            raise ValueError(f"resident resolver guard path is not an ordinary file: {path}")
        resolved = path.resolve()
        if root is not None and not resolved.is_relative_to(root):
            raise ValueError(f"resident resolver guard path escapes its root: {path}")
        stat = resolved.stat()
        return (str(resolved), int(stat.st_size), int(stat.st_mtime_ns))

    def _rule_guard_paths(self) -> list[Path]:
        root = (
            self.skills_root
            if self.skills_root is not None
            else Path(_rule_snapshot.__file__).resolve().parents[2] / "skills"
        ).resolve()
        registry = root / "registry.json"
        before = self._file_stamp(registry, root=root)
        value = json.loads(registry.read_text(encoding="utf-8"))
        after = self._file_stamp(registry, root=root)
        if before != after:
            raise ValueError("native Skill registry changed during resident guard read")
        records = value.get("skills")
        if not isinstance(records, dict):
            raise ValueError("native Skill registry is malformed")
        paths = [registry]
        definitions = (
            ("ka-episode-asset-analysis", _rule_snapshot._EPISODE_REFERENCES),
            ("ka-world-overview-synthesis", ()),
        )
        for skill_id, reference_names in definitions:
            record = records.get(skill_id)
            if not isinstance(record, dict):
                raise ValueError(f"Missing native Skill registry record: {skill_id}")
            entry_value = record.get("entry")
            if not isinstance(entry_value, str) or not entry_value:
                raise ValueError(f"Unsafe native Skill entry: {skill_id}")
            entry = root / entry_value
            paths.append(entry)
            paths.extend(entry.parent / "references" / name for name in reference_names)
        # Validate every path against the canonical Skill root before returning
        # it to the common stamping pass.
        for path in paths:
            self._file_stamp(path, root=root)
        return paths

    def _capture_guard(self) -> tuple[tuple[str, int, int], ...]:
        _, sources = discover_project_sources(self.project_root)
        paths = [*sources, *self._rule_guard_paths()]
        return tuple(self._file_stamp(path) for path in paths)

    def verify_cheap_guard(self) -> None:
        if self._cached is None or self._cheap_guard is None:
            return
        if self._capture_guard() != self._cheap_guard:
            raise ValueError(
                "Asset engine source/rule path, size or mtime changed during resident run"
            )

    def _same_skills_root(self, value: str | Path | None) -> bool:
        resolved = Path(value).expanduser().resolve() if value is not None else None
        return resolved == self.skills_root

    def open_current(
        self,
        project_root: str | Path,
        *,
        skills_root: str | Path | None = None,
    ) -> tuple[Any, ...]:
        if Path(project_root).expanduser().resolve() != self.project_root:
            raise ValueError("resident resolver project root changed")
        if not self._same_skills_root(skills_root):
            raise ValueError("resident resolver skills root changed")
        if self._cached is None:
            guard_before = self._capture_guard()
            cached = _pipeline._open_current(
                self.project_root, skills_root=self.skills_root,
            )
            guard_after = self._capture_guard()
            if guard_before != guard_after:
                cached[4].close()
                raise ValueError(
                    "Asset engine source/rule path, size or mtime changed while opening"
                )
            self._cached = cached
            self._cheap_guard = guard_after
        return (*self._cached[:4], _BorrowedEvidenceStore(self._cached[4]))

    def verify_fingerprint(self) -> None:
        """Recompile source/rules at a stage barrier and immediately fail stale."""

        if self._cached is None:
            # The first regular command will perform this same full check in
            # the original _open_current and establish the resident lease.
            return
        guard_before = self._capture_guard()
        if self._cheap_guard is not None and guard_before != self._cheap_guard:
            raise ValueError(
                "Asset engine source/rule path, size or mtime changed during resident run"
            )
        compilation = _pipeline.compile_project(self.project_root)
        candidate = _pipeline._run_identity(
            compilation,
            _pipeline.snapshot_rule_sources(self.skills_root),
        )
        guard_after = self._capture_guard()
        if guard_before != guard_after:
            raise ValueError(
                "Asset engine source/rule fingerprint inputs changed during verification"
            )
        stored = _pipeline._safe_json_file(self._cached[3].run)
        cached_run = self._cached[2]
        if (
            stored is None
            or stored.get("runId") != candidate["runId"]
            or cached_run.get("runId") != candidate["runId"]
        ):
            raise ValueError(
                "Asset engine source/rule fingerprint changed during resident run"
            )
        self._cheap_guard = guard_after

    def ensure_fts_current(self) -> int:
        if self._cached is None:
            raise RuntimeError("resident store is unavailable at stage barrier")
        store = self._cached[4]
        applied = int(store.ensure_fts_current())
        authoritative = int(store._authoritative_commit_seq())
        if applied != authoritative:
            raise RuntimeError(
                "SQLite FTS commit sequence does not match authoritative DuckDB"
            )
        return applied

    def timing_target(self) -> tuple[Path, str] | None:
        if self._cached is not None:
            return self._cached[3].timings, str(self._cached[2]["runId"])
        paths = asset_engine_paths(self.project_root)
        if not paths.run.is_file() or paths.run.is_symlink():
            return None
        run = _pipeline._safe_json_file(paths.run)
        if run is None or not isinstance(run.get("runId"), str):
            return None
        return paths.timings, str(run["runId"])

    def reset(self) -> None:
        self.close()
        self._cached = None
        self._cheap_guard = None

    def close(self) -> None:
        if self._cached is None:
            return
        self._cached[4].close()

    def execute(
        self,
        op: str,
        *,
        stage: str | None,
        item_id: str | None,
        input_sha256: str | None,
        payload: dict[str, Any] | None,
    ) -> dict[str, Any]:
        if op == "prepare":
            # Preparation owns database replacement and therefore cannot run
            # while a resident connection is leased.
            self.reset()
            return execute_command(
                self.project_root,
                op,
                stage=stage,
                item_id=item_id,
                input_sha256=input_sha256,
                payload=payload,
                skills_root=self.skills_root,
            )
        if op in {"barrier", "publish"}:
            self.verify_fingerprint()
        else:
            self.verify_cheap_guard()
        result = execute_command(
            self.project_root,
            op,
            stage=stage,
            item_id=item_id,
            input_sha256=input_sha256,
            payload=payload,
            skills_root=self.skills_root,
            current_opener=self.open_current,
        )
        if op == "barrier":
            result = {**result, "ftsCommitSeq": self.ensure_fts_current()}
        return result


@dataclass
class ResolverService:
    project_root: Path
    skills_root: Path | None = None
    cancelled: bool = False
    startup_seconds: float | None = None

    def __post_init__(self) -> None:
        self.context = ResidentPipelineContext(self.project_root, self.skills_root)
        self.request_metrics: dict[str, dict[str, int | float]] = {}

    def _record_request(self, op: str, wall_seconds: float, *, failed: bool) -> None:
        metric = self.request_metrics.setdefault(op, {
            "count": 0, "failed": 0, "wallSeconds": 0.0,
        })
        metric["count"] = int(metric["count"]) + 1
        metric["failed"] = int(metric["failed"]) + int(failed)
        metric["wallSeconds"] = float(metric["wallSeconds"]) + max(0.0, wall_seconds)

    def _persist_metrics(self) -> None:
        target = self.context.timing_target()
        if target is None:
            return
        path, run_id = target
        run = _pipeline._safe_json_file(path.parent.parent / "run.json") or {}
        _pipeline._atomic_json(path, {
            "schemaVersion": 1,
            "protocolVersion": PROTOCOL_VERSION,
            "runId": run_id,
            "observationInputViewVersion": run.get("observationInputViewVersion"),
            "observationWireVersion": run.get("observationWireVersion"),
            "clauseEvidenceVersion": run.get("clauseEvidenceVersion"),
            "semanticSchemaVersion": run.get("semanticSchemaVersion"),
            "semanticResolverVersion": run.get("semanticResolverVersion"),
            "startupSeconds": (
                max(0.0, float(self.startup_seconds))
                if self.startup_seconds is not None else None
            ),
            "requests": {
                op: {
                    "count": int(metric["count"]),
                    "failed": int(metric["failed"]),
                    "wallSeconds": round(float(metric["wallSeconds"]), 6),
                }
                for op, metric in sorted(self.request_metrics.items())
            },
        })

    def dispatch(self, request: dict[str, Any]) -> tuple[str, dict[str, Any]]:
        op = request["op"]
        started = time.perf_counter()
        try:
            if op == "cancel":
                self.cancelled = True
                response = ("completed", {"ok": True, "cancelled": True})
            elif op == "shutdown":
                self.context.close()
                response = ("completed", {"ok": True, "shutdown": True})
            else:
                if self.cancelled and op != "status":
                    raise RuntimeError("resolver has been cancelled")
                result = self.context.execute(
                    op,
                    stage=request["stage"],
                    item_id=request["itemId"],
                    input_sha256=request["inputSha256"],
                    payload=request["payload"],
                )
                response = (
                    "committed" if op == "commit" else "completed", result,
                )
        except Exception:
            self._record_request(
                op, time.perf_counter() - started, failed=True,
            )
            if op in {"barrier", "shutdown"}:
                try:
                    self._persist_metrics()
                except Exception:
                    pass
            raise
        self._record_request(op, time.perf_counter() - started, failed=False)
        if op in {"barrier", "shutdown"}:
            try:
                self._persist_metrics()
            except Exception:
                # Metrics are part of the barrier contract. Record the failed
                # persistence attempt and fail closed instead of claiming the
                # run is fully observable.
                self.request_metrics[op]["failed"] = int(
                    self.request_metrics[op]["failed"]
                ) + 1
                raise
        return response


def _write_json_line(stream: TextIO, value: object) -> None:
    stream.write(json.dumps(value, ensure_ascii=False, separators=(",", ":")))
    stream.write("\n")
    stream.flush()


def serve(
    project_root: str | Path,
    *,
    skills_root: str | Path | None = None,
    input_stream: TextIO | None = None,
    output_stream: TextIO | None = None,
    startup_seconds: float | None = None,
) -> None:
    """Serve newline-delimited requests until an explicit shutdown or EOF."""

    source = input_stream or sys.stdin
    sink = output_stream or sys.stdout
    service = ResolverService(
        Path(project_root).expanduser().resolve(),
        Path(skills_root).expanduser().resolve() if skills_root is not None else None,
        startup_seconds=startup_seconds,
    )
    _write_json_line(sink, {
        "event": "ready",
        "protocolVersion": PROTOCOL_VERSION,
        "commitMode": "synchronous",
        "startupSeconds": startup_seconds,
    })
    try:
        for raw_line in source:
            if len(raw_line.encode("utf-8")) > MAX_REQUEST_BYTES:
                _write_json_line(sink, {
                    "requestId": None,
                    "ok": False,
                    "state": "failed",
                    "error": {"type": "ValueError", "message": "resolver request is too large"},
                })
                continue
            request_id: str | None = None
            op: str | None = None
            try:
                request = _validate_request(json.loads(raw_line))
                request_id = request["requestId"]
                op = request["op"]
                state, result = service.dispatch(request)
                _write_json_line(sink, {
                    "requestId": request_id,
                    "ok": True,
                    "state": state,
                    "result": result,
                    "error": None,
                })
            except Exception as error:  # keep alive for fail-closed recovery
                error_payload: dict[str, Any] = {
                    "type": type(error).__name__,
                    "message": str(error) or type(error).__name__,
                }
                code = getattr(error, "code", None)
                details = getattr(error, "details", None)
                if isinstance(code, str) and code:
                    error_payload["code"] = code
                if isinstance(details, dict):
                    error_payload["details"] = details
                _write_json_line(sink, {
                    "requestId": request_id,
                    "ok": False,
                    "state": "failed",
                    "error": error_payload,
                })
            if op == "shutdown":
                break
    finally:
        service.context.close()
