"""Validated immutable inputs for asset visual-spec generation."""

from __future__ import annotations

from pathlib import Path
from typing import NoReturn

from pipeline_protocol import ProtocolError, read_json, recover_pending_transaction
from project_storage_layout import screenplay_storage_paths
from source_manifest_protocol import build_source_manifest, validate_root_and_sources
from screenplay_storage_layout import resolve_screenplay_cache_root
from asset_record_validation import valid_entity_id
from asset_world_context import attach_world_contexts
from world_records_protocol import (
    PAGE_SIZE,
    RECEIPT_FIELDS,
    canonical_sha256,
    facts_fingerprint,
    validate_fact_library,
)


CATEGORY_FILES = {
    "characters": "角色记录.json",
    "creatures": "生物记录.json",
    "extras": "群演记录.json",
    "scenes": "场景记录.json",
    "props": "道具记录.json",
}
CATEGORY_LABELS = {
    "characters": "角色",
    "creatures": "生物",
    "extras": "群演",
    "scenes": "场景",
    "props": "道具",
}
FACTION_CATEGORIES = {"characters", "creatures", "extras"}
FACT_FIELDS = (
    "assetId", "assetName", "scriptSetting", "aliases",
    "firstRequiredEpisode", "firstRequiredOrder",
)
OPTIONAL_FACT_FIELDS = ("entityId",)
MAX_TEXT_LENGTH = 32767


def _clean(value: object) -> str:
    return value.strip() if isinstance(value, str) else ""


def _required_json(path: Path, label: str, fail) -> object:
    if not path.is_file() or path.is_symlink():
        fail(f"缺少安全的{label}")
    try:
        return read_json(path)
    except ProtocolError as exc:
        fail(f"{label}不可用：{exc}")


def _analysis_complete(progress: object, fail) -> dict[str, object]:
    if not isinstance(progress, dict):
        fail("阅读进度.json 顶层必须是对象")
    discovered = progress.get("discoveredEpisodes")
    if (
        progress.get("status") != "complete"
        or not isinstance(discovered, list)
        or not discovered
        or any(type(item) is not int or item < 1 for item in discovered)
        or len(set(discovered)) != len(discovered)
        or progress.get("completedEpisodes") != discovered
        or progress.get("currentEpisode") is not None
    ):
        fail("必须先完成全部剧本的逐集分析与累计")
    return progress


def _validate_sources(
    source_files: list[Path],
    progress: dict[str, object],
    *,
    full: bool,
    fail,
) -> None:
    expected = progress.get("sourceManifest")
    if not isinstance(expected, list) or not expected:
        fail("阅读进度缺少有效 sourceManifest")
    if full:
        if build_source_manifest(source_files) != expected:
            fail("剧本来源已经变化，请重新切分并分析")
        return
    expected_summary = [
        {"name": item.get("name"), "size": item.get("size")}
        for item in expected
        if isinstance(item, dict)
    ]
    actual_summary = [{"name": path.name, "size": path.stat().st_size} for path in source_files]
    if actual_summary != expected_summary:
        fail("剧本来源在视觉规格回填期间发生变化")


def _overview(cache: Path, fail) -> tuple[dict[str, object], str, list[dict[str, str]]]:
    paths = screenplay_storage_paths(cache)
    records_path = paths.cumulative_records / "世界观记录.json"
    world = _required_json(records_path, "世界观记录", fail)
    records = validate_fact_library(world, fail=fail)
    fact_fingerprint = facts_fingerprint(records)
    pagination = _required_json(paths.world_pagination_progress, "世界观分页进度", fail)
    if (
        not isinstance(pagination, dict)
        or set(pagination) != RECEIPT_FIELDS
        or pagination.get("complete") is not True
        or pagination.get("nextOffset") is not None
        or pagination.get("factsFingerprint") != fact_fingerprint
        or pagination.get("totalRecords") != len(records)
        or pagination.get("pageSize") != PAGE_SIZE
        or pagination.get("coveredOffsets") != list(range(0, len(records), PAGE_SIZE))
    ):
        fail("世界观分页尚未完整完成或已经失效")
    overview = _required_json(paths.world_overview, "世界观总览", fail)
    if (
        not isinstance(overview, dict)
        or overview.get("version") not in {2, 3}
        or not _clean(overview.get("content"))
        or len(overview["content"]) > MAX_TEXT_LENGTH
        or overview.get("factsFingerprint") != fact_fingerprint
        or overview.get("coverageFingerprint") != canonical_sha256(pagination)
    ):
        fail("必须先完成并正式确认全剧世界观总览")
    return overview, canonical_sha256(overview), records


def _pending_finalized(cache: Path, fail) -> None:
    value = _required_json(screenplay_storage_paths(cache).pending_records, "待确认记录", fail)
    if not isinstance(value, list):
        fail("待确认记录.json 顶层必须是数组")
    blockers = [
        item for item in value
        if isinstance(item, dict)
        and (
            _clean(item.get("status")) == "pending"
            or (isinstance(item.get("draftAsset"), dict) and not _clean(item.get("appliedAt")))
        )
    ]
    if blockers:
        fail(f"仍有 {len(blockers)} 项资产尚未完成人工确认与正式纳入，禁止生成视觉规格")


