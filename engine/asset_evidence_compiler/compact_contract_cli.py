from __future__ import annotations

import argparse
import json
from pathlib import Path

from .compact_contract import compact_receipt, rehydrate_receipt


def _load(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def main() -> int:
    parser = argparse.ArgumentParser(description="Losslessly compact and verify Observation receipts")
    parser.add_argument("--packets", type=Path, required=True)
    parser.add_argument("--receipts", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    arguments = parser.parse_args()
    arguments.output.mkdir(parents=True, exist_ok=True)
    report: list[dict[str, object]] = []
    for receipt_path in sorted(
        path for path in arguments.receipts.glob("EP*-P*.json")
        if not path.name.endswith(".meta.json")
    ):
        packet_path = arguments.packets / receipt_path.name
        if not packet_path.exists():
            raise FileNotFoundError(f"packet is missing for {receipt_path.name}")
        receipt = _load(receipt_path)
        packet = _load(packet_path)
        compact = compact_receipt(receipt, packet)
        rehydrated = rehydrate_receipt(compact, packet)
        if rehydrated != receipt:
            raise ValueError(f"round-trip mismatch for {receipt_path.name}")
        compact_path = arguments.output / receipt_path.name
        compact_path.write_text(json.dumps(compact, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        report.append({
            "packetId": packet["packet_id"],
            "status": "exact",
            "fullBytes": receipt_path.stat().st_size,
            "compactBytes": compact_path.stat().st_size,
        })
    output = {
        "packetCount": len(report),
        "exactCount": sum(item["status"] == "exact" for item in report),
        "fullBytes": sum(int(item["fullBytes"]) for item in report),
        "compactBytes": sum(int(item["compactBytes"]) for item in report),
        "packets": report,
    }
    output["byteReductionRatio"] = round(
        1 - (output["compactBytes"] / output["fullBytes"]), 6
    ) if output["fullBytes"] else 0
    (arguments.output / "report.json").write_text(
        json.dumps(output, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(json.dumps(output, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
