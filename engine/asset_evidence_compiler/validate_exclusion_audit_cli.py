from __future__ import annotations

import argparse
import json
from dataclasses import asdict
from pathlib import Path

from .exclusion_audit import validate_exclusion_audit_receipt


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--batch", type=Path, required=True)
    parser.add_argument("--receipt", type=Path, required=True)
    arguments = parser.parse_args()
    batch = json.loads(arguments.batch.read_text(encoding="utf-8"))
    receipt = json.loads(arguments.receipt.read_text(encoding="utf-8"))
    print(json.dumps(
        asdict(validate_exclusion_audit_receipt(receipt, batch)),
        ensure_ascii=False,
        indent=2,
    ))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
