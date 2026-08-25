from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any, Iterable

from .store import EvidenceStore


@dataclass(frozen=True, slots=True)
class ReviewCaseReport:
    case_count: int
    identity_count: int
    visual_count: int
    production_count: int
    target: int
    limit: int
    budget_exceeded: bool
    excess_count: int


_DOMAIN_CATEGORY = {
    "character": "characters", "creature": "creatures", "extra": "extras",
    "scene": "scenes", "prop": "props",
}


def review_budget_summary(
    case_count: int,
    *,
    target: int = 10,
    limit: int = 20,
) -> dict[str, Any]:
    if case_count < 0 or target < 0 or limit < target:
        raise ValueError("Human review budget is invalid")
    return {
        "target": target,
        "limit": limit,
        "actual": case_count,
        "excess": max(0, case_count - limit),
        "budgetExceeded": case_count > limit,
        "status": "WAITING_FOR_REVIEW" if case_count else "COMPLETED",
        "qualityFlags": ["REVIEW_BUDGET_EXCEEDED"] if case_count > limit else [],
    }


def _json(value: object, fallback: Any) -> Any:
    if value is None:
        return fallback
    return json.loads(value) if isinstance(value, str) else value


def _unique(values: Iterable[object]) -> list[str]:
    result: list[str] = []
    seen: set[str] = set()
    for value in values:
        text = str(value or "").strip()
        key = "".join(text.split()).casefold()
        if text and key not in seen:
            seen.add(key)
            result.append(text)
    return result


def _evidence(store: EvidenceStore, block_ids: Iterable[object]) -> list[dict[str, Any]]:
    ids = _unique(block_ids)
    if not ids:
        return []
    placeholders = ", ".join("?" for _ in ids)
    rows = store.connection.execute(
        f"SELECT block_id, episode, scene_id, ordinal, block_type, speaker, raw_text "
        f"FROM blocks WHERE block_id IN ({placeholders}) "
        "ORDER BY episode, ordinal, block_id",
        ids,
    ).fetchall()
    return [{
        "blockId": str(row[0]), "episode": int(row[1]), "sceneId": str(row[2]),
        "order": int(row[3]), "blockType": str(row[4]),
        "speaker": str(row[5]).strip() if row[5] else None, "text": str(row[6]),
    } for row in rows]


def _subject_participants(store: EvidenceStore, subject_ids: Iterable[object]) -> list[dict[str, Any]]:
    ids = _unique(subject_ids)
    if not ids:
        return []
    placeholders = ", ".join("?" for _ in ids)
    rows = store.connection.execute(
        f"SELECT subject_id, surface, domain, aliases, episode FROM local_subjects "
        f"WHERE subject_id IN ({placeholders}) ORDER BY episode, subject_id",
        ids,
    ).fetchall()
    result: list[dict[str, Any]] = []
    for row in rows:
        appearance_rows = store.connection.execute(
            "SELECT episode, presence_mode, visual_facts, evidence_block_ids "
            "FROM appearances WHERE subject_id = ? ORDER BY episode, order_in_episode, appearance_id",
            [row[0]],
        ).fetchall()
        result.append({
            "objectId": str(row[0]), "name": str(row[1]), "domain": str(row[2]),
            "aliases": _unique(row[3] or []),
            "episodes": sorted({int(value[0]) for value in appearance_rows} or {int(row[4])}),
            "presenceModes": _unique(value[1] for value in appearance_rows),
            "visibilityClass": (
                "visual_candidate"
                if any(value[1] in {"direct", "clear_media"} for value in appearance_rows)
                else "reference_only"
            ),
            "visualFacts": _unique(fact for value in appearance_rows for fact in (value[2] or [])),
            "evidenceBlockIds": _unique(
                block_id for value in appearance_rows for block_id in (value[3] or [])
            ),
        })
    return result


