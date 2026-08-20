from __future__ import annotations

import json
import hashlib
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from jsonschema import Draft202012Validator

from .store import EvidenceStore
from .normalization import normalize_surface


@dataclass(frozen=True, slots=True)
class ExclusionAuditValidationReport:
    exclusion_count: int
    confirmed_count: int
    promoted_exclusion_count: int
    promotion_count: int
    unresolved_count: int


def build_exclusion_audit_batch(store: EvidenceStore) -> dict[str, Any]:
    rows = store.connection.execute(
        """
        SELECT exclusion_id, packet_id, item, reason, evidence_block_ids
        FROM exclusions ORDER BY exclusion_id
        """
    ).fetchall()
    exclusions = []
    for exclusion_id, packet_id, item, reason, evidence_ids in rows:
        placeholders = ", ".join("?" for _ in evidence_ids)
        evidence = store.connection.execute(
            f"""
            SELECT block_id, episode, scene_id, block_type, speaker, raw_text
            FROM blocks WHERE block_id IN ({placeholders}) ORDER BY block_id
            """,
            list(evidence_ids),
        ).fetchall()
        exclusions.append({
            "exclusionId": exclusion_id,
            "packetId": packet_id,
            "item": item,
            "originalReason": reason,
            "evidence": [
                {
                    "blockId": row[0],
                    "episode": int(row[1]),
                    "sceneId": row[2],
                    "blockType": row[3],
                    "speaker": row[4],
                    "rawText": row[5],
                }
                for row in evidence
            ],
        })
    return {
        "schemaVersion": 1,
        "batchId": "EXCLUSION-AUDIT-001",
        "exclusions": exclusions,
    }


def build_exclusion_audit_prompt(batch: dict[str, Any]) -> str:
    return f"""使用 $ka-episode-asset-analysis 及随附分类 reference，复核 Observation 的排除项。Skill/reference 是唯一资产类别与制作资格规则源；不得采用本提示以外的手抄分类标准，也不得参考旧答案。

本阶段只执行反向漏召回审计：originalReason 不是结论。若排除项中的可见本体按 Skill 应回到事实账本，标记 PROMOTE，并把每个本体分别写入 promotions；否则 CONFIRMED。对话中的称呼、误称、否认姓名只构成身份/称呼证据，不能仅凭这些对白 PROMOTE 一个新的 direct actor；若它指向同场已有可见主体，应保持排除而不是复制主体。decisions 必须无遗漏无重复覆盖全部 exclusionId，PROMOTE 至少有一条 promotion，CONFIRMED 不得有 promotion。只能引用输入 evidence 中真实 blockId，不补设计事实；确有两个近似等价解释且证据不足时才写 unresolved。

输入：
{json.dumps(batch, ensure_ascii=False, indent=2)}
"""


