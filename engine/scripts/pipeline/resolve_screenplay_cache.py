"""Print the canonical project production-pipeline root for shell launchers."""

from __future__ import annotations

import sys
from pathlib import Path


LIB_DIR = Path(__file__).resolve().parents[1] / "lib"
if str(LIB_DIR) not in sys.path:
    sys.path.insert(0, str(LIB_DIR))

from screenplay_storage_layout import (  # noqa: E402
    ScreenplayStorageLayoutError,
    resolve_screenplay_cache_root,
)


def main() -> None:
    if len(sys.argv) != 2:
        raise ScreenplayStorageLayoutError(
            "用法：resolve_screenplay_cache.py <project-root>"
        )
    print(resolve_screenplay_cache_root(Path(sys.argv[1])).resolve())


if __name__ == "__main__":
    try:
        main()
    except ScreenplayStorageLayoutError as exc:
        print(f"错误：{exc}", file=sys.stderr)
        raise SystemExit(1) from None
