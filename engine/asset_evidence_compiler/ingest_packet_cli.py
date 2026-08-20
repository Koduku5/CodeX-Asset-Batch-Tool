from __future__ import annotations

import argparse
import hashlib
import json
from dataclasses import asdict
from pathlib import Path

from .incremental_pairs import compute_incremental_pair_features
from .ingestion import ingest_receipt
from .clause_evidence import SEMANTIC_SCHEMA_VERSION, compile_packet_semantics
from .observation_delta_v3 import rehydrate_delta_v3_receipt
from .observation_input import build_deterministic_ledger
from .store import EvidenceStore


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--packet", type=Path, required=True)
    parser.add_argument("--receipt", type=Path, required=True)
    parser.add_argument("--run-directory", type=Path, required=True)
    parser.add_argument("--run-id", required=True)
    parser.add_argument("--source-sha256", required=True)
    arguments = parser.parse_args()
    packet = json.loads(arguments.packet.read_text(encoding="utf-8"))
    raw_receipt = json.loads(arguments.receipt.read_text(encoding="utf-8"))
    ledger = build_deterministic_ledger(packet)
    semantic = compile_packet_semantics(
        packet["block_metadata"],
        candidate_mentions=ledger["candidateMentions"],
    )
    resolved = rehydrate_delta_v3_receipt(raw_receipt, packet, semantic=semantic)
    store = EvidenceStore(arguments.run_directory)
    store.initialize()
    store.initialize_semantic_schema(SEMANTIC_SCHEMA_VERSION)
    try:
        ingestion = ingest_receipt(
            store,
            receipt=resolved.receipt,
            packet=packet,
            source_sha256=arguments.source_sha256,
            semantic=resolved.semantic,
            semantic_assertions=resolved.assertions,
            semantic_resolutions=resolved.resolutions,
            agent_provenance={
                "runId": arguments.run_id,
                "stage": "observation",
                "itemId": packet["packet_id"],
                "inputSha256": _sha256(arguments.packet),
                "payloadSha256": _sha256(arguments.receipt),
            },
        )
        pairs = compute_incremental_pair_features(store, packet_id=ingestion.packet_id)
        checkpoint = {
            "packetId": ingestion.packet_id,
            "receiptSha256": _sha256(arguments.receipt),
            "sourceSha256": arguments.source_sha256,
            "receiptContract": "delta_v3",
            "ingestion": asdict(ingestion),
            "pairs": asdict(pairs),
        }
        store.connection.execute(
            "INSERT OR REPLACE INTO run_checkpoints "
            "(run_id, checkpoint_key, payload, commit_seq, completed_at) "
            "VALUES (?, ?, ?, ?, current_timestamp)",
            [arguments.run_id, f"observation:{ingestion.packet_id}", json.dumps(checkpoint, ensure_ascii=False), ingestion.commit_seq],
        )
        print(json.dumps(checkpoint, ensure_ascii=False))
    finally:
        store.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
