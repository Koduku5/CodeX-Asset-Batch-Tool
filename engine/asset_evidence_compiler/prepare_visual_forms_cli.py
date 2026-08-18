from __future__ import annotations

import argparse
import json
from pathlib import Path

from .visual_form_prompt import build_visual_form_prompt


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--cases", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--case-id", action="append", default=[])
    arguments = parser.parse_args()
    arguments.output.mkdir(parents=True, exist_ok=True)
    count = 0
    for case_path in sorted(arguments.cases.glob("VF-*.json")):
        case = json.loads(case_path.read_text(encoding="utf-8"))
        if arguments.case_id and case["caseId"] not in arguments.case_id:
            continue
        (arguments.output / f"{case['caseId']}.txt").write_text(
            build_visual_form_prompt(case),
            encoding="utf-8",
        )
        count += 1
    print(count)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
