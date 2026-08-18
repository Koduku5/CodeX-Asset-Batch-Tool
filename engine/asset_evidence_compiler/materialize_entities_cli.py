from __future__ import annotations

import argparse
import json
from dataclasses import asdict
from pathlib import Path

from .entity_materialization import materialize_entities, write_entity_materialization
from .store import EvidenceStore


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--run-directory", type=Path, required=True)
    parser.add_argument("--components", type=Path, required=True)
    parser.add_argument("--adjudications", type=Path, action="append", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--run-id", required=True)
    parser.add_argument("--model-version", default="splink-seeded-v1")
    parser.add_argument("--solver-version", default="cp-sat-entity-v1")
    arguments = parser.parse_args()
    store = EvidenceStore(arguments.run_directory)
    store.initialize()
    entities, report = materialize_entities(
        store,
        components_directory=arguments.components,
        adjudication_directories=arguments.adjudications,
        run_id=arguments.run_id,
        model_version=arguments.model_version,
        solver_version=arguments.solver_version,
    )
    write_entity_materialization(arguments.output, entities, report)
    store.close()
    print(json.dumps(asdict(report), ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
