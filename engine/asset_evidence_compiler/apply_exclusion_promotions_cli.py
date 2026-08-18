from __future__ import annotations

import argparse
import json
from pathlib import Path

from .exclusion_audit import apply_exclusion_promotions
from .store import EvidenceStore


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--run-directory", type=Path, required=True)
    parser.add_argument("--batch", type=Path, required=True)
    parser.add_argument("--receipt", type=Path, required=True)
    arguments = parser.parse_args()
    batch = json.loads(arguments.batch.read_text(encoding="utf-8"))
    receipt = json.loads(arguments.receipt.read_text(encoding="utf-8"))
    store = EvidenceStore(arguments.run_directory)
    store.initialize()
    reports = apply_exclusion_promotions(store, receipt=receipt, batch=batch)
    counts = store.connection.execute(
        "SELECT count(*) FROM local_subjects UNION ALL SELECT count(*) FROM appearances"
    ).fetchall()
    store.close()
    print(json.dumps({
        "promotions": reports,
        "subjectCount": int(counts[0][0]),
        "appearanceCount": int(counts[1][0]),
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
