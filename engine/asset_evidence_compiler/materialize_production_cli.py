from __future__ import annotations

import argparse
import json
from dataclasses import asdict
from pathlib import Path

from .production_materialization import (
    materialize_production_assets,
    write_production_assets,
)
from .store import EvidenceStore


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--run-directory", type=Path, required=True)
    parser.add_argument("--entity-run-id", required=True)
    parser.add_argument("--form-run-id", required=True)
    parser.add_argument("--batches", type=Path, required=True)
    parser.add_argument("--receipts", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--run-id", required=True)
    arguments = parser.parse_args()
    store = EvidenceStore(arguments.run_directory)
    store.initialize()
    assets, report = materialize_production_assets(
        store,
        entity_run_id=arguments.entity_run_id,
        form_run_id=arguments.form_run_id,
        batches_directory=arguments.batches,
        receipts_directory=arguments.receipts,
        run_id=arguments.run_id,
    )
    write_production_assets(arguments.output, assets, report)
    store.close()
    print(json.dumps(asdict(report), ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
