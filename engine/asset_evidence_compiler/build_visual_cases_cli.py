from __future__ import annotations

import argparse
import json
from dataclasses import asdict
from pathlib import Path

from .store import EvidenceStore
from .visual_case_builder import build_visual_cases, write_visual_cases


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--run-directory", type=Path, required=True)
    parser.add_argument("--entity-run-id", required=True)
    parser.add_argument("--output", type=Path, required=True)
    arguments = parser.parse_args()
    store = EvidenceStore(arguments.run_directory)
    store.initialize()
    cases, report = build_visual_cases(store, entity_run_id=arguments.entity_run_id)
    write_visual_cases(arguments.output, cases)
    store.close()
    print(json.dumps(asdict(report), ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
