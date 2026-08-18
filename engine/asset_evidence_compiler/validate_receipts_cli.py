from __future__ import annotations

import argparse
import json
from dataclasses import asdict
from pathlib import Path

from .receipt_validation import validate_receipt_files


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--packets", type=Path, required=True)
    parser.add_argument("--receipts", type=Path, required=True)
    arguments = parser.parse_args()

    reports = []
    for receipt_path in sorted(arguments.receipts.glob("EP*-P*.json")):
        if receipt_path.name.endswith(".meta.json"):
            continue
        packet_path = arguments.packets / receipt_path.name
        reports.append(asdict(validate_receipt_files(receipt_path, packet_path)))
    result = {
        "receiptCount": len(reports),
        "subjectCount": sum(report["subject_count"] for report in reports),
        "presenceCount": sum(report["presence_count"] for report in reports),
        "factCount": sum(report["fact_count"] for report in reports),
        "relationCount": sum(report["relation_count"] for report in reports),
        "changeEventCount": sum(report["change_event_count"] for report in reports),
        "exclusionCount": sum(report["exclusion_count"] for report in reports),
        "blockCount": sum(report["block_count"] for report in reports),
        "unresolvedBlockCount": sum(
            report["unresolved_block_count"] for report in reports
        ),
        "packets": reports,
    }
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

