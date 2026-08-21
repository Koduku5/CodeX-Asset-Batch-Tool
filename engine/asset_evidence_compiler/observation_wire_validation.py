"""Cross-field invariants which JSON Schema cannot express for Wire V3."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from .agent_receipt_errors import AgentReceiptViolation


def validate_deterministic_ledger(ledger: Mapping[str, Any]) -> None:
    """Fail preparation when compiler-owned rows contain dangling subjects."""

    seeds = ledger.get("seeds")
    if not isinstance(seeds, list):
        raise ValueError("deterministic ledger seeds are malformed")
    seed_keys = [
        row.get("key") for row in seeds
        if isinstance(row, Mapping) and isinstance(row.get("key"), str)
        and row.get("key")
    ]
    if len(seed_keys) != len(seeds) or len(set(seed_keys)) != len(seed_keys):
        raise ValueError("deterministic ledger seed keys are malformed or duplicated")
    known = set(seed_keys)
    for index, fact in enumerate(ledger.get("facts") or []):
        subject = fact.get("subjectKey") if isinstance(fact, Mapping) else None
        if not isinstance(subject, str) or subject not in known:
            raise ValueError(
                f"deterministic ledger facts[{index}] references unknown subject: {subject}"
            )
    for index, relation in enumerate(ledger.get("relations") or []):
        if not isinstance(relation, Mapping):
            raise ValueError(f"deterministic ledger relations[{index}] is malformed")
        for field in ("sourceSubjectKey", "targetSubjectKey"):
            subject = relation.get(field)
            if subject not in known:
                raise ValueError(
                    f"deterministic ledger relations[{index}].{field} "
                    f"references unknown subject: {subject}"
                )
    for seed in seeds:
        member = seed.get("memberOfKey")
        if member is not None and member not in known:
            raise ValueError(
                f"deterministic ledger seed {seed['key']} references unknown group: {member}"
            )


def validate_wire_subject_references(
    wire: Mapping[str, Any],
    ledger: Mapping[str, Any],
) -> None:
    """Require every receipt reference to resolve to a seed or declared ``o`` row."""

    known = {
        str(row["key"])
        for row in ledger.get("seeds") or []
        if isinstance(row, Mapping) and isinstance(row.get("key"), str)
    }
    known.update(
        str(row["k"])
        for row in wire.get("o") or []
        if isinstance(row, Mapping) and isinstance(row.get("k"), str)
    )

    def require(value: object, path: str) -> None:
        if value is None or value in known:
            return
        subject = str(value)
        raise AgentReceiptViolation(
            reason_code="UNKNOWN_SUBJECT_REFERENCE",
            path=path,
            subject_key=subject,
            message=f"{path} 引用了未声明主体 {subject}",
        )

    for index, fact in enumerate(wire.get("f") or []):
        require(fact.get("s"), f"f[{index}].s")
    for index, relation in enumerate(wire.get("r") or []):
        require(relation.get("s"), f"r[{index}].s")
        require(relation.get("t"), f"r[{index}].t")
    for index, event in enumerate(wire.get("e") or []):
        require(event.get("s"), f"e[{index}].s")
    for index, assertion in enumerate(wire.get("s") or []):
        group = assertion.get("g")
        if group not in {None, ""}:
            require(group, f"s[{index}].g")


__all__ = ["validate_deterministic_ledger", "validate_wire_subject_references"]
