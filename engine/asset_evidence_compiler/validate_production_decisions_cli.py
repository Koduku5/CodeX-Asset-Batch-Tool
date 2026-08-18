from __future__ import annotations

import argparse
import json
from dataclasses import asdict
from pathlib import Path

from .production_decision import validate_production_receipt


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--batches", type=Path, required=True)
    parser.add_argument("--receipts", type=Path, required=True)
    arguments = parser.parse_args()
    reports = []
    for batch_path in sorted(arguments.batches.glob("PRODUCTION-*.json")):
        if batch_path.name.endswith(".meta.json"):
            continue
        receipt_path = arguments.receipts / batch_path.name
        batch = json.loads(batch_path.read_text(encoding="utf-8"))
        receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
        reports.append(asdict(validate_production_receipt(receipt, batch)))
    route_counts: dict[str, int] = {}
    for report in reports:
        for route, count in report["route_counts"].items():
            route_counts[route] = route_counts.get(route, 0) + count
    print(json.dumps({
        "batchCount": len(reports),
        "entityCount": sum(row["entity_count"] for row in reports),
        "includedCount": sum(row["included_count"] for row in reports),
        "excludedCount": sum(row["excluded_count"] for row in reports),
        "transferredFormCount": sum(row["transferred_form_count"] for row in reports),
        "unresolvedCount": sum(row["unresolved_count"] for row in reports),
        "routeCounts": dict(sorted(route_counts.items())),
        "batches": reports,
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
