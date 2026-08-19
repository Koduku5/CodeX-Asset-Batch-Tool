"""Single fixed-script bridge for the replacement screenplay asset engine.

The SDK worker receives and returns JSON only. It never writes engine state
directly; every receipt is recompiled, fingerprinted, validated and committed
by this script.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path


def _configure_utf8_stdio() -> None:
    """The bridge transports screenplay JSON; never inherit a Windows code page."""

    for stream in (sys.stdin, sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            reconfigure(encoding="utf-8", errors="strict")


REPOSITORY_ROOT = Path(__file__).resolve().parents[3]
if str(REPOSITORY_ROOT) not in sys.path:
    sys.path.insert(0, str(REPOSITORY_ROOT))

from engine.asset_evidence_compiler.project_pipeline import (  # noqa: E402
    advance_stage,
    commit_stage_item,
    engine_status,
    list_stage_items,
    materialize_stage,
    prepare_project,
    publish_project,
    read_stage_item,
    read_stage_inputs,
)


def _stdin_json() -> dict[str, object]:
    value = json.load(sys.stdin)
    if not isinstance(value, dict):
        raise ValueError("stdin JSON must be an object")
    return value


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="asset_engine.py")
    parser.add_argument("project_root")
    parser.add_argument("command", choices=(
        "prepare", "status", "list", "inputs", "input", "commit", "advance",
        "materialize", "publish",
    ))
    parser.add_argument("stage", nargs="?")
    parser.add_argument("item_id", nargs="?")
    parser.add_argument("--skills-root")
    return parser


def main() -> None:
    _configure_utf8_stdio()
    args = _parser().parse_args()
    common = {"skills_root": args.skills_root}
    if args.command == "prepare":
        result = prepare_project(args.project_root, **common)
    elif args.command == "status":
        result = engine_status(args.project_root, **common)
    elif args.command == "list":
        if not args.stage:
            raise ValueError("list requires stage")
        result = list_stage_items(args.project_root, args.stage, **common)
    elif args.command == "input":
        if not args.stage or not args.item_id:
            raise ValueError("input requires stage and item_id")
        result = read_stage_item(
            args.project_root, args.stage, args.item_id, **common
        )
    elif args.command == "inputs":
        if not args.stage:
            raise ValueError("inputs requires stage")
        result = read_stage_inputs(args.project_root, args.stage, **common)
    elif args.command == "commit":
        if not args.stage or not args.item_id:
            raise ValueError("commit requires stage and item_id")
        result = commit_stage_item(
            args.project_root, args.stage, args.item_id, _stdin_json(), **common
        )
    elif args.command == "advance":
        if not args.stage:
            raise ValueError("advance requires stage")
        result = advance_stage(args.project_root, args.stage, **common)
    elif args.command == "materialize":
        if not args.stage:
            raise ValueError("materialize requires stage")
        result = materialize_stage(args.project_root, args.stage, **common)
    elif args.command == "publish":
        result = publish_project(args.project_root, **common)
    else:  # pragma: no cover - argparse owns the set
        raise AssertionError(args.command)
    print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1) from error