def _entity_participants(
    store: EvidenceStore, entity_ids: Iterable[object], *, entity_run_id: str,
) -> list[dict[str, Any]]:
    ids = _unique(entity_ids)
    if not ids:
        return []
    placeholders = ", ".join("?" for _ in ids)
    rows = store.connection.execute(
        f"SELECT entity_id, canonical_surface, domain, aliases, first_episode, last_episode "
        f"FROM entities WHERE run_id = ? AND entity_id IN ({placeholders}) "
        "ORDER BY first_episode, entity_id",
        [entity_run_id, *ids],
    ).fetchall()
    result: list[dict[str, Any]] = []
    for row in rows:
        member_ids = [value[0] for value in store.connection.execute(
            "SELECT subject_id FROM entity_memberships WHERE run_id = ? AND entity_id = ? ORDER BY subject_id",
            [entity_run_id, row[0]],
        ).fetchall()]
        members = _subject_participants(store, member_ids)
        result.append({
            "objectId": str(row[0]), "name": str(row[1]), "domain": str(row[2]),
            "aliases": _unique(row[3] or []),
            "episodes": sorted({episode for member in members for episode in member["episodes"]}),
            "presenceModes": _unique(mode for member in members for mode in member["presenceModes"]),
            "visualFacts": _unique(fact for member in members for fact in member["visualFacts"]),
            "evidenceBlockIds": _unique(
                block_id for member in members for block_id in member["evidenceBlockIds"]
            ),
            "memberIds": [member["objectId"] for member in members],
        })
    return result


def _common_fields(
    store: EvidenceStore, participants: list[dict[str, Any]], issue_evidence: Iterable[object],
) -> dict[str, Any]:
    evidence_ids = _unique([
        *issue_evidence,
        *(block_id for participant in participants for block_id in participant["evidenceBlockIds"]),
    ])
    domains = _unique(participant["domain"] for participant in participants)
    return {
        "participants": participants,
        "timeline": [{
            "objectId": participant["objectId"], "name": participant["name"],
            "episodes": participant["episodes"], "presenceModes": participant["presenceModes"],
        } for participant in participants],
        "nameChain": _unique(
            value for participant in participants
            for value in [participant["name"], *participant["aliases"]]
        ),
        "visualDifferences": [
            {"objectId": participant["objectId"], "name": participant["name"],
             "facts": participant["visualFacts"]}
            for participant in participants if participant["visualFacts"]
        ],
        "evidence": _evidence(store, evidence_ids),
        "proposedCategory": _DOMAIN_CATEGORY.get(domains[0], "props") if len(domains) == 1 else "props",
    }


