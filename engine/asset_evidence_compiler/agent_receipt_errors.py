"""Typed, transport-safe failures for Agent-owned receipt data."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True, slots=True)
class AgentReceiptViolation(ValueError):
    """A precise violation which can be repaired without changing compiler state."""

    reason_code: str
    path: str
    message: str
    subject_key: str | None = None

    def __str__(self) -> str:
        return self.message


class InvalidAgentReceiptError(ValueError):
    """Attach immutable item identity to an Agent-owned validation failure."""

    code = "INVALID_AGENT_RECEIPT"

    def __init__(
        self,
        *,
        stage: str,
        item_id: str,
        input_sha256: str,
        payload_sha256: str,
        violation: AgentReceiptViolation,
    ) -> None:
        super().__init__(violation.message)
        self.details: dict[str, Any] = {
            "stage": stage,
            "itemId": item_id,
            "inputSha256": input_sha256,
            "payloadSha256": payload_sha256,
            "reasonCode": violation.reason_code,
            "path": violation.path,
            "message": violation.message,
            "subjectKey": violation.subject_key,
            "repairable": True,
        }


__all__ = ["AgentReceiptViolation", "InvalidAgentReceiptError"]
