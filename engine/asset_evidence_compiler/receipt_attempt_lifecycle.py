"""Durable registration and state transitions for Agent receipt attempts."""

from __future__ import annotations

import json
import os
import re
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any, NoReturn

from jsonschema import ValidationError

from .agent_receipt_errors import AgentReceiptViolation, InvalidAgentReceiptError
from .stage_repository import record_receipt_attempt, value_sha256
from .store import EvidenceStore


_ATTEMPT_GROUP = re.compile(r"^[A-Za-z0-9:_-]{1,128}$")
_SHA256 = re.compile(r"^[a-f0-9]{64}$")


def _atomic_json(path: Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary_name = tempfile.mkstemp(
        prefix=f".{path.name}.", suffix=".tmp", dir=path.parent,
    )
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as handle:
            json.dump(value, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary_name, path)
    except Exception:
        try:
            os.unlink(temporary_name)
        except FileNotFoundError:
            pass
        raise


def _metadata(envelope: dict[str, Any], payload_sha256: str) -> dict[str, Any]:
    raw = envelope.get("attempt")
    if raw is None:
        return {
            "attemptGroupId": f"legacy-{payload_sha256[:24]}",
            "repairOrdinal": 0,
            "parentPayloadSha256": None,
        }
    if not isinstance(raw, dict) or set(raw) != {
        "attemptGroupId", "repairOrdinal", "parentPayloadSha256",
    }:
        raise ValueError("Agent receipt attempt metadata is malformed")
    group_id = raw.get("attemptGroupId")
    ordinal = raw.get("repairOrdinal")
    parent = raw.get("parentPayloadSha256")
    if not isinstance(group_id, str) or _ATTEMPT_GROUP.fullmatch(group_id) is None:
        raise ValueError("Agent receipt attemptGroupId is malformed")
    if not isinstance(ordinal, int) or ordinal not in {0, 1, 2}:
        raise ValueError("Agent receipt repairOrdinal is malformed")
    if ordinal == 0 and parent is not None:
        raise ValueError("Original Agent receipt cannot have a parent payload")
    if ordinal > 0 and (
        not isinstance(parent, str) or _SHA256.fullmatch(parent) is None
    ):
        raise ValueError("Repaired Agent receipt needs a valid parent payload")
    return {
        "attemptGroupId": group_id,
        "repairOrdinal": ordinal,
        "parentPayloadSha256": parent,
    }


@dataclass(slots=True)
class ReceiptAttemptLifecycle:
    store: EvidenceStore
    run_id: str
    stage: str
    item_id: str
    input_sha256: str
    payload_sha256: str
    attempt: dict[str, Any]

    def _record(
        self,
        state: str,
        *,
        violation: AgentReceiptViolation | None = None,
    ) -> None:
        record_receipt_attempt(
            self.store,
            run_id=self.run_id,
            stage=self.stage,
            item_id=self.item_id,
            input_sha256=self.input_sha256,
            payload_sha256=self.payload_sha256,
            attempt_group_id=self.attempt["attemptGroupId"],
            repair_ordinal=self.attempt["repairOrdinal"],
            parent_payload_sha256=self.attempt["parentPayloadSha256"],
            state=state,
            error_code=None if violation is None else violation.reason_code,
            error_path=None if violation is None else violation.path,
            error_message=None if violation is None else violation.message,
        )

    def reject(self, violation: AgentReceiptViolation) -> NoReturn:
        self._record("rejected", violation=violation)
        raise InvalidAgentReceiptError(
            stage=self.stage,
            item_id=self.item_id,
            input_sha256=self.input_sha256,
            payload_sha256=self.payload_sha256,
            violation=violation,
        )

    def accept(self) -> None:
        self._record("accepted")


def begin_receipt_attempt(
    store: EvidenceStore,
    *,
    receipt_directory: Path,
    run_id: str,
    stage: str,
    item: dict[str, Any],
    receipt: dict[str, Any],
    envelope: dict[str, Any],
) -> ReceiptAttemptLifecycle:
    payload_sha256 = value_sha256(receipt)
    attempt = _metadata(envelope, payload_sha256)
    lifecycle = ReceiptAttemptLifecycle(
        store=store,
        run_id=run_id,
        stage=stage,
        item_id=item["itemId"],
        input_sha256=item["inputSha256"],
        payload_sha256=payload_sha256,
        attempt=attempt,
    )
    prior = store.connection.execute(
        "SELECT state, error_code, error_path, error_message, input_sha256, "
        "payload_sha256, parent_payload_sha256 FROM "
        "agent_receipt_attempts WHERE run_id = ? AND stage = ? "
        "AND item_id = ? AND attempt_group_id = ? AND repair_ordinal = ?",
        [run_id, stage, item["itemId"], attempt["attemptGroupId"], attempt["repairOrdinal"]],
    ).fetchone()
    if prior is not None and (
        str(prior[4]) != item["inputSha256"]
        or str(prior[5]) != payload_sha256
        or (None if prior[6] is None else str(prior[6]))
        != attempt["parentPayloadSha256"]
    ):
        raise ValueError("receipt attempt identity changed after registration")
    if prior is not None and str(prior[0]) == "rejected":
        lifecycle.reject(AgentReceiptViolation(
            reason_code=str(prior[1] or "SEMANTIC_VALIDATION_FAILED"),
            path=str(prior[2] or "$"),
            message=str(prior[3] or "Agent 回执此前已被拒绝"),
        ))
    if prior is not None and str(prior[0]) == "accepted":
        return lifecycle
    _atomic_json(
        receipt_directory / f"{item['itemId']}.{payload_sha256}.json",
        {
            "schemaVersion": 2,
            "runId": run_id,
            "stage": stage,
            "itemId": item["itemId"],
            "inputSha256": item["inputSha256"],
            "payloadSha256": payload_sha256,
            **attempt,
            "receipt": receipt,
            "timing": envelope.get("timing")
            if isinstance(envelope.get("timing"), dict) else {},
        },
    )
    lifecycle._record("pending")
    return lifecycle


def schema_violation(error: ValidationError) -> AgentReceiptViolation:
    path = "$"
    for value in error.absolute_path:
        path += f"[{value}]" if isinstance(value, int) else f".{value}"
    return AgentReceiptViolation(
        reason_code="SCHEMA_VALIDATION_FAILED",
        path=path,
        message=f"{path} 不符合回执结构：{error.message}",
    )


def semantic_violation(error: ValueError) -> AgentReceiptViolation:
    if isinstance(error, AgentReceiptViolation):
        return error
    return AgentReceiptViolation(
        reason_code="SEMANTIC_VALIDATION_FAILED",
        path="$",
        message=str(error) or "Agent 回执语义校验失败",
    )


__all__ = [
    "begin_receipt_attempt",
    "schema_violation",
    "semantic_violation",
]