def _identity_cases(store: EvidenceStore, *, entity_run_id: str) -> list[dict[str, Any]]:
    result: list[dict[str, Any]] = []
    rows = store.connection.execute(
        "SELECT component_id, unresolved_pairs FROM human_components WHERE run_id = ? ORDER BY component_id",
        [entity_run_id],
    ).fetchall()
    for component_id, raw_pairs in rows:
        pairs = _json(raw_pairs, [])
        subject_ids = sorted({
            str(member_id) for pair in pairs if isinstance(pair, dict)
            for member_id in (
                pair.get("leftId"), pair.get("rightId"),
                *pair.get("memberIds", []), *pair.get("affectedMemberIds", []),
            ) if member_id
        })
        participants = _subject_participants(store, subject_ids)
        evidence_ids = _unique(
            block_id for pair in pairs if isinstance(pair, dict)
            for block_id in pair.get("evidenceBlockIds", [])
        )
        current_entities = {
            str(row[0]) for subject_id in subject_ids
            for row in store.connection.execute(
                "SELECT entity_id FROM entity_memberships WHERE run_id = ? AND subject_id = ?",
                [entity_run_id, subject_id],
            ).fetchall()
        }
        domains = {participant["domain"] for participant in participants}
        identity_word = (
            "角色" if domains == {"actor"}
            else "物件" if domains == {"object"}
            else "地点或空间" if domains == {"place"}
            else "对象"
        )
        alternatives_by_id = {
            str(alternative.get("caseOptionId")): alternative
            for pair in pairs if isinstance(pair, dict)
            for alternative in pair.get("partitionAlternatives", [])
            if isinstance(alternative, dict) and alternative.get("caseOptionId")
        }
        partition_alternatives = list(alternatives_by_id.values())[:3]
        options = [{
            "caseOptionId": str(alternative["caseOptionId"]),
            "label": str(alternative.get("label") or "选择该分区"),
            "resultPreview": (
                f"采用经 CP-SAT 验证的 {len(alternative.get('partition', []))} 组分区；"
                f"影响 {int(alternative.get('productionImpact', {}).get('affectedVisualMemberCount', 0))} 个可视成员。"
            ),
            "partition": alternative.get("partition", []),
            "productionImpact": alternative.get("productionImpact", {}),
            "objectiveDelta": alternative.get("objectiveDelta", 0),
        } for alternative in partition_alternatives]
        if not options:
            options = [
                {"caseOptionId": "same", "label": f"是同一个{identity_word}",
                 "resultPreview": "合并为一个实体；称呼、出现和逐集引用统一，不同外观仍可保留为不同形态。"},
                {"caseOptionId": "different", "label": f"不是同一个{identity_word}",
                 "resultPreview": "保持为不同实体，各自保留出现、形态和制作资产。"},
            ]
        options.append({
            "caseOptionId": "defer", "label": "证据不足，暂不定稿",
            "resultPreview": "相关实体及依赖资产继续暂存，不能进入视觉设定、Excel 或出图。",
        })
        result.append({
            "reviewCaseId": f"review:identity:{component_id}", "kind": "identity", "status": "pending",
            "question": f"这些跨集出现和称呼，指的是同一个{identity_word}吗？",
            **_common_fields(store, participants, evidence_ids),
            "conflictFacts": [{
                "leftId": str(pair.get("leftId", "")), "rightId": str(pair.get("rightId", "")),
                "reason": str(pair.get("relation") or "身份事实不足，系统不能自动定案"),
                "evidenceBlockIds": list(pair.get("evidenceBlockIds", [])),
            } for pair in pairs if isinstance(pair, dict)],
            "currentResult": (
                "系统当前把参与对象归为同一实体。" if len(current_entities) == 1
                else f"系统当前把参与对象分为 {len(current_entities)} 个实体。"
            ),
            "affectedMemberIds": subject_ids,
            "actualVisualMemberIds": sorted({
                member_id for pair in pairs if isinstance(pair, dict)
                for member_id in pair.get("visualMemberIds", [])
            }),
            "minimumEvidencePath": [{
                "leftId": str(pair.get("leftId", "")),
                "rightId": str(pair.get("rightId", "")),
                "evidenceBlockIds": list(pair.get("evidenceBlockIds", [])),
            } for pair in pairs if isinstance(pair, dict)],
            "partitionAlternatives": partition_alternatives,
            "options": options,
            "unresolved": pairs,
        })
    return result


def _visual_cases(
    store: EvidenceStore, *, entity_run_id: str, form_run_id: str,
) -> list[dict[str, Any]]:
    result: list[dict[str, Any]] = []
    rows = store.connection.execute(
        "SELECT vh.case_id, vh.unresolved, va.entity_id FROM visual_human_components vh "
        "LEFT JOIN visual_adjudications va ON va.run_id = vh.run_id AND va.case_id = vh.case_id "
        "WHERE vh.run_id = ? ORDER BY vh.case_id", [form_run_id],
    ).fetchall()
    for case_id, raw_issues, entity_id in rows:
        issues = _json(raw_issues, [])
        participants = _entity_participants(
            store, [entity_id] if entity_id else [], entity_run_id=entity_run_id,
        )
        evidence_ids = _unique(
            block_id for issue in issues if isinstance(issue, dict)
            for block_id in issue.get("evidenceBlockIds", [])
        )
        result.append({
            "reviewCaseId": f"review:visual:{case_id}", "kind": "visual", "status": "pending",
            "question": "这些外观差异需要拆成独立制作形态吗？",
            **_common_fields(store, participants, evidence_ids),
            "conflictFacts": [{
                "objectId": str(issue.get("itemId", "")),
                "reason": str(issue.get("reason") or "外观差异无法自动定案"),
                "evidenceBlockIds": list(issue.get("evidenceBlockIds", [])),
            } for issue in issues if isinstance(issue, dict)],
            "currentResult": "系统已保留全部 appearance；本案只决定制作形态边界，不删除剧本事实。",
            "options": [
                {"caseOptionId": "same_form", "label": "同一套基础造型",
                 "resultPreview": "不新增制作资产，差异作为同一形态的状态事实保留。"},
                {"caseOptionId": "new_form", "label": "拆成独立造型",
                 "resultPreview": "同一实体下新增制作形态，只投影到该形态实际出现的集数。"},
                {"caseOptionId": "defer", "label": "证据不足，暂不定稿",
                 "resultPreview": "相关形态及依赖资产继续暂存，不能进入后续下游。"},
            ],
            "unresolved": issues,
        })
    return result


