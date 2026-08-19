from __future__ import annotations

import argparse
import hashlib
import json
from dataclasses import asdict
from pathlib import Path

from .incremental_pairs import compute_incremental_pair_features
from .ingestion import ingest_receipt
from .observation_delta import rehydrate_delta_receipt
from .observation_delta_v2 import rehydrate_delta_v2_receipt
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
    parser.add_argument(
        "--receipt-contract", choices=["full_v2", "delta_v1", "delta_v2"], default="full_v2"
    )
    arguments = parser.parse_args()
    packet = json.loads(arguments.packet.read_text(encoding="utf-8"))
    raw_receipt = json.loads(arguments.receipt.read_text(encoding="utf-8"))
    receipt = {
        "full_v2": lambda: raw_receipt,
        "delta_v1": lambda: rehydrate_delta_receipt(raw_receipt, packet),
        "delta_v2": lambda: rehydrate_delta_v2_receipt(raw_receipt, packet),
    }[arguments.receipt_contract]()
    store = EvidenceStore(arguments.run_directory)
    store.initialize()
    try:
        ingestion = ingest_receipt(
            store, receipt=receipt, packet=packet, source_sha256=arguments.source_sha256,
        )
        pairs = compute_incremental_pair_features(store, packet_id=ingestion.packet_id)
        checkpoint = {
            "packetId": ingestion.packet_id,
            "receiptSha256": _sha256(arguments.receipt),
            "sourceSha256": arguments.source_sha256,
            "receiptContract": arguments.receipt_contract,
            "ingestion": asdict(ingestion),
            "pairs": asdict(pairs),
        }
        store.connection.execute(
            "INSERT OR REPLACE INTO run_checkpoints VALUES (?, ?, ?, ?, current_timestamp)",
            [arguments.run_id, f"observation:{ingestion.packet_id}", json.dumps(checkpoint, ensure_ascii=False), ingestion.commit_seq],
        )
        print(json.dumps(checkpoint, ensure_ascii=False))
    finally:
        store.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
