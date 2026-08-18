"""CLI for the isolated V3 asset-reconciliation shadow runner.

No command here writes the formal screenplay cache, Excel workbook, registry,
or image queue.  It accepts/reports JSON on stdin/stdout so an SDK worker can
be attached after its new V3 prompts are evaluated.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path

LIB_DIR = Path(__file__).resolve().parents[1] / "lib"
if str(LIB_DIR) not in sys.path:
    sys.path.insert(0, str(LIB_DIR))

from asset_v3_shadow import AssetV3ShadowError, V3ShadowStore  # noqa: E402
from screenplay_storage_layout import resolve_screenplay_cache_root  # noqa: E402


def payload() -> object:
    try:
        return json.loads(sys.stdin.buffer.read().decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise AssetV3ShadowError("stdin 必须是一份有效 UTF-8 JSON") from exc


def source_snapshot(root: Path, episode: int) -> tuple[set[str], str]:
    cache = resolve_screenplay_cache_root(root)
    raw = cache / "单集原文" / f"第{episode:03d}集.json"
    try:
        data = json.loads(raw.read_text(encoding="utf-8-sig"))
        blocks = data["blocks"]
    except (OSError, KeyError, TypeError, json.JSONDecodeError) as exc:
        raise AssetV3ShadowError(f"无法读取第 {episode} 集冻结原文") from exc
    values = {item.get("blockId") for item in blocks if isinstance(item, dict)}
    if not values or any(not isinstance(item, str) for item in values):
        raise AssetV3ShadowError(f"第 {episode} 集冻结原文缺少有效 blockId")
    canonical = json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return values, hashlib.sha256(canonical).hexdigest()


def main() -> None:
    parser = argparse.ArgumentParser(description="V3 asset shadow runner")
    parser.add_argument("project_root")
    parser.add_argument("command", choices=("init", "ingest", "seal", "prepare-recall-audit", "write-recall-audit", "apply-recall-audit", "prepare-identity", "write-identity", "entities", "prepare-visual", "write-visual", "project", "status", "checkpoints", "rollback"))
    parser.add_argument("run_id")
    parser.add_argument("identifier", nargs="?")
    parser.add_argument("--max-members", type=int, default=80)
    args = parser.parse_args()
    root = Path(args.project_root).resolve(strict=True)
    store = V3ShadowStore(root, args.run_id)
    if args.command == "init":
        value = payload()
        if not isinstance(value, dict) or set(value) != {"expectedEpisodes"}:
            raise AssetV3ShadowError("init stdin 必须且只能包含 expectedEpisodes")
        initialized = store.initialize(value["expectedEpisodes"])
        result = {
            "ok": True, "shadow": True, "runId": initialized["runId"],
            "expectedEpisodes": initialized["expectedEpisodes"],
        }
    elif args.command == "ingest":
        value = payload()
        if not isinstance(value, dict) or type(value.get("episode")) is not int:
            raise AssetV3ShadowError("ingest stdin 必须包含 episode")
        blocks, source_sha256 = source_snapshot(root, value["episode"])
        # sourceSha256 is provenance bound by this writer, rather than an
        # Agent-authored semantic assertion.  A supplied value must agree, but
        # normal SDK contracts intentionally omit it.
        supplied_sha256 = value.get("sourceSha256")
        if supplied_sha256 is not None and supplied_sha256 != source_sha256:
            raise AssetV3ShadowError("提交的 sourceSha256 与冻结原文快照不一致")
        value = {**value, "sourceSha256": source_sha256}
        result = store.ingest_episode(
            value, blocks, expected_source_sha256=source_sha256,
        )
    elif args.command == "seal":
        result = store.seal()
    elif args.command == "prepare-recall-audit":
        result = store.prepare_recall_audit(max_members=args.max_members)
    elif args.command == "write-recall-audit":
        if not args.identifier:
            raise AssetV3ShadowError("write-recall-audit 需要 auditId")
        result = store.write_recall_audit_decision(args.identifier, payload())
    elif args.command == "apply-recall-audit":
        result = store.apply_recall_audit()
    elif args.command == "prepare-identity":
        result = store.prepare_identity_inputs(max_members=args.max_members)
    elif args.command == "write-identity":
        if not args.identifier:
            raise AssetV3ShadowError("write-identity 需要 familyId")
        result = store.write_identity_decision(args.identifier, payload())
    elif args.command == "entities":
        result = store.materialize_entities()
    elif args.command == "prepare-visual":
        result = store.prepare_visual_inputs()
    elif args.command == "write-visual":
        if not args.identifier:
            raise AssetV3ShadowError("write-visual 需要 entityId")
        result = store.write_visual_decision(args.identifier, payload())
    elif args.command == "project":
        result = store.project()
    elif args.command == "checkpoints":
        result = store.list_checkpoints()
    elif args.command == "rollback":
        if not args.identifier:
            raise AssetV3ShadowError("rollback 需要 checkpointId")
        result = store.rollback(args.identifier)
    else:
        result = store.status()
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except AssetV3ShadowError as exc:
        print(f"错误：{exc}", file=sys.stderr)
        raise SystemExit(1) from None
