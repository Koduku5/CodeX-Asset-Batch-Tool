"""Appearance-ledger integration for pending-asset transactions."""

from __future__ import annotations

import json
from pathlib import Path

from asset_appearance_statistics import (
    AppearanceStatisticsError,
    apply_pending_contribution_resolutions,
    render_character_appearance_statistics,
    validate_appearance_ledger,
)
from pending_asset_contracts import fail


APPEARANCE_LEDGER_FILENAME = "角色出场统计来源.json"
APPEARANCE_STATISTICS_FILENAME = "角色出场统计.json"


def load_pending_appearance_ledger(cache: Path) -> dict[str, object] | None:
    """Load the exact source ledger, or fail closed for a stale legacy statistic."""
    source_path = cache / APPEARANCE_LEDGER_FILENAME
    statistics_path = cache / APPEARANCE_STATISTICS_FILENAME
    if not source_path.is_file():
        if statistics_path.is_file():
            fail(
                "缺少角色出场统计来源，无法在人工待确认后精确更新统计；"
                "请从身份与视觉形态消解阶段重新运行"
            )
        return None
    try:
        value = json.loads(source_path.read_text(encoding="utf-8-sig"))
        return validate_appearance_ledger(value)
    except (OSError, json.JSONDecodeError, AppearanceStatisticsError) as exc:
        fail(f"角色出场统计来源无效：{exc}")


def resolve_pending_appearances(
    ledger: dict[str, object] | None,
    assignments: dict[str, str],
    excluded_pending_ids: set[str],
) -> dict[str, object] | None:
    """Move or discard the staged batch without repeated full-ledger scans."""
    if ledger is None:
        return None
    try:
        return apply_pending_contribution_resolutions(
            ledger, assignments, excluded_pending_ids,
        )
    except AppearanceStatisticsError as exc:
        fail(f"待确认项出场统计更新失败：{exc}")


def appearance_transaction_values(
    cache: Path,
    ledger: dict[str, object] | None,
    compacted_assets: dict[str, list[dict[str, object]]],
) -> dict[Path, object]:
    """Return ledger and public statistics for the caller's atomic transaction."""
    if ledger is None:
        return {}
    try:
        normalized = validate_appearance_ledger(ledger)
        statistics = render_character_appearance_statistics(normalized, compacted_assets)
    except AppearanceStatisticsError as exc:
        fail(f"角色出场统计重建失败：{exc}")
    return {
        cache / APPEARANCE_LEDGER_FILENAME: normalized,
        cache / APPEARANCE_STATISTICS_FILENAME: statistics,
    }


__all__ = [
    "APPEARANCE_LEDGER_FILENAME",
    "APPEARANCE_STATISTICS_FILENAME",
    "appearance_transaction_values",
    "load_pending_appearance_ledger",
    "resolve_pending_appearances",
]
