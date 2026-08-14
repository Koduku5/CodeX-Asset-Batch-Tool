"""Validate one resolver-Agent receipt against its script-built case package."""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

LIB_DIR = Path(__file__).resolve().parents[1] / "lib"
if str(LIB_DIR) not in sys.path:
    sys.path.insert(0, str(LIB_DIR))

from asset_coreference import AssetCoreferenceError, validate_case_decision  # noqa: E402
from pipeline_protocol import ProtocolError, atomic_write_json, read_json  # noqa: E402
from screenplay_storage_layout import ScreenplayStorageLayoutError, resolve_screenplay_cache_root  # noqa: E402
from screenplay_sources import canonical_json_sha256  # noqa: E402


MAX_DECISION_BYTES = 1024 * 1024


class UserError(Exception):
    pass


def fail(message: str) -> None:
    raise UserError(message)


def main() -> None:
    if len(sys.argv) != 3:
        fail("用法：write_coreference_decision.py <project-root> <case-id>")
    root, case_id = Path(sys.argv[1]).resolve(strict=True), sys.argv[2]
    if not re.fullmatch(r"CASE-[a-f0-9]{16}", case_id):
        fail("case-id 无效")
    try:
        cache = resolve_screenplay_cache_root(root)
    except ScreenplayStorageLayoutError as exc:
        fail(str(exc))
    case = read_json(cache / "身份案件" / f"{case_id}.json")
    manifest = read_json(cache / "身份案件清单.json")
    manifest_items = {
        item.get("caseId"): item for item in manifest.get("cases", [])
        if isinstance(item, dict)
    } if isinstance(manifest, dict) else {}
    manifest_item = manifest_items.get(case_id)
    if not isinstance(manifest_item, dict):
        fail("case-id 不属于当前身份与视觉形态案件清单")
    if manifest_item.get("caseSha256") != canonical_json_sha256(case):
        fail("身份与视觉形态案件内容与当前清单指纹不一致")
    payload = sys.stdin.buffer.read(MAX_DECISION_BYTES + 1)
    if not payload or len(payload) > MAX_DECISION_BYTES:
        fail("身份与视觉形态消解回执大小无效")
    try:
        decision = json.loads(payload.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        fail("身份与视觉形态消解回执不是有效 UTF-8 JSON")
    normalized = validate_case_decision(decision, case)
    atomic_write_json(cache / "身份回执" / f"{case_id}.json", {
        **normalized, "caseSha256": manifest_item["caseSha256"],
    })
    print(json.dumps({"ok": True, "caseId": case_id}, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (UserError, AssetCoreferenceError, ProtocolError, OSError) as exc:
        print(f"错误：{exc}", file=sys.stderr)
        raise SystemExit(1) from None
