"""Single fixed-script bridge for the replacement screenplay asset engine.

The SDK worker receives and returns JSON only. It never writes engine state
directly; every receipt is recompiled, fingerprinted, validated and committed
by this script.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path


PROCESS_STARTED = time.perf_counter()


def _configure_utf8_stdio() -> None:
    """The bridge transports screenplay JSON; never inherit a Windows code page."""

    for stream in (sys.stdin, sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            reconfigure(encoding="utf-8", errors="strict")


REPOSITORY_ROOT = Path(__file__).resolve().parents[3]
if str(REPOSITORY_ROOT) not in sys.path:
    sys.path.insert(0, str(REPOSITORY_ROOT))

from engine.asset_evidence_compiler.resolver_service import (  # noqa: E402
    execute_command,
    serve,
)


def _stdin_json() -> dict[str, object]:
    value = json.load(sys.stdin)
    if not isinstance(value, dict):
        raise ValueError("stdin JSON must be an object")
    return value


def _optional_stdin_json() -> dict[str, object]:
    raw = sys.stdin.read()
    if not raw.strip():
        return {}
    value = json.loads(raw)
    if not isinstance(value, dict):
        raise ValueError("stdin JSON must be an object")
    return value


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="asset_engine.py")
    parser.add_argument("project_root")
    parser.add_argument("command", choices=(
        "prepare", "status", "list", "inputs", "input", "commit", "barrier",
        "advance", "materialize", "publish", "serve", "retry-narrative", "narrative-results",
    ))
    parser.add_argument("stage", nargs="?")
    parser.add_argument("item_id", nargs="?")
    parser.add_argument("--skills-root")
    return parser


def main() -> None:
    _configure_utf8_stdio()
    args = _parser().parse_args()
    if args.command == "serve":
        if args.stage or args.item_id:
            raise ValueError("serve does not accept stage or item_id")
        serve(
            args.project_root,
            skills_root=args.skills_root,
            startup_seconds=max(0.0, time.perf_counter() - PROCESS_STARTED),
        )
        return
    payload = (
        _stdin_json() if args.command == "commit"
        else _optional_stdin_json() if args.command == "publish"
        else None
    )
    result = execute_command(
        args.project_root,
        args.command,
        stage=args.stage,
        item_id=args.item_id,
        payload=payload,
        skills_root=args.skills_root,
    )
    print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        code = getattr(error, "code", None)
        details = getattr(error, "details", None)
        if isinstance(code, str) and isinstance(details, dict):
            print(
                "KA_ASSET_ENGINE_ERROR "
                + json.dumps(
                    {"code": code, "details": details},
                    ensure_ascii=False,
                    separators=(",", ":"),
                ),
                file=sys.stderr,
            )
        else:
            print(str(error), file=sys.stderr)
        raise SystemExit(1) from error
