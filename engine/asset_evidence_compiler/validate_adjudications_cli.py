from __future__ import annotations

import argparse
import json
from dataclasses import asdict
from pathlib import Path

from .adjudication_validation import validate_adjudication_receipt


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--components", type=Path, required=True)
    parser.add_argument("--receipts", type=Path, required=True)
    arguments = parser.parse_args()
    reports = []
    for receipt_path in sorted(arguments.receipts.glob("RC-*.json")):
        if receipt_path.name.endswith(".meta.json"):
            continue
        component_path = arguments.components / receipt_path.name
        receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
        component = json.loads(component_path.read_text(encoding="utf-8"))
        reports.append(asdict(validate_adjudication_receipt(receipt, component)))
    result = {
        "componentCount": len(reports),
        "memberCount": sum(report["member_count"] for report in reports),
        "entityGroupCount": sum(report["entity_group_count"] for report in reports),
        "relatedLinkCount": sum(report["related_link_count"] for report in reports),
        "unresolvedPairCount": sum(report["unresolved_pair_count"] for report in reports),
        "components": reports,
    }
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

