"""Alias-ledger integration for pending-asset transactions."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Mapping

from pending_asset_alias_ledger import (
    ALIAS_LEDGER_VERSION,
    apply_alias_ledger_to_assets,
    resolve_pending_aliases,
    validate_alias_ledger,
)
from pending_asset_contracts import read_json
from project_storage_layout import screenplay_storage_paths


ALIAS_LEDGER_FILENAME = "别名称呼.json"


@dataclass
class PendingAliasState:
    ledger: dict[str, object]
    assignments: dict[str, str] = field(default_factory=dict)
    exclusions: set[str] = field(default_factory=set)

    @classmethod
    def load(cls, cache: Path) -> "PendingAliasState":
        path = screenplay_storage_paths(cache).coreference_alias_ledger
        value = read_json(path, "实体别名称呼账本") if path.is_file() else {
            "version": ALIAS_LEDGER_VERSION,
            "claims": [],
        }
        return cls(validate_alias_ledger(value))

    def assign(self, pending_id: str, entity_id: str) -> None:
        self.assignments[pending_id] = entity_id

    def exclude(self, pending_id: str) -> None:
        self.exclusions.add(pending_id)

    def apply(self, assets: dict[str, list[dict[str, object]]]) -> dict[str, object]:
        self.ledger = resolve_pending_aliases(
            self.ledger, self.assignments, self.exclusions,
        )
        apply_alias_ledger_to_assets(assets, self.ledger)
        return self.ledger

    def transaction_values(self, cache: Path) -> dict[Path, object]:
        return {screenplay_storage_paths(cache).coreference_alias_ledger: self.ledger}


def pending_revision_snapshot(
    assets: Mapping[str, object],
    analyses: Mapping[Path, object],
    pending: list[object],
    alias_ledger: object,
) -> dict[str, object]:
    """Freeze the complete state covered by a pending-decision revision."""
    return json.loads(json.dumps({
        "assets": assets,
        "analyses": {path.name: value for path, value in analyses.items()},
        "pending": pending,
        "aliasLedger": alias_ledger,
    }, ensure_ascii=False))


__all__ = [
    "ALIAS_LEDGER_FILENAME", "PendingAliasState", "pending_revision_snapshot",
]
