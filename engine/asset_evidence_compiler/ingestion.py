from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .normalization import normalize_surface
from .receipt_validation import ReceiptValidationReport, validate_observation_receipt
from .store import EvidenceStore


_PACKET_LINE = re.compile(r"^\[([^\]]+)](.*)$")
_DIALOGUE = re.compile(r"^([^：:]{1,40})[：:](.*)$")


@dataclass(frozen=True, slots=True)
class IngestionReport:
    packet_id: str
    commit_seq: int
    skipped: bool
    validation: ReceiptValidationReport


def _payload_sha256(value: dict[str, Any]) -> str:
    canonical = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _global_id(packet_id: str, local_key: str) -> str:
    return f"{packet_id}:{local_key}"


def _packet_blocks(packet: dict[str, Any]) -> list[dict[str, Any]]:
    metadata = packet.get("block_metadata")
    if isinstance(metadata, list):
        rows = []
        rendered_lines = []
        for item in metadata:
            if not isinstance(item, dict):
                raise ValueError("Malformed packet block metadata")
            block_id = item.get("block_id")
            if not isinstance(block_id, str) or "-B" not in block_id:
                raise ValueError("Malformed packet block metadata ID")
            scene_id, ordinal_text = block_id.rsplit("-B", 1)
            source_text = item.get("source_text", item.get("raw_text", ""))
            if (
                item.get("scene_id") != scene_id
                or int(item.get("ordinal", 0)) != int(ordinal_text)
                or int(item.get("episode", 0)) != int(packet["episode"])
                or not isinstance(source_text, str)
            ):
                raise ValueError("Packet block metadata provenance mismatch")
            rendered_lines.append(f"[{block_id}]{source_text}")
            rows.append({
                "block_id": block_id,
                "episode": int(item["episode"]),
                "scene_id": item["scene_id"],
                "ordinal": int(item["ordinal"]),
                "block_type": item["block_type"],
                "speaker": item.get("speaker"),
                # Preserve the exact source line, including △/▲ and speaker cue.
                "raw_text": source_text,
            })
        if [row["block_id"] for row in rows] != packet["block_ids"]:
            raise ValueError("Packet block metadata does not match packet block_ids")
        if rendered_lines != packet["text"].splitlines():
            raise ValueError("Packet block metadata text does not match rendered packet")
        return rows

    rows: list[dict[str, Any]] = []
    for line in packet["text"].splitlines():
        match = _PACKET_LINE.match(line)
        if not match:
            raise ValueError(f"Malformed packet line: {line[:80]}")
        block_id, content = match.groups()
        scene_id = block_id.rsplit("-B", 1)[0]
        ordinal = int(block_id.rsplit("-B", 1)[1])
        speaker = None
        if content.startswith("【") and content.endswith("】"):
            block_type = "scene_heading"
            raw_text = content[1:-1]
        else:
            dialogue = _DIALOGUE.match(content)
            if dialogue:
                block_type = "dialogue"
                speaker = dialogue.group(1).strip()
                raw_text = dialogue.group(2).strip()
            else:
                block_type = "action"
                raw_text = content
        rows.append(
            {
                "block_id": block_id,
                "episode": int(packet["episode"]),
                "scene_id": scene_id,
                "ordinal": ordinal,
                "block_type": block_type,
                "speaker": speaker,
                "raw_text": raw_text,
            }
        )
    if [row["block_id"] for row in rows] != packet["block_ids"]:
        raise ValueError("Rendered packet blocks do not match packet block_ids")
    return rows