def _asset_record(record: object, category: str, index: int, fail) -> dict[str, object]:
    location = f"{CATEGORY_FILES[category]}[{index}]"
    if not isinstance(record, dict):
        fail(f"{location} 必须是对象")
    required = set(FACT_FIELDS) | {"productionNotes", "inferenceBasis"}
    if category in FACTION_CATEGORIES:
        required.add("faction")
    actual = set(record)
    if not required.issubset(actual) or not actual.issubset(required | set(OPTIONAL_FACT_FIELDS)):
        fail(f"{location} 字段结构不符合累计资产协议")
    if "entityId" in record and not valid_entity_id(record.get("entityId")):
        fail(f"{location}.entityId 必须是 ENTITY-000001 形式的正整数序号")
    for field in ("assetId", "assetName", "scriptSetting"):
        text = _clean(record.get(field))
        if not text or len(text) > MAX_TEXT_LENGTH:
            fail(f"{location}.{field} 必须是有效非空字符串")
    aliases = record.get("aliases")
    if not isinstance(aliases, list) or any(not isinstance(item, str) for item in aliases):
        fail(f"{location}.aliases 必须是字符串数组")
    for field in ("firstRequiredEpisode", "firstRequiredOrder"):
        if type(record.get(field)) is not int or record[field] < 1:
            fail(f"{location}.{field} 必须是正整数")
    if category in FACTION_CATEGORIES and not _clean(record.get("faction")):
        fail(f"{location}.faction 不能为空")
    for field in ("productionNotes", "inferenceBasis"):
        value = record.get(field)
        if value is not None and (not isinstance(value, str) or len(value) > MAX_TEXT_LENGTH):
            fail(f"{location}.{field} 必须是字符串或 null")
    return dict(record)


def _assets(cache: Path, fail) -> tuple[dict[str, list[dict[str, object]]], list[dict[str, object]]]:
    registry = screenplay_storage_paths(cache).cumulative_records
    by_category: dict[str, list[dict[str, object]]] = {}
    facts: list[dict[str, object]] = []
    seen_ids: set[str] = set()
    for category, filename in CATEGORY_FILES.items():
        value = _required_json(registry / filename, filename, fail)
        if not isinstance(value, list):
            fail(f"{filename} 顶层必须是数组")
        records = [_asset_record(item, category, index, fail) for index, item in enumerate(value, 1)]
        by_category[category] = records
        for record in records:
            asset_id = _clean(record["assetId"])
            if asset_id in seen_ids:
                fail(f"累计资产存在重复 assetId：{asset_id}")
            seen_ids.add(asset_id)
            fact = {
                "category": category,
                "assetId": asset_id,
                "assetName": record["assetName"],
                "scriptSetting": record["scriptSetting"],
                "aliases": record["aliases"],
                "firstRequiredEpisode": record["firstRequiredEpisode"],
                "firstRequiredOrder": record["firstRequiredOrder"],
            }
            if "entityId" in record:
                fact["entityId"] = record["entityId"]
            if category in FACTION_CATEGORIES:
                fact["faction"] = record["faction"]
            facts.append(fact)
    order = list(CATEGORY_FILES)
    facts.sort(key=lambda item: (
        order.index(str(item["category"])), int(item["firstRequiredEpisode"]),
        int(item["firstRequiredOrder"]), str(item["assetId"]),
    ))
    return by_category, facts


def load_visual_spec_inputs(root: Path, *, full_source_check: bool, fail) -> dict[str, object]:
    root, source_files = validate_root_and_sources(str(root))
    cache = resolve_screenplay_cache_root(root)
    paths = screenplay_storage_paths(cache)
    recover_pending_transaction(cache)
    reading = _analysis_complete(_required_json(paths.reading_progress, "阅读进度", fail), fail)
    _validate_sources(source_files, reading, full=full_source_check, fail=fail)
    overview, overview_fingerprint, world_records = _overview(cache, fail)
    _pending_finalized(cache, fail)
    by_category, asset_facts = _assets(cache, fail)
    asset_facts = attach_world_contexts(asset_facts, world_records, str(overview["content"]))
    return {
        "root": root,
        "cache": cache,
        "overview": overview,
        "overviewFingerprint": overview_fingerprint,
        "assets": by_category,
        "assetFacts": asset_facts,
        "assetFactsFingerprint": canonical_sha256(asset_facts),
        "sourceFiles": source_files,
    }


def tracked_input_paths(state: dict[str, object]) -> list[Path]:
    cache = Path(state["cache"])
    paths = screenplay_storage_paths(cache)
    registry = paths.cumulative_records
    return [
        *state["sourceFiles"], paths.reading_progress,
        registry / "世界观记录.json", paths.world_pagination_progress,
        paths.world_overview, paths.pending_records,
        *(registry / filename for filename in CATEGORY_FILES.values()),
    ]


def registry_fingerprints(state: dict[str, object]) -> dict[str, str]:
    return {category: canonical_sha256(state["assets"][category]) for category in CATEGORY_FILES}
