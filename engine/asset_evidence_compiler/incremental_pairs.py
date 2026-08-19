from __future__ import annotations

import json
from dataclasses import asdict, dataclass

import pandas as pd

from .contracts import LocalSubjectRecord
from .pairwise import build_pair_feature
from .store import EvidenceStore


@dataclass(frozen=True, slots=True)
class IncrementalPairReport:
    packet_id: str
    new_subject_count: int
    compatible_pair_count: int
    inserted_pair_count: int
    existing_pair_count: int


def _subjects(store: EvidenceStore) -> dict[str, LocalSubjectRecord]:
    rows = store.connection.execute(
        """
        SELECT subject_id, packet_id, episode, scene_id, domain, surface,
               aliases, identity_anchors, relation_anchors, evidence_block_ids,
               source_category, attributes
        FROM local_subjects ORDER BY subject_id
        """
    ).fetchall()
    return {
        row[0]: LocalSubjectRecord(
            subject_id=row[0], packet_id=row[1], episode=int(row[2]),
            scene_id=row[3], domain=row[4], surface=row[5],
            aliases=tuple(row[6] or []), identity_anchors=tuple(row[7] or []),
            relation_anchors=tuple(row[8] or []), evidence_block_ids=tuple(row[9] or []),
            source_category=row[10],
            attributes=json.loads(row[11]) if isinstance(row[11], str) else (row[11] or {}),
        )
        for row in rows
    }


def compute_incremental_pair_features(
    store: EvidenceStore,
    *,
    packet_id: str,
    model_input_version: str = "aec-pair-v1",
) -> IncrementalPairReport:
    """Compare every newly committed subject with every compatible prior one.

    This is intentionally exhaustive within each broad domain.  It is a
    streaming optimisation only: no Top-K gate, retrieval cutoff or early
    identity decision is introduced here.  Splink performs the one sealed
    whole-run scoring pass after all checkpoints are present.
    """

    records = _subjects(store)
    new_ids = sorted(
        row[0] for row in store.connection.execute(
            "SELECT subject_id FROM local_subjects WHERE packet_id = ? ORDER BY subject_id",
            [packet_id],
        ).fetchall()
    )
    existing = {
        (row[0], row[1])
        for row in store.connection.execute(
            "SELECT left_id, right_id FROM pair_features WHERE model_input_version = ?",
            [model_input_version],
        ).fetchall()
    }
    candidates = []
    for new_id in new_ids:
        left = records[new_id]
        for other_id, right in records.items():
            if other_id == new_id or right.domain != left.domain:
                continue
            pair = tuple(sorted((new_id, other_id)))
            if pair in existing:
                continue
            existing.add(pair)
            candidates.append(build_pair_feature(left, right))
    candidates.sort(key=lambda row: (row.left_id, row.right_id))
    if candidates:
        frame = pd.DataFrame.from_records([
            {
                "left_id": row.left_id, "right_id": row.right_id,
                "domain": row.domain,
                "features": json.dumps(asdict(row), ensure_ascii=False),
                "model_input_version": model_input_version,
            }
            for row in candidates
        ])
        store.connection.register("_incremental_pairs", frame)
        try:
            store.connection.execute(
                "INSERT INTO pair_features SELECT left_id, right_id, domain, features, "
                "model_input_version FROM _incremental_pairs"
            )
            audit_commit_seq = store.next_commit_seq()
            store.connection.execute(
                "INSERT OR REPLACE INTO pair_audit "
                "SELECT left_id, right_id, model_input_version, 'FEATURE_READY', ?, ? "
                "FROM _incremental_pairs",
                [packet_id, audit_commit_seq],
            )
        finally:
            store.connection.unregister("_incremental_pairs")
    return IncrementalPairReport(
        packet_id=packet_id,
        new_subject_count=len(new_ids),
        compatible_pair_count=len(candidates),
        inserted_pair_count=len(candidates),
        existing_pair_count=len(existing) - len(candidates),
    )
