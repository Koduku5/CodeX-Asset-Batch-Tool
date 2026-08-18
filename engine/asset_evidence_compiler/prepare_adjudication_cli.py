from __future__ import annotations

import argparse
from pathlib import Path

from .adjudication_prompt import build_adjudication_prompt


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--components", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--component-id", action="append", default=[])
    arguments = parser.parse_args()
    arguments.output.mkdir(parents=True, exist_ok=True)
    count = 0
    for component_path in sorted(arguments.components.glob("RC-*.json")):
        import json

        component = json.loads(component_path.read_text(encoding="utf-8"))
        if arguments.component_id and component["componentId"] not in arguments.component_id:
            continue
        if not any(
            edge["terminalState"] in {"AMBIGUOUS", "RELATED_ONLY"}
            for edge in component["scoredEdges"]
        ):
            continue
        (arguments.output / f"{component['componentId']}.txt").write_text(
            build_adjudication_prompt(component),
            encoding="utf-8",
        )
        count += 1
    print(count)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
