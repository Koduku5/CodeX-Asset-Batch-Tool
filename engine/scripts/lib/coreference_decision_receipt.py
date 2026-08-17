"""Shared validation and persistence for Resolver case receipts."""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

from asset_coreference_contracts import AssetCoreferenceError
from asset_coreference_decisions import validate_case_decision
from asset_coreference_storage import (
    CoreferenceStorageError,
    ensure_coreference_cache_layout,
)
from pipeline_protocol import ProtocolError, atomic_write_json, read_json
from screenplay_storage_layout import (
    ScreenplayStorageLayoutError,
    resolve_screenplay_cache_root,
)
from screenplay_sources import canonical_json_sha256


MAX_DECISION_BYTES = 1024 * 1024


class CoreferenceDecisionReceiptError(Exception):
    pass


_WRITER_CONFIGS = {
    "first": {
        "usage": "write_coreference_decision.py <project-root> <case-id>",
        "caseIdPattern": r"CASE-[a-f0-9]{16}",
        "inputPath": "resolver_inputs",
        "receiptPath": "resolver_receipts",
        "manifestPath": "resolver_manifest",
        "stageLabel": "身份与视觉形态案件",
        "receiptLabel": "身份与视觉形态消解回执",
        "round": None,
    },
    "residual": {
        "usage": "write_residual_coreference_decision.py <project-root> <case-id>",
        "caseIdPattern": r"RCASE-[a-f0-9]{16}",
        "inputPath": "residual_resolver_inputs",
        "receiptPath": "residual_resolver_receipts",
        "manifestPath": "residual_resolver_manifest",
        "stageLabel": "第二轮案件",
        "receiptLabel": "第二轮消解回执",
        "round": 1,
    },
}


def save_case_decision_receipt(
    *,
    case_id: str,
    case_path: Path,
    receipt_path: Path,
    manifest_path: Path,
    payload: bytes,
    stage_label: str,
    receipt_label: str,
    expected_round: int | None = None,
) -> None:
    case = read_json(case_path)
    manifest = read_json(manifest_path)
    descriptors = {
        item.get("caseId"): item
        for item in manifest.get("cases", [])
        if isinstance(item, dict)
    } if isinstance(manifest, dict) else {}
    descriptor = descriptors.get(case_id)
    if not isinstance(descriptor, dict):
        raise CoreferenceDecisionReceiptError(
            f"case-id 不属于当前{stage_label}清单",
        )
    if expected_round is not None and descriptor.get("round") != expected_round:
        raise CoreferenceDecisionReceiptError(
            f"case-id 不属于当前{stage_label}清单",
        )
    if descriptor.get("caseSha256") != canonical_json_sha256(case):
        raise CoreferenceDecisionReceiptError(f"{stage_label}内容与当前清单指纹不一致")
    if not payload or len(payload) > MAX_DECISION_BYTES:
        raise CoreferenceDecisionReceiptError(f"{receipt_label}大小无效")
    try:
        decision = json.loads(payload.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise CoreferenceDecisionReceiptError(
            f"{receipt_label}不是有效 UTF-8 JSON",
        ) from None
    normalized = validate_case_decision(decision, case)
    atomic_write_json(receipt_path, {
        **normalized,
        "caseSha256": descriptor["caseSha256"],
    })


def run_case_decision_writer_cli(kind: str) -> None:
    config = _WRITER_CONFIGS[kind]
    try:
        if len(sys.argv) != 3:
            raise CoreferenceDecisionReceiptError(f"用法：{config['usage']}")
        root, case_id = Path(sys.argv[1]).resolve(strict=True), sys.argv[2]
        if not re.fullmatch(str(config["caseIdPattern"]), case_id):
            raise CoreferenceDecisionReceiptError("case-id 无效")
        cache = resolve_screenplay_cache_root(root)
        paths = ensure_coreference_cache_layout(cache)
        filename = f"{case_id}.json"
        save_case_decision_receipt(
            case_id=case_id,
            case_path=getattr(paths, str(config["inputPath"])) / filename,
            receipt_path=getattr(paths, str(config["receiptPath"])) / filename,
            manifest_path=getattr(paths, str(config["manifestPath"])),
            payload=sys.stdin.buffer.read(MAX_DECISION_BYTES + 1),
            stage_label=str(config["stageLabel"]),
            receipt_label=str(config["receiptLabel"]),
            expected_round=config["round"],
        )
        receipt = {"ok": True, "caseId": case_id}
        if config["round"] is not None:
            receipt["round"] = config["round"]
        print(json.dumps(receipt, ensure_ascii=False))
    except (
        AssetCoreferenceError,
        CoreferenceDecisionReceiptError,
        CoreferenceStorageError,
        ProtocolError,
        ScreenplayStorageLayoutError,
        OSError,
    ) as exc:
        print(f"错误：{exc}", file=sys.stderr)
        raise SystemExit(1) from None


__all__ = [
    "CoreferenceDecisionReceiptError", "MAX_DECISION_BYTES",
    "run_case_decision_writer_cli", "save_case_decision_receipt",
]