def _ingest_semantics(
    connection: Any,
    *,
    packet_id: str,
    receipt: dict[str, Any],
    source_sha256: str,
    semantic: dict[str, Any],
    assertions: list[dict[str, Any]],
    resolutions: list[dict[str, Any]],
    agent_provenance: dict[str, Any],
    commit_seq: int,
) -> None:
    """Persist the immutable semantic audit graph in the observation txn."""

    subject_keys = {str(row["subjectKey"]) for row in receipt["subjects"]}

    def subject_id(local_key: object) -> str | None:
        if local_key is None:
            return None
        key = str(local_key)
        if key not in subject_keys:
            raise ValueError(f"semantic row references unknown subject: {key}")
        return _global_id(packet_id, key)

    block_sources = {
        str(row["blockId"]): str(row["sourceText"])
        for row in semantic.get("blocks") or []
    }
    spans = [
        *(semantic.get("clauses") or []),
        *(semantic.get("events") or []),
        *(semantic.get("arguments") or []),
    ]
    span_ids = {str(row["spanId"]) for row in spans}
    if len(span_ids) != len(spans):
        raise ValueError("semantic spans contain duplicate IDs")
    span_rows = []
    for row in spans:
        block_id = str(row["blockId"])
        source = block_sources.get(block_id)
        start = int(row["sourceStart"])
        end = int(row["sourceEnd"])
        if source is None or not (0 <= start <= end <= len(source)):
            raise ValueError(f"semantic span is outside its Block: {row['spanId']}")
        parent = row.get("parentSpanId")
        if parent is not None and str(parent) not in span_ids:
            raise ValueError(f"semantic span parent is missing: {row['spanId']}")
        span_rows.append((
            str(row["spanId"]), block_id,
            None if parent is None else str(parent),
            str(row["spanKind"]), int(row["ordinal"]), start, end,
            int(row["semanticStart"]), int(row["semanticEnd"]),
            subject_id(row.get("subjectKey")), row.get("candidateKey"),
            row.get("role"), str(row.get("producer") or "COMPILER"),
            json.dumps(row.get("diagnostics") or [], ensure_ascii=False),
            int(semantic["clauseEvidenceVersion"]), commit_seq,
        ))
    connection.executemany(
        "INSERT INTO semantic_spans "
        "(span_id, block_id, parent_span_id, span_kind, ordinal, source_start, source_end, "
        "semantic_start, semantic_end, subject_id, candidate_key, role, producer, "
        "diagnostics, compiler_version, commit_seq) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        span_rows,
    )

    assertion_rows = []
    for row in assertions:
        producer = str(row["producer"])
        provenance = (
            dict(agent_provenance)
            if producer == "AGENT"
            else {
                "sourceSha256": source_sha256,
                "producerVersion": row["producerVersion"],
            }
        )
        assertion_rows.append((
            str(row["assertionId"]), str(row["spanId"]),
            subject_id(row.get("subjectKey")), str(row["predicate"]),
            str(row["value"]), str(row["stance"]), producer,
            str(row["authority"]),
            json.dumps(provenance, ensure_ascii=False, sort_keys=True),
            str(row["producerVersion"]),
            agent_provenance.get("inputSha256") if producer == "AGENT" else None,
            agent_provenance.get("payloadSha256") if producer == "AGENT" else None,
            commit_seq,
        ))
    if assertion_rows:
        connection.executemany(
            "INSERT INTO semantic_assertions "
            "(assertion_id, span_id, subject_id, predicate, value, stance, producer, "
            "authority, producer_ref, producer_version, input_sha256, payload_sha256, "
            "commit_seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            assertion_rows,
        )

    resolution_rows = []
    for row in resolutions:
        resolved_subject_id = subject_id(row.get("subjectKey"))
        scope_key = resolved_subject_id or "$event"
        resolution_rows.append((
            str(row["eventId"]), scope_key, resolved_subject_id,
            str(row["predicate"]), str(row["status"]),
            list(row["resolvedValues"]), list(row["supportAssertionIds"]),
            list(row["refuteAssertionIds"]), list(row["overriddenAssertionIds"]),
            str(row["reasonCode"]), int(row["resolverVersion"]), commit_seq,
        ))
    if resolution_rows:
        connection.executemany(
            "INSERT INTO semantic_resolutions "
            "(event_id, scope_key, subject_id, predicate, status, resolved_values, "
            "support_assertion_ids, refute_assertion_ids, overridden_assertion_ids, "
            "reason_code, resolver_version, commit_seq) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            resolution_rows,
        )


