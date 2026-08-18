from __future__ import annotations

import argparse
import json
from dataclasses import asdict
from pathlib import Path

from .form_materialization import materialize_forms, write_form_materialization
from .store import EvidenceStore


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--run-directory", type=Path, required=True)
    parser.add_argument("--entity-run-id", required=True)
    parser.add_argument("--cases", type=Path, required=True)
    parser.add_argument("--adjudications", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--run-id", required=True)
    arguments = parser.parse_args()
    store = EvidenceStore(arguments.run_directory)
    store.initialize()
    forms, report = materialize_forms(
        store,
        entity_run_id=arguments.entity_run_id,
        cases_directory=arguments.cases,
        adjudications_directory=arguments.adjudications,
        run_id=arguments.run_id,
    )
    write_form_materialization(arguments.output, forms, report)
    store.close()
    print(json.dumps(asdict(report), ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
