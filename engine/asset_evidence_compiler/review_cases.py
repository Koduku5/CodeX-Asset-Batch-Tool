from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any

from .store import EvidenceStore


@dataclass(frozen=True, slots=True)
class ReviewCaseReport:
    case_count: int
    identity_count: int
    visual_count: int
    production_count: int


def build_review_cases(store: EvidenceStore, *, entity_run_id: str, form_run_id: str) -> tuple[list[dict[str, Any]], ReviewCaseReport]:
    """Build client-facing decision cards; never mutate formal cumulative data."""
    cases: list[dict[str, Any]] = []
    identity_rows = store.connection.execute(
        "SELECT component_id, unresolved_pairs FROM human_components WHERE run_id = ? ORDER BY component_id",
        [entity_run_id],
    ).fetchall()
    for component_id, unresolved in identity_rows:
        pairs = json.loads(unresolved) if isinstance(unresolved, str) else unresolved
        participants = sorted({member_id for pair in pairs for member_id in [pair["leftId"], pair["rightId"]]})
        cases.append({
            "reviewCaseId": f"review:identity:{component_id}", "kind": "identity", "status": "pending",
            "question": "这些出现和称呼，是同一个人吗？", "participants": participants,
            "options": [
                {"caseOptionId": "same", "label": "是同一个人"},
                {"caseOptionId": "different", "label": "不是同一个人"},
                {"caseOptionId": "defer", "label": "目前不能确定，暂不发布相关资产"},
            ], "unresolved": pairs,
        })
    visual_rows = store.connection.execute(
        "SELECT case_id, unresolved FROM visual_human_components WHERE run_id = ? ORDER BY case_id",
        [form_run_id],
    ).fetchall()
    for case_id, unresolved in visual_rows:
        issues = json.loads(unresolved) if isinstance(unresolved, str) else unresolved
        cases.append({
            "reviewCaseId": f"review:visual:{case_id}", "kind": "visual", "status": "pending",
            "question": "这些外观需要拆成独立制作形态吗？", "participants": [],
            "options": [
                {"caseOptionId": "same_form", "label": "同一套基础造型"},
                {"caseOptionId": "new_form", "label": "拆成独立造型"},
                {"caseOptionId": "defer", "label": "目前不能确定，暂不发布相关资产"},
            ], "unresolved": issues,
        })
    return cases, ReviewCaseReport(
        case_count=len(cases), identity_count=len(identity_rows), visual_count=len(visual_rows), production_count=0,
    )