def write_exclusion_audit(
    output_directory: str | Path,
    batch: dict[str, Any],
) -> None:
    root = Path(output_directory)
    root.mkdir(parents=True, exist_ok=True)
    batch_id = batch["batchId"]
    (root / f"{batch_id}.json").write_text(
        json.dumps(batch, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    (root / f"{batch_id}.txt").write_text(
        build_exclusion_audit_prompt(batch),
        encoding="utf-8",
    )


def validate_exclusion_audit_receipt(
    receipt: dict[str, Any],
    batch: dict[str, Any],
) -> ExclusionAuditValidationReport:
    schema = json.loads(
        Path(__file__).with_name("exclusion-audit-receipt.schema.json").read_text(
            encoding="utf-8"
        )
    )
    Draft202012Validator(schema).validate(receipt)
    if receipt["batchId"] != batch["batchId"]:
        raise ValueError("Exclusion audit batchId mismatch")
    allowed = {row["exclusionId"] for row in batch["exclusions"]}
    decisions = [row["exclusionId"] for row in receipt["decisions"]]
    if len(decisions) != len(set(decisions)) or set(decisions) != allowed:
        raise ValueError("Exclusion decisions do not exactly cover input")
    decision_by_id = {row["exclusionId"]: row for row in receipt["decisions"]}
    promotions_by_id: dict[str, list[dict[str, Any]]] = {}
    allowed_evidence_by_id = {
        row["exclusionId"]: {evidence["blockId"] for evidence in row["evidence"]}
        for row in batch["exclusions"]
    }
    evidence_rows_by_id = {
        row["exclusionId"]: {
            evidence["blockId"]: evidence for evidence in row["evidence"]
        }
        for row in batch["exclusions"]
    }
    for promotion in receipt["promotions"]:
        exclusion_id = promotion["exclusionId"]
        if exclusion_id not in allowed:
            raise ValueError(f"Unknown promoted exclusion: {exclusion_id}")
        promotions_by_id.setdefault(exclusion_id, []).append(promotion)
        unknown = set(promotion["evidenceBlockIds"]) - allowed_evidence_by_id[exclusion_id]
        if unknown:
            raise ValueError(f"Promotion has unknown evidence: {sorted(unknown)}")
        if promotion["domain"] == "actor" and promotion["presenceMode"] == "direct":
            evidence_rows = [
                evidence_rows_by_id[exclusion_id][block_id]
                for block_id in promotion["evidenceBlockIds"]
            ]
            has_visual_action = any(
                row["blockType"] in {"action", "stage_direction"}
                for row in evidence_rows
            )
            if not has_visual_action:
                raise ValueError(
                    "Direct actor promotion needs action/stage evidence; "
                    "vocative or denial dialogue alone must not duplicate a visible actor"
                )
    for exclusion_id, decision in decision_by_id.items():
        if decision["status"] == "PROMOTE" and exclusion_id not in promotions_by_id:
            raise ValueError(f"PROMOTE has no promotion rows: {exclusion_id}")
        if decision["status"] == "CONFIRMED" and exclusion_id in promotions_by_id:
            raise ValueError(f"CONFIRMED has promotion rows: {exclusion_id}")
        unknown = set(decision["evidenceBlockIds"]) - allowed_evidence_by_id[exclusion_id]
        if unknown:
            raise ValueError(f"Decision has unknown evidence: {sorted(unknown)}")
    unresolved_ids = {row["exclusionId"] for row in receipt["unresolved"]}
    if unresolved_ids - allowed:
        raise ValueError("Unresolved contains unknown exclusions")
    return ExclusionAuditValidationReport(
        exclusion_count=len(allowed),
        confirmed_count=sum(
            1 for row in receipt["decisions"] if row["status"] == "CONFIRMED"
        ),
        promoted_exclusion_count=sum(
            1 for row in receipt["decisions"] if row["status"] == "PROMOTE"
        ),
        promotion_count=len(receipt["promotions"]),
        unresolved_count=len(receipt["unresolved"]),
    )


def _promotion_id(exclusion_id: str, promotion_key: str) -> str:
    digest = hashlib.sha256(
        f"{exclusion_id}\0{promotion_key}".encode("utf-8")
    ).hexdigest()[:16]
    return f"XP-{digest}"


def apply_exclusion_promotions(
    store: EvidenceStore,
    *,
    receipt: dict[str, Any],
    batch: dict[str, Any],
) -> list[dict[str, Any]]:
    """Commit recovered observations, then let normal entity resolution dedupe them."""

    validate_exclusion_audit_receipt(receipt, batch)
    exclusions = {row["exclusionId"]: row for row in batch["exclusions"]}
    reports: list[dict[str, Any]] = []
    for promotion in receipt["promotions"]:
        promotion_id = _promotion_id(
            promotion["exclusionId"],
            promotion["promotionKey"],
        )
        subject_id = f"RECOVERY:{promotion_id}"
        appearance_id = f"{subject_id}:appearance"
        canonical_payload = json.dumps(
            promotion,
            ensure_ascii=False,
            sort_keys=True,
            separators=(",", ":"),
        )
        existing = store.connection.execute(
            "SELECT payload FROM exclusion_promotions WHERE promotion_id = ?",
            [promotion_id],
        ).fetchone()
        if existing:
            existing_payload = (
                json.loads(existing[0]) if isinstance(existing[0], str) else existing[0]
            )
            if json.dumps(
                existing_payload,
                ensure_ascii=False,
                sort_keys=True,
                separators=(",", ":"),
            ) != canonical_payload:
                raise ValueError(f"Promotion changed after commit: {promotion_id}")
            reports.append({
                "promotionId": promotion_id,
                "subjectId": subject_id,
                "skipped": True,
            })
            continue

        evidence_ids = promotion["evidenceBlockIds"]
        block_rows = store.connection.execute(
            """
            SELECT block_id, episode, scene_id, ordinal
            FROM blocks WHERE block_id IN (SELECT unnest(?::VARCHAR[]))
            ORDER BY episode, scene_id, ordinal
            """,
            [evidence_ids],
        ).fetchall()
        if len(block_rows) != len(evidence_ids):
            raise ValueError(f"Promotion evidence is incomplete: {promotion_id}")
        episode = int(block_rows[0][1])
        scene_id = block_rows[0][2]
        packet_id = f"RECOVERY:{promotion['exclusionId']}"
        commit_seq = store.next_commit_seq()
        attributes = {
            "recoveredFromExclusion": promotion["exclusionId"],
            "promotionKey": promotion["promotionKey"],
            "originalExclusion": exclusions[promotion["exclusionId"]],
        }
        connection = store.connection
        connection.execute("BEGIN TRANSACTION")
        try:
            connection.execute(
                "INSERT INTO local_subjects "
                "(subject_id, packet_id, episode, scene_id, domain, surface, "
                "normalized_surface, aliases, identity_anchors, relation_anchors, "
                "evidence_block_ids, source_category, attributes, commit_seq) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [
                    subject_id,
                    packet_id,
                    episode,
                    scene_id,
                    promotion["domain"],
                    promotion["preferredSurface"],
                    normalize_surface(promotion["preferredSurface"]),
                    [promotion["preferredSurface"]],
                    [],
                    [],
                    evidence_ids,
                    promotion["sourceCategory"],
                    json.dumps(attributes, ensure_ascii=False),
                    commit_seq,
                ],
            )
            connection.execute(
                "INSERT INTO appearances "
                "(appearance_id, subject_id, episode, scene_id, order_in_episode, "
                "presence_mode, requires_independent_reference, production_reason, "
                "visual_facts, evidence_block_ids, commit_seq) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [
                    appearance_id,
                    subject_id,
                    episode,
                    scene_id,
                    10000 + int(block_rows[0][3]),
                    promotion["presenceMode"],
                    True,
                    "排除项反向审计确认需要独立制作参考",
                    promotion["visualFacts"],
                    evidence_ids,
                    commit_seq,
                ],
            )
            connection.execute(
                "INSERT INTO exclusion_promotions "
                "(promotion_id, exclusion_id, subject_id, appearance_id, payload, commit_seq) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                [
                    promotion_id,
                    promotion["exclusionId"],
                    subject_id,
                    appearance_id,
                    canonical_payload,
                    commit_seq,
                ],
            )
            connection.execute("COMMIT")
        except Exception:
            connection.execute("ROLLBACK")
            raise
        store.index_surface(subject_id=subject_id, surface=promotion["preferredSurface"])
        reports.append({
            "promotionId": promotion_id,
            "subjectId": subject_id,
            "skipped": False,
        })
    return reports
