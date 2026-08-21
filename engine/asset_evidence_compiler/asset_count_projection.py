from __future__ import annotations

import json
import os
import tempfile
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

from .store import EvidenceStore


SCHEMA_VERSION = 1
CATEGORY_KEYS = ("characters", "creatures", "extras", "scenes", "props")
ROUTE_TO_CATEGORY = {
    "character": "characters",
    "creature": "creatures",
    "extra": "extras",
    "scene": "scenes",
    "prop": "props",
}
_PHASES = {"observation", "identity", "visual", "production", "published"}


def projection_path(project_root: str | Path) -> Path:
    project = Path(project_root).expanduser().resolve()
    if not project.is_dir() or project.is_symlink():
        raise ValueError("Project root must be an ordinary directory")
    statistics = project / "cache" / "screenplay" / "统计"
    current = project
    for segment in statistics.relative_to(project).parts:
        current = current / segment
        if current.is_symlink():
            raise ValueError("Asset count projection path cannot contain a symlink")
        if current.exists() and not current.is_dir():
            raise ValueError("Asset count projection path must contain only directories")
        if not current.exists():
            current.mkdir()
    target = statistics / "资产拆分概览.json"
    if target.is_symlink():
        raise ValueError("Asset count projection cannot be a symlink")
    return target


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _atomic_json(path: Path, value: object) -> None:
    descriptor, temporary_name = tempfile.mkstemp(
        prefix=f".{path.name}.", suffix=".tmp", dir=path.parent,
    )
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as stream:
            json.dump(value, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary_name, path)
    except Exception:
        try:
            os.unlink(temporary_name)
        except FileNotFoundError:
            pass
        raise


def _empty_counts() -> dict[str, int]:
    return {category: 0 for category in CATEGORY_KEYS}


def _category(domain: object, categories: Iterable[object]) -> str:
    domain_text = str(domain or "")
    counts = Counter(str(value or "unknown") for value in categories)
    if domain_text == "place":
        return "scenes"
    if domain_text == "object":
        return "props"
    if counts["creature"]:
        return "creatures"
    if counts["character"]:
        return "characters"
    if counts["extra"]:
        return "extras"
    return "characters"


def observation_counts(store: EvidenceStore) -> dict[str, int]:
    grouped: set[tuple[str, str]] = set()
    for domain, normalized_surface, surface, source_category in store.connection.execute(
        "SELECT domain, normalized_surface, surface, source_category FROM local_subjects"
    ).fetchall():
        category = _category(domain, [source_category])
        normalized = str(normalized_surface or "").strip() or "".join(
            str(surface or "").split()
        ).casefold()
        if normalized:
            grouped.add((category, normalized))
    counts = _empty_counts()
    for category, _ in grouped:
        counts[category] += 1
    return counts


def _entity_categories(
    store: EvidenceStore,
    entity_run_id: str,
) -> tuple[dict[str, str], set[str]]:
    categories: defaultdict[str, list[str]] = defaultdict(list)
    entity_rows = store.connection.execute(
        "SELECT entity_id, domain, produces_asset_candidate FROM entities WHERE run_id = ?",
        [entity_run_id],
    ).fetchall()
    domains = {str(entity_id): str(domain) for entity_id, domain, _ in entity_rows}
    candidates = {
        str(entity_id) for entity_id, _, produces_asset_candidate in entity_rows
        if bool(produces_asset_candidate)
    }
    for entity_id, source_category in store.connection.execute(
        "SELECT memberships.entity_id, subjects.source_category "
        "FROM entity_memberships AS memberships "
        "JOIN local_subjects AS subjects ON subjects.subject_id = memberships.subject_id "
        "WHERE memberships.run_id = ?",
        [entity_run_id],
    ).fetchall():
        categories[str(entity_id)].append(str(source_category or "unknown"))
    routes = {
        entity_id: _category(domain, categories.get(entity_id, ()))
        for entity_id, domain in domains.items()
    }
    return routes, candidates


