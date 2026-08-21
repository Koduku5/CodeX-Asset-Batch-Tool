"""Rebuild persisted semantic resolutions from their authoritative assertions."""

from __future__ import annotations

from typing import Any

from .semantic_resolver import resolve_semantic_assertions


def refresh_semantic_resolutions(connection: Any) -> int:
    """Atomically refresh derived rows without replaying Agent receipts."""

    event_rows = connection.execute(
        "SELECT span_id, commit_seq FROM semantic_spans "
        "WHERE span_kind = 'EVENT' ORDER BY span_id"
    ).fetchall()
    commit_by_event = {str(row[0]): int(row[1]) for row in event_rows}
    assertions = [{
        "assertionId": str(row[0]),
        "spanId": str(row[1]),
        "eventId": str(row[1]),
        "subjectKey": None if row[2] is None else str(row[2]),
        "predicate": str(row[3]),
        "value": str(row[4]),
        "stance": str(row[5]),
        "producer": str(row[6]),
        "authority": str(row[7]),
        "producerVersion": str(row[8]),
    } for row in connection.execute(
        "SELECT assertion_id, span_id, subject_id, predicate, value, stance, "
        "producer, authority, producer_version FROM semantic_assertions "
        "ORDER BY assertion_id"
    ).fetchall()]
    resolutions = resolve_semantic_assertions(
        {"events": [{"eventId": event_id} for event_id in commit_by_event]},
        assertions,
    )
    rows = [(
        row["eventId"], row["scopeKey"], row["subjectKey"], row["predicate"],
        row["status"], row["resolvedValues"], row["supportAssertionIds"],
        row["refuteAssertionIds"], row["overriddenAssertionIds"],
        row["reasonCode"], row["resolverVersion"], commit_by_event[row["eventId"]],
    ) for row in resolutions]

    connection.execute("BEGIN TRANSACTION")
    try:
        connection.execute("DELETE FROM semantic_resolutions")
        if rows:
            connection.executemany(
                "INSERT INTO semantic_resolutions "
                "(event_id, scope_key, subject_id, predicate, status, resolved_values, "
                "support_assertion_ids, refute_assertion_ids, overridden_assertion_ids, "
                "reason_code, resolver_version, commit_seq) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                rows,
            )
        connection.execute("COMMIT")
    except Exception:
        connection.execute("ROLLBACK")
        raise
    return len(rows)


__all__ = ["refresh_semantic_resolutions"]
