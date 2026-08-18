from __future__ import annotations

import argparse
import json
from pathlib import Path

from .production_decision import build_production_batches, write_production_batches
from .store import EvidenceStore


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--run-directory", type=Path, required=True)
    parser.add_argument("--entity-run-id", required=True)
    parser.add_argument("--form-run-id", required=True)
    parser.add_argument("--output", type=Path, required=True)
    arguments = parser.parse_args()
    store = EvidenceStore(arguments.run_directory)
    store.initialize()
    batches = build_production_batches(
        store,
        entity_run_id=arguments.entity_run_id,
        form_run_id=arguments.form_run_id,
    )
    write_production_batches(arguments.output, batches)
    store.close()
    print(json.dumps({
        "batchCount": len(batches),
        "entityCount": sum(len(batch["entities"]) for batch in batches),
        "batches": [
            {
                "batchId": batch["batchId"],
                "entityCount": len(batch["entities"]),
            }
            for batch in batches
        ],
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
