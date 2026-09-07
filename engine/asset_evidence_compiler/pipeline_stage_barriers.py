"""Receipt conflicts and stage completion barriers for project compilation."""
from __future__ import annotations
from typing import Any, Iterable
from .agent_receipt_errors import AgentReceiptViolation
from .semantic_reconciliation import refresh_semantic_resolutions
from .store import EvidenceStore


def _observation_conflict_violation(resolutions: Iterable[dict[str, Any]]) -> AgentReceiptViolation | None:
    """Turn one internally contradictory Observation receipt into a repairable error.

    A semantic resolution is derived entirely from one packet's receipt plus its
    deterministic evidence.  It must therefore be rejected before ingestion,
    rather than being allowed to poison the whole-stage barrier after every
    Observation item has already been committed.
    """

    conflicts = [row for row in resolutions if row.get("status") == "CONFLICT"]
    if not conflicts:
        return None
    details = []
    for row in conflicts[:5]:
        support = ",".join(str(value) for value in row.get("supportAssertionIds") or [])
        refute = ",".join(str(value) for value in row.get("refuteAssertionIds") or [])
        details.append(
            f"event={row.get('eventId')}, subject={row.get('scopeKey')}, "
            f"predicate={row.get('predicate')}, support=[{support}], refute=[{refute}]"
        )
    suffix = "；另有更多冲突" if len(conflicts) > len(details) else ""
    return AgentReceiptViolation(
        reason_code="SEMANTIC_VALIDATION_FAILED",
        path="$.h/$.o/$.s",
        message=(
            "Observation 回执对同一事件和主体给出了不兼容的语义结论；"
            "请只保留由原文证据支持的一种结论，并同步修正 appearance 与 scoped correction："
            f"{'；'.join(details)}{suffix}"
        ),
    )


def _assert_stage_complete(store: EvidenceStore, run_id: str, stage: str) -> None:
    pending = store.connection.execute(
        "SELECT item_id FROM stage_items WHERE run_id = ? AND stage = ? AND status = 'PENDING' "
        "ORDER BY item_id",
        [run_id, stage],
    ).fetchall()
    if pending:
        raise ValueError(f"Stage {stage} has uncommitted items: {[row[0] for row in pending[:10]]}")
    if stage == "observation":
        has_conflicts = store.connection.execute(
            "SELECT EXISTS(SELECT 1 FROM semantic_resolutions WHERE status = 'CONFLICT')"
        ).fetchone()[0]
        if has_conflicts:
            refresh_semantic_resolutions(store.connection)
        conflicts = store.connection.execute(
            "SELECT event_id, scope_key, predicate FROM semantic_resolutions "
            "WHERE status = 'CONFLICT' ORDER BY event_id, scope_key, predicate LIMIT 10"
        ).fetchall()
        if conflicts:
            raise ValueError(f"Observation semantic conflicts block the barrier: {conflicts}")
        invalid_spans = int(store.connection.execute(
            """
            SELECT count(*)
            FROM semantic_spans s
            JOIN blocks b ON b.block_id = s.block_id
            WHERE s.source_start < 0 OR s.source_end < s.source_start
               OR s.source_end > length(b.raw_text)
               OR s.semantic_start < 0 OR s.semantic_end < s.semantic_start
               OR (s.parent_span_id IS NOT NULL AND NOT EXISTS (
                    SELECT 1 FROM semantic_spans p WHERE p.span_id = s.parent_span_id
               ))
               OR (s.span_kind = 'CLAUSE' AND s.parent_span_id IS NOT NULL)
               OR (s.span_kind = 'EVENT' AND NOT EXISTS (
                    SELECT 1 FROM semantic_spans p
                    WHERE p.span_id = s.parent_span_id AND p.span_kind = 'CLAUSE'
                      AND p.block_id = s.block_id
                      AND p.source_start <= s.source_start AND s.source_end <= p.source_end
                      AND p.semantic_start <= s.semantic_start
                      AND s.semantic_end <= p.semantic_end
               ))
               OR (s.span_kind = 'ARGUMENT' AND NOT EXISTS (
                    SELECT 1 FROM semantic_spans p
                    WHERE p.span_id = s.parent_span_id AND p.span_kind = 'EVENT'
                      AND p.block_id = s.block_id
                      AND p.source_start <= s.source_start AND s.source_end <= p.source_end
                      AND p.semantic_start <= s.semantic_start
                      AND s.semantic_end <= p.semantic_end
               ))
            """
        ).fetchone()[0])
        if invalid_spans:
            raise ValueError(
                f"Observation semantic span integrity failed: {invalid_spans} invalid rows"
            )
        incomplete = int(store.connection.execute(
            """
                SELECT
                    (SELECT count(*) FROM blocks b
                     WHERE NOT EXISTS (
                         SELECT 1 FROM semantic_spans c
                         WHERE c.block_id = b.block_id AND c.span_kind = 'CLAUSE'
                     ))
                  + (SELECT count(*) FROM semantic_spans c
                     WHERE c.span_kind = 'CLAUSE' AND NOT EXISTS (
                         SELECT 1 FROM semantic_spans e
                         WHERE e.parent_span_id = c.span_id AND e.span_kind = 'EVENT'
                     ))
                  + (SELECT count(*) FROM semantic_assertions a
                     WHERE NOT EXISTS (
                         SELECT 1 FROM semantic_spans s WHERE s.span_id = a.span_id
                     ))
                  + (SELECT count(*) FROM semantic_resolutions r
                     WHERE NOT EXISTS (
                         SELECT 1 FROM semantic_spans e
                         WHERE e.span_id = r.event_id AND e.span_kind = 'EVENT'
                     ))
                  + (SELECT count(*) FROM semantic_spans e
                     WHERE e.span_kind = 'EVENT' AND (
                         NOT EXISTS (
                             SELECT 1 FROM semantic_resolutions r
                             WHERE r.event_id = e.span_id
                               AND r.scope_key = '$event'
                               AND r.predicate = 'EVENT_MODALITY'
                         ) OR NOT EXISTS (
                             SELECT 1 FROM semantic_resolutions r
                             WHERE r.event_id = e.span_id
                               AND r.scope_key = '$event'
                               AND r.predicate = 'DELIVERY'
                         )
                     ))
                  + (SELECT count(*) FROM semantic_spans s
                     JOIN blocks b ON b.block_id = s.block_id
                     WHERE s.commit_seq <> b.commit_seq)
                  + (SELECT count(*) FROM semantic_assertions a
                     JOIN semantic_spans s ON s.span_id = a.span_id
                     WHERE a.commit_seq <> s.commit_seq)
                  + (SELECT count(*) FROM semantic_resolutions r
                     JOIN semantic_spans e ON e.span_id = r.event_id
                     WHERE r.commit_seq <> e.commit_seq)
                  + (SELECT count(*) FROM appearances a
                     JOIN local_subjects s ON s.subject_id = a.subject_id
                     WHERE a.commit_seq <> s.commit_seq)
            """
        ).fetchone()[0])
        if incomplete:
            raise ValueError(
                "Observation semantic graph/commit coverage failed: "
                f"{incomplete} invalid rows"
            )
