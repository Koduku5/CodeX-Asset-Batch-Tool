"""Build deterministic residual targets and the sole optional Resolver round."""

from __future__ import annotations

import json
import sys
from pathlib import Path

LIB_DIR = Path(__file__).resolve().parents[1] / "lib"
if str(LIB_DIR) not in sys.path:
    sys.path.insert(0, str(LIB_DIR))

from asset_coreference import (  # noqa: E402
    AssetCoreferenceError,
    validate_case_decision,
)
from asset_coreference_storage import (  # noqa: E402
    CoreferenceStorageError, ensure_coreference_cache_layout,
)
from pipeline_protocol import ProtocolError, atomic_write_json, read_json  # noqa: E402
from residual_coreference_checkpoint import (  # noqa: E402
    build_current_residual_resolution,
    load_first_round_checkpoint,
)
from screenplay_storage_layout import ScreenplayStorageLayoutError, resolve_screenplay_cache_root  # noqa: E402


class UserError(Exception):
    pass


def fail(message: str) -> None:
    raise UserError(message)


def main() -> None:
    if len(sys.argv) != 2:
        fail("用法：prepare_residual_cases.py <project-root>")
    root = Path(sys.argv[1]).resolve(strict=True)
    try:
        cache = resolve_screenplay_cache_root(root)
        paths = ensure_coreference_cache_layout(cache)
    except (CoreferenceStorageError, ScreenplayStorageLayoutError) as exc:
        fail(str(exc))
    first = load_first_round_checkpoint(root, cache, paths)
    artifacts, manifest = build_current_residual_resolution(first)
    case_dir, receipt_dir = paths.residual_resolver_inputs, paths.residual_resolver_receipts
    case_dir.mkdir(parents=True, exist_ok=True)
    receipt_dir.mkdir(parents=True, exist_ok=True)
    expected, completed = set(), []
    for case, descriptor in zip(artifacts.cases, manifest["cases"]):
        filename = descriptor["filename"]
        expected.add(filename)
        atomic_write_json(case_dir / filename, case)
        receipt_path = receipt_dir / filename
        if receipt_path.is_file():
            try:
                receipt = read_json(receipt_path)
                if not isinstance(receipt, dict) \
                        or receipt.get("caseSha256") != descriptor["caseSha256"]:
                    raise AssetCoreferenceError("stale receipt")
                validate_case_decision(
                    {key: value for key, value in receipt.items() if key != "caseSha256"},
                    case,
                )
                completed.append(case["caseId"])
            except (AssetCoreferenceError, ProtocolError, OSError, KeyError):
                pass
    for directory in (case_dir, receipt_dir):
        for stale in directory.glob("RCASE-*.json"):
            if stale.name not in expected:
                stale.unlink()
    atomic_write_json(paths.residual_resolver_manifest, manifest)
    print(json.dumps({
        "ok": True,
        "round": 1,
        "targetCount": artifacts.target_count,
        "cases": manifest["cases"],
        "completedCaseIds": completed,
    }, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (UserError, AssetCoreferenceError, ProtocolError, OSError, KeyError) as exc:
        print(f"错误：{exc}", file=sys.stderr)
        raise SystemExit(1) from None
