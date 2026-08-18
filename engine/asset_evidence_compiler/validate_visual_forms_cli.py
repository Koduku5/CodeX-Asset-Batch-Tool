from __future__ import annotations

import argparse
import json
from dataclasses import asdict
from pathlib import Path

from .visual_form_validation import validate_visual_form_receipt


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--cases", type=Path, required=True)
    parser.add_argument("--receipts", type=Path, required=True)
    arguments = parser.parse_args()
    reports = []
    for receipt_path in sorted(arguments.receipts.glob("VF-*.json")):
        if receipt_path.name.endswith(".meta.json"):
            continue
        receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
        case = json.loads(
            (arguments.cases / receipt_path.name).read_text(encoding="utf-8")
        )
        reports.append(asdict(validate_visual_form_receipt(receipt, case)))
    result = {
        "caseCount": len(reports),
        "formCount": sum(row["form_count"] for row in reports),
        "productionFormCount": sum(row["production_form_count"] for row in reports),
        "visualAppearanceCount": sum(row["visual_appearance_count"] for row in reports),
        "neutralAppearanceCount": sum(row["neutral_appearance_count"] for row in reports),
        "nonvisualAppearanceCount": sum(row["nonvisual_appearance_count"] for row in reports),
        "transitionCount": sum(row["transition_count"] for row in reports),
        "unresolvedCount": sum(row["unresolved_count"] for row in reports),
        "cases": reports,
    }
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
