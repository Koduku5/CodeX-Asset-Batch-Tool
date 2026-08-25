from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Iterable

from .formal_publisher import formal_output_paths
from .stage_repository import put_stage_item, stage_items
from .store import EvidenceStore


def prepare_stage_items(
    store: EvidenceStore,
    run_id: str,
    stage: str,
    rows: Iterable[tuple[str, str, dict[str, Any], bool]],
    *,
    refresh_pending_input: bool = False,
) -> list[dict[str, Any]]:
    return [
        put_stage_item(
            store, run_id=run_id, stage=stage, item_id=item_id,
            prompt=prompt, payload=payload, needs_agent=needs_agent,
            refresh_pending_input=refresh_pending_input,
        )
        for item_id, prompt, payload, needs_agent in rows
    ]


def items_with_receipts(
    store: EvidenceStore, run_id: str, stage: str,
) -> list[dict[str, Any]]:
    items = stage_items(store, run_id, stage)
    receipts = {
        row[0]: json.loads(row[1]) if isinstance(row[1], str) else row[1]
        for row in store.connection.execute(
            "SELECT item_id, payload FROM agent_receipts WHERE run_id = ? AND stage = ?",
            [run_id, stage],
        ).fetchall()
    }
    return [{**item, "receipt": receipts.get(item["itemId"])} for item in items]


def downstream_artifacts(project_root: Path) -> list[str]:
    root = formal_output_paths(project_root).root
    targets = [root / "视觉规格", root / "出图", root / "交付"]
    found: list[str] = []
    for target in targets:
        if target.exists():
            found.extend(
                str(path.relative_to(project_root)) for path in target.rglob("*")
                if path.is_file() and not path.is_symlink()
            )
    found.extend(
        str(path.relative_to(project_root))
        for path in project_root.glob("*.xlsx") if path.is_file() and not path.is_symlink()
    )
    delivery_root = project_root / "输出"
    if delivery_root.exists():
        found.extend(
            str(path.relative_to(project_root))
            for path in delivery_root.rglob("*.xlsx")
            if path.is_file() and not path.is_symlink()
        )
    return sorted(set(found))


__all__ = ["downstream_artifacts", "items_with_receipts", "prepare_stage_items"]