def ingest_receipt(
    store: EvidenceStore,
    *,
    receipt: dict[str, Any],
    packet: dict[str, Any],
    source_sha256: str,
    semantic: dict[str, Any] | None = None,
    semantic_assertions: list[dict[str, Any]] | None = None,
    semantic_resolutions: list[dict[str, Any]] | None = None,
    agent_provenance: dict[str, Any] | None = None,
    commit_seq: int | None = None,
    manage_transaction: bool = True,
    reconcile_fts: bool = True,
) -> IngestionReport:
    validation = validate_observation_receipt(receipt, packet)
    packet_id = validation.packet_id
    payload_sha256 = _payload_sha256(receipt)
    existing = store.connection.execute(
        "SELECT payload_sha256, commit_seq FROM receipts WHERE receipt_id = ?",
        [packet_id],
    ).fetchone()
    if existing:
        if existing[0] != payload_sha256:
            raise ValueError(f"Receipt {packet_id} changed after it was committed")
        # A previous process may have crashed after the DuckDB transaction and
        # before the derived SQLite index committed.  Replay repairs that gap
        # without re-ingesting the authoritative receipt.
        if reconcile_fts:
            store.reconcile_fts(up_to_commit_seq=int(existing[1]))
        return IngestionReport(packet_id, int(existing[1]), True, validation)

    commit_seq = int(commit_seq) if commit_seq is not None else store.next_commit_seq()
    blocks = _packet_blocks(packet)
    subjects_by_key = {row["subjectKey"]: row for row in receipt["subjects"]}
    relation_anchors: dict[str, list[str]] = {key: [] for key in subjects_by_key}
    for relation in receipt["relations"]:
        source = relation["sourceSubjectKey"]
        target = relation["targetSubjectKey"]
        relation_anchors[source].extend(
            [relation["predicate"], subjects_by_key[target]["preferredSurface"]]
        )
        relation_anchors[target].extend(
            [relation["predicate"], subjects_by_key[source]["preferredSurface"]]
        )

    connection = store.connection
    if manage_transaction:
        connection.execute("BEGIN TRANSACTION")
    try:
        connection.executemany(
            "INSERT INTO blocks "
            "(block_id, episode, scene_id, ordinal, block_type, speaker, raw_text, commit_seq) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            [
                (
                    block["block_id"],
                    block["episode"],
                    block["scene_id"],
                    block["ordinal"],
                    block["block_type"],
                    block["speaker"],
                    block["raw_text"],
                    commit_seq,
                )
                for block in blocks
            ],
        )
        if semantic is not None:
            _ingest_semantics(
                connection,
                packet_id=packet_id,
                receipt=receipt,
                source_sha256=source_sha256,
                semantic=semantic,
                assertions=semantic_assertions or [],
                resolutions=semantic_resolutions or [],
                agent_provenance=agent_provenance or {},
                commit_seq=commit_seq,
            )
        visual_subject_keys = {
            presence["subjectKey"]
            for presence in receipt["presences"]
            if presence["presenceMode"] in {"direct", "clear_media"}
        }
        for subject in receipt["subjects"]:
            subject_id = _global_id(packet_id, subject["subjectKey"])
            aliases = [
                subject["preferredSurface"],
                *(alias["text"] for alias in subject["aliases"]),
            ]
            identity_anchors = [anchor["text"] for anchor in subject["identityAnchors"]]
            attributes = {
                "aliases": subject["aliases"],
                "identityAnchors": subject["identityAnchors"],
                "visibilityClass": (
                    "visual_candidate"
                    if subject["subjectKey"] in visual_subject_keys
                    else "reference_only"
                ),
            }
            connection.execute(
                """
                INSERT INTO local_subjects
                (subject_id, packet_id, episode, scene_id, domain, surface,
                 normalized_surface, aliases, identity_anchors, relation_anchors,
                 evidence_block_ids, source_category, attributes, commit_seq)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                [
                    subject_id,
                    packet_id,
                    int(packet["episode"]),
                    subject["evidenceBlockIds"][0].rsplit("-B", 1)[0],
                    subject["domain"],
                    subject["preferredSurface"],
                    normalize_surface(subject["preferredSurface"]),
                    list(dict.fromkeys(aliases)),
                    list(dict.fromkeys(identity_anchors)),
                    list(dict.fromkeys(relation_anchors[subject["subjectKey"]])),
                    subject["evidenceBlockIds"],
                    subject["sourceCategory"],
                    json.dumps(attributes, ensure_ascii=False),
                    commit_seq,
                ],
            )

        for presence in receipt["presences"]:
            appearance_id = _global_id(packet_id, presence["presenceKey"])
            connection.execute(
                "INSERT INTO appearances "
                "(appearance_id, subject_id, episode, scene_id, order_in_episode, "
                "presence_mode, requires_independent_reference, production_reason, "
                "visual_facts, evidence_block_ids, commit_seq) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [
                    appearance_id,
                    _global_id(packet_id, presence["subjectKey"]),
                    int(packet["episode"]),
                    presence["sceneId"],
                    presence["orderInPacket"],
                    presence["presenceMode"],
                    presence["requiresIndependentReference"],
                    presence["productionReason"],
                    [fact["statement"] for fact in presence["visualFacts"]],
                    presence["evidenceBlockIds"],
                    commit_seq,
                ],
            )
            if presence["visualFacts"]:
                connection.executemany(
                    "INSERT INTO appearance_visual_cues "
                    "(appearance_id, cue_ordinal, dimension, form_relevant, statement, "
                    "evidence_block_ids, commit_seq) VALUES (?, ?, ?, ?, ?, ?, ?)",
                    [
                        (
                            appearance_id,
                            ordinal,
                            fact["dimension"],
                            bool(fact["formRelevant"]),
                            fact["statement"],
                            fact["evidenceBlockIds"],
                            commit_seq,
                        )
                        for ordinal, fact in enumerate(presence["visualFacts"], 1)
                    ],
                )
        for fact in receipt["facts"]:
            connection.execute(
                "INSERT INTO facts "
                "(fact_id, subject_id, fact_kind, predicate, statement, evidence_block_ids, "
                "valid_from_episode, valid_to_episode, commit_seq) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [
                    _global_id(packet_id, fact["factKey"]),
                    None
                    if fact["subjectKey"] is None
                    else _global_id(packet_id, fact["subjectKey"]),
                    fact["kind"],
                    fact["predicate"],
                    fact["statement"],
                    fact["evidenceBlockIds"],
                    int(packet["episode"]),
                    None,
                    commit_seq,
                ],
            )
        for relation in receipt["relations"]:
            connection.execute(
                "INSERT INTO relations "
                "(relation_id, source_subject_id, predicate, target_subject_id, statement, "
                "evidence_block_ids, commit_seq) VALUES (?, ?, ?, ?, ?, ?, ?)",
                [
                    _global_id(packet_id, relation["relationKey"]),
                    _global_id(packet_id, relation["sourceSubjectKey"]),
                    relation["predicate"],
                    _global_id(packet_id, relation["targetSubjectKey"]),
                    relation["statement"],
                    relation["evidenceBlockIds"],
                    commit_seq,
                ],
            )
        for event in receipt["changeEvents"]:
            connection.execute(
                "INSERT INTO change_events "
                "(event_id, subject_id, change_kind, statement, evidence_block_ids, commit_seq) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                [
                    _global_id(packet_id, event["eventKey"]),
                    _global_id(packet_id, event["subjectKey"]),
                    event["changeKind"],
                    event["statement"],
                    event["evidenceBlockIds"],
                    commit_seq,
                ],
            )
        for index, exclusion in enumerate(receipt["exclusions"], 1):
            connection.execute(
                "INSERT INTO exclusions "
                "(exclusion_id, packet_id, item, reason, evidence_block_ids, commit_seq) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                [
                    f"{packet_id}:EX{index:04d}",
                    packet_id,
                    exclusion["item"],
                    exclusion["reason"],
                    exclusion["evidenceBlockIds"],
                    commit_seq,
                ],
            )
        connection.execute(
            "INSERT INTO receipts(receipt_id, packet_id, payload_sha256, source_sha256, commit_seq) "
            "VALUES (?, ?, ?, ?, ?)",
            [packet_id, packet_id, payload_sha256, source_sha256, commit_seq],
        )
        store.enqueue_fts(
            commit_seq=commit_seq,
            evidence=[
                *((block["block_id"], "block", block["raw_text"]) for block in blocks),
                *((_global_id(packet_id, fact["factKey"]), "fact", fact["statement"])
                  for fact in receipt["facts"]),
            ],
            surfaces=[
                *(
                    (_global_id(packet_id, subject["subjectKey"]), subject["preferredSurface"])
                    for subject in receipt["subjects"]
                ),
                *(
                    (_global_id(packet_id, subject["subjectKey"]), alias["text"])
                    for subject in receipt["subjects"]
                    for alias in subject["aliases"]
                ),
            ],
        )
        if manage_transaction:
            connection.execute("COMMIT")
    except Exception:
        if manage_transaction:
            connection.execute("ROLLBACK")
        raise

    if reconcile_fts:
        store.reconcile_fts(up_to_commit_seq=commit_seq)
    return IngestionReport(packet_id, commit_seq, False, validation)


def ingest_run(
    store: EvidenceStore,
    *,
    parse_directory: str | Path,
    receipt_directory: str | Path,
) -> list[IngestionReport]:
    parse_root = Path(parse_directory)
    receipt_root = Path(receipt_directory)
    manifest = json.loads((parse_root / "manifest.json").read_text(encoding="utf-8"))
    store.connection.execute(
        "INSERT INTO engine_meta(key, value) VALUES ('source_manifest', ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [json.dumps(manifest, ensure_ascii=False)],
    )
    reports = []
    for packet_descriptor in manifest["packets"]:
        packet_id = packet_descriptor["packetId"]
        packet = json.loads(
            (parse_root / "packets" / f"{packet_id}.json").read_text(encoding="utf-8")
        )
        receipt = json.loads(
            (receipt_root / f"{packet_id}.json").read_text(encoding="utf-8")
        )
        reports.append(
            ingest_receipt(
                store,
                receipt=receipt,
                packet=packet,
                source_sha256=manifest["sourceSha256"],
            )
        )
    return reports
