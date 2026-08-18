from __future__ import annotations

import argparse
import json
from dataclasses import asdict
from pathlib import Path

from .component_builder import build_resolution_components, write_resolution_components
from .store import EvidenceStore


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--run-directory", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--model-version", default="splink-seeded-v1")
    arguments = parser.parse_args()
    store = EvidenceStore(arguments.run_directory)
    store.initialize()
    components, report = build_resolution_components(
        store,
        model_version=arguments.model_version,
    )
    write_resolution_components(arguments.output, components)
    store.close()
    print(json.dumps(asdict(report), ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

