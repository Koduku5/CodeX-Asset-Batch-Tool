"""Save, undo, or atomically finalize human-reviewed pending-asset drafts.

The script is deliberately deterministic.  It never infers a merge, name, alias, or
category.  Every draft update dry-runs the complete decision set, while only an
explicit finalize operation performs the single compact asset-ID transaction.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

LIB_DIR = Path(__file__).resolve().parents[1] / "lib"
if str(LIB_DIR) not in sys.path:
    sys.path.insert(0, str(LIB_DIR))
PIPELINE_DIR = Path(__file__).resolve().parent
if str(PIPELINE_DIR) not in sys.path:
    sys.path.insert(0, str(PIPELINE_DIR))
REPOSITORY_ROOT = Path(__file__).resolve().parents[3]
if str(REPOSITORY_ROOT) not in sys.path:
    sys.path.insert(0, str(REPOSITORY_ROOT))

from pipeline_protocol import (  # noqa: E402
    ProtocolError,
    acquire_pipeline_lock,
    release_pipeline_lock,
)
from pending_asset_alias_ledger import PendingAliasLedgerError  # noqa: E402
from pending_asset_contracts import (  # noqa: E402
    UserError,
    fail,
    parse_payload,
)
from pending_asset_decisions import (  # noqa: E402
    submit_decision,
)
from delivery_validation_support import clean_text  # noqa: E402
from source_manifest_protocol import (  # noqa: E402
    UserError as SourceUserError,
    build_source_manifest,
    validate_root_and_sources,
)
from screenplay_storage_layout import resolve_screenplay_cache_root  # noqa: E402
from engine.asset_evidence_compiler.review_resolution import (  # noqa: E402
    ReviewResolutionError,
    submit_review_decision,
)


def _uses_new_review(root: Path, cache: Path) -> bool:
    run = root / "cache" / "asset-engine" / "state" / "run.json"
    pending = cache / "待确认" / "记录.json"
    if not run.is_file() or not pending.is_file():
        return False
    try:
        value = json.loads(pending.read_text(encoding="utf-8-sig"))
    except (OSError, json.JSONDecodeError):
        return False
    return isinstance(value, list) and any(
        isinstance(item, dict) and isinstance(item.get("reviewCase"), dict)
        for item in value
    )


def main() -> None:
    if len(sys.argv) != 2:
        fail("用法：resolve_pending_asset.py <skill-root>（人工决定从 stdin 读取）")
    root, source_files = validate_root_and_sources(sys.argv[1])
    payload = parse_payload()
    cache = resolve_screenplay_cache_root(root)
    lock = acquire_pipeline_lock(
        cache,
        "pending_resolution",
        clean_text(payload.get("pendingId")) or clean_text(payload.get("operation")),
        lease_mode="transient",
    )
    try:
        source_manifest = build_source_manifest(source_files)

        def refresh_source_manifest() -> list[dict[str, object]]:
            _, latest_files = validate_root_and_sources(str(root))
            return build_source_manifest(latest_files)

        if _uses_new_review(root, cache):
            result = submit_review_decision(root, payload, source_manifest)
            if refresh_source_manifest() != source_manifest:
                raise ReviewResolutionError("剧本来源在提交过程中发生变化，请重试")
        else:
            result = submit_decision(
                root,
                payload,
                source_manifest,
                refresh_source_manifest=refresh_source_manifest,
                cache=cache,
            )
    finally:
        release_pipeline_lock(cache, lock)
    print(json.dumps({"ok": True, **result}, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (
        UserError, SourceUserError, PendingAliasLedgerError, ProtocolError,
        ReviewResolutionError,
    ) as exc:
        print(f"错误：待确认资产处理失败：{exc}", file=sys.stderr)
        raise SystemExit(1)
