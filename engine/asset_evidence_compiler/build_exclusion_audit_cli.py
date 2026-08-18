from __future__ import annotations

import argparse
import json
from pathlib import Path

from .exclusion_audit import build_exclusion_audit_batch, write_exclusion_audit
from .store import EvidenceStore


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--run-directory", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    arguments = parser.parse_args()
    store = EvidenceStore(arguments.run_directory)
    store.initialize()
    batch = build_exclusion_audit_batch(store)
    write_exclusion_audit(arguments.output, batch)
    store.close()
    print(json.dumps({
        "batchId": batch["batchId"],
        "exclusionCount": len(batch["exclusions"]),
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
