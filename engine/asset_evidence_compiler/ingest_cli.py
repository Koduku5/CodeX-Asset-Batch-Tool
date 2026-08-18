from __future__ import annotations

import argparse
import json
from dataclasses import asdict
from pathlib import Path

from .ingestion import ingest_run
from .store import EvidenceStore


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--parse-run", type=Path, required=True)
    parser.add_argument("--receipts", type=Path, required=True)
    parser.add_argument("--run-directory", type=Path, required=True)
    arguments = parser.parse_args()

    store = EvidenceStore(arguments.run_directory)
    store.initialize()
    reports = ingest_run(
        store,
        parse_directory=arguments.parse_run,
        receipt_directory=arguments.receipts,
    )
    counts = {
        table: int(store.connection.execute(f"SELECT count(*) FROM {table}").fetchone()[0])
        for table in [
            "blocks",
            "receipts",
            "local_subjects",
            "appearances",
            "facts",
            "relations",
            "change_events",
            "exclusions",
        ]
    }
    result = {
        "schemaVersion": 1,
        "runDirectory": str(arguments.run_directory.resolve()),
        "packets": [asdict(report) for report in reports],
        "counts": counts,
    }
    store.close()
    print(json.dumps(result, ensure_ascii=False, indent=2, default=asdict))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