def _production_cases(
    store: EvidenceStore, *, engine_run_id: str | None, entity_run_id: str,
) -> list[dict[str, Any]]:
    if not engine_run_id:
        return []
    result: list[dict[str, Any]] = []
    rows = store.connection.execute(
        "SELECT item_id, payload FROM agent_receipts WHERE run_id = ? AND stage = 'production' ORDER BY item_id",
        [engine_run_id],
    ).fetchall()
    for item_id, raw_payload in rows:
        payload = _json(raw_payload, {})
        for index, issue in enumerate(payload.get("unresolved", []), 1):
            participants = _entity_participants(
                store, issue.get("entityIds", []), entity_run_id=entity_run_id,
            )
            evidence_ids = _unique(issue.get("evidenceBlockIds", []))
            result.append({
                "reviewCaseId": f"review:production:{item_id}:{index:02d}",
                "kind": "production", "status": "pending",
                "question": "这个可见对象是否需要成为独立制作资产？",
                **_common_fields(store, participants, evidence_ids),
                "conflictFacts": [{
                    "reason": str(issue.get("reason") or "制作资格无法自动定案"),
                    "evidenceBlockIds": evidence_ids,
                }],
                "currentResult": "事实与 appearance 已完整保留；本案只决定是否投影到制作资产。",
                "options": [
                    {"caseOptionId": "independent", "label": "独立制作",
                     "resultPreview": "按系统已判定的互斥类别生成正式制作资产。"},
                    {"caseOptionId": "exclude", "label": "不独立制作",
                     "resultPreview": "从制作资产中排除，但剧本事实、证据和关系继续保留。"},
                    {"caseOptionId": "defer", "label": "证据不足，暂不定稿",
                     "resultPreview": "相关对象继续暂存，不能进入后续下游。"},
                ],
                "unresolved": [issue],
            })
    return result


def build_review_cases(
    store: EvidenceStore, *, entity_run_id: str, form_run_id: str,
    engine_run_id: str | None = None,
    review_target: int = 10,
    review_limit: int = 20,
) -> tuple[list[dict[str, Any]], ReviewCaseReport]:
    """Build every real decision; a quality budget never truncates the queue."""
    if review_target < 0 or review_limit < review_target:
        raise ValueError("Human review budget is invalid")
    identity = _identity_cases(store, entity_run_id=entity_run_id)
    visual = _visual_cases(store, entity_run_id=entity_run_id, form_run_id=form_run_id)
    production = _production_cases(
        store, engine_run_id=engine_run_id, entity_run_id=entity_run_id,
    )
    cases = [*identity, *visual, *production]
    kind_priority = {"identity": 0, "production": 1, "visual": 2}
    for case in cases:
        visual_count = sum(
            participant.get("visibilityClass") == "visual_candidate"
            for participant in case.get("participants", [])
        )
        case["productionImpact"] = {
            "visualParticipantCount": visual_count,
            "changesAssetSet": bool(visual_count or case.get("kind") != "identity"),
            "affectedMemberCount": len(case.get("participants", [])),
        }
    cases.sort(key=lambda case: (
        -int(case["productionImpact"]["changesAssetSet"]),
        -int(case["productionImpact"]["visualParticipantCount"]),
        kind_priority.get(str(case.get("kind")), 99),
        str(case.get("reviewCaseId")),
    ))
    budget = review_budget_summary(
        len(cases), target=review_target, limit=review_limit,
    )
    return cases, ReviewCaseReport(
        case_count=len(cases), identity_count=len(identity),
        visual_count=len(visual), production_count=len(production),
        target=review_target, limit=review_limit,
        budget_exceeded=bool(budget["budgetExceeded"]),
        excess_count=int(budget["excess"]),
    )


__all__ = ["ReviewCaseReport", "build_review_cases", "review_budget_summary"]
