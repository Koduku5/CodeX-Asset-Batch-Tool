"""Validate and atomically save one recall-and-alias Scout receipt."""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

LIB_DIR = Path(__file__).resolve().parents[1] / "lib"
if str(LIB_DIR) not in sys.path:
    sys.path.insert(0, str(LIB_DIR))

from asset_coreference import AssetCoreferenceError, validate_semantic_bridge_decision  # noqa: E402
from asset_coreference_storage import (  # noqa: E402
    CoreferenceStorageError, ensure_coreference_cache_layout,
)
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
        fail("用法：write_semantic_bridge_decision.py <project-root> <bridge-id>")
    root, bridge_id = Path(sys.argv[1]).resolve(strict=True), sys.argv[2]
    if not re.fullmatch(r"BRIDGE-[a-f0-9]{16}", bridge_id):
        fail("bridge-id 无效")
    try:
        cache = resolve_screenplay_cache_root(root)
        coreference_paths = ensure_coreference_cache_layout(cache)
    except (CoreferenceStorageError, ScreenplayStorageLayoutError) as exc:
        fail(str(exc))
    package = read_json(coreference_paths.scout_inputs / f"{bridge_id}.json")
    manifest = read_json(coreference_paths.scout_manifest)
    manifest_items = {
        item.get("bridgeId"): item for item in manifest.get("packages", [])
        if isinstance(item, dict)
    } if isinstance(manifest, dict) else {}
    manifest_item = manifest_items.get(bridge_id)
    if not isinstance(manifest_item, dict):
        fail("bridge-id 不属于当前语义补漏清单")
    if manifest_item.get("bridgeSha256") != canonical_json_sha256(package):
        fail("语义补漏案件内容与当前清单指纹不一致")
    payload = sys.stdin.buffer.read(MAX_DECISION_BYTES + 1)
    if not payload or len(payload) > MAX_DECISION_BYTES:
        fail("语义补漏回执大小无效")
    try:
        decision = json.loads(payload.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        fail("语义补漏回执不是有效 UTF-8 JSON")
    normalized = validate_semantic_bridge_decision(decision, package)
    atomic_write_json(coreference_paths.scout_receipts / f"{bridge_id}.json", {
        **normalized, "bridgeSha256": manifest_item["bridgeSha256"],
    })
    print(json.dumps({"ok": True, "bridgeId": bridge_id}, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (UserError, AssetCoreferenceError, ProtocolError, OSError) as exc:
        print(f"错误：{exc}", file=sys.stderr)
        raise SystemExit(1) from None