def identity_counts(
    store: EvidenceStore,
    *,
    entity_run_id: str,
) -> dict[str, int]:
    routes, candidates = _entity_categories(store, entity_run_id)
    counts = _empty_counts()
    for entity_id in candidates:
        counts[routes[entity_id]] += 1
    return counts


def visual_counts(
    store: EvidenceStore,
    *,
    entity_run_id: str,
    form_run_id: str,
) -> dict[str, int]:
    routes, candidates = _entity_categories(store, entity_run_id)
    counts = _empty_counts()
    for entity_id, form_kind, requires_asset in store.connection.execute(
        "SELECT entity_id, form_kind, requires_separate_production_asset "
        "FROM forms WHERE run_id = ?",
        [form_run_id],
    ).fetchall():
        entity_key = str(entity_id)
        if entity_key in candidates and str(form_kind) == "explicit" and bool(requires_asset):
            counts[routes[entity_key]] += 1
    return counts


def production_counts(
    store: EvidenceStore,
    *,
    production_run_id: str,
) -> dict[str, int]:
    counts = _empty_counts()
    for route, count in store.connection.execute(
        "SELECT route, count(*) FROM production_assets WHERE run_id = ? GROUP BY route",
        [production_run_id],
    ).fetchall():
        category = ROUTE_TO_CATEGORY.get(str(route))
        if category is None:
            raise ValueError(f"Unsupported production route in asset count projection: {route}")
        counts[category] = int(count)
    return counts


def _document(
    run: dict[str, Any],
    *,
    mode: str,
    phase: str,
    counts: dict[str, int],
) -> dict[str, Any]:
    if mode not in {"candidate", "formal"}:
        raise ValueError("Asset count projection mode is invalid")
    if phase not in _PHASES or (mode == "formal") != (phase == "published"):
        raise ValueError("Asset count projection mode and phase are inconsistent")
    if set(counts) != set(CATEGORY_KEYS) or any(
        isinstance(value, bool) or not isinstance(value, int) or value < 0
        for value in counts.values()
    ):
        raise ValueError("Asset count projection categories are invalid")
    run_id = run.get("runId")
    source_sha256 = run.get("sourceSha256")
    if not isinstance(run_id, str) or not run_id:
        raise ValueError("Asset count projection runId is missing")
    if not isinstance(source_sha256, str) or len(source_sha256) != 64:
        raise ValueError("Asset count projection sourceSha256 is invalid")
    ordered = {category: counts[category] for category in CATEGORY_KEYS}
    return {
        "schemaVersion": SCHEMA_VERSION,
        "runId": run_id,
        "sourceSha256": source_sha256,
        "mode": mode,
        "phase": phase,
        "byType": ordered,
        "total": sum(ordered.values()),
        "updatedAt": _utc_now(),
    }


def write_candidate_projection(
    project_root: str | Path,
    run: dict[str, Any],
    store: EvidenceStore,
    *,
    phase: str,
    entity_run_id: str,
    form_run_id: str,
    production_run_id: str,
) -> dict[str, Any]:
    if phase == "observation":
        counts = observation_counts(store)
    elif phase == "identity":
        counts = identity_counts(store, entity_run_id=entity_run_id)
    elif phase == "visual":
        counts = visual_counts(
            store, entity_run_id=entity_run_id, form_run_id=form_run_id,
        )
    elif phase == "production":
        counts = production_counts(store, production_run_id=production_run_id)
    else:
        raise ValueError("Candidate asset count projection phase is invalid")
    document = _document(run, mode="candidate", phase=phase, counts=counts)
    _atomic_json(projection_path(project_root), document)
    return document


def write_formal_projection(
    project_root: str | Path,
    run: dict[str, Any],
    counts: dict[str, int],
) -> dict[str, Any]:
    document = _document(run, mode="formal", phase="published", counts=counts)
    _atomic_json(projection_path(project_root), document)
    return document


__all__ = [
    "CATEGORY_KEYS",
    "identity_counts",
    "observation_counts",
    "production_counts",
    "projection_path",
    "visual_counts",
    "write_candidate_projection",
    "write_formal_projection",
]
