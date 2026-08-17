"""CLI entry for a second-round Resolver case receipt."""

from __future__ import annotations

import sys
from pathlib import Path

LIB_DIR = Path(__file__).resolve().parents[1] / "lib"
if str(LIB_DIR) not in sys.path:
    sys.path.insert(0, str(LIB_DIR))

from coreference_decision_receipt import run_case_decision_writer_cli  # noqa: E402


if __name__ == "__main__":
    run_case_decision_writer_cli("residual")
