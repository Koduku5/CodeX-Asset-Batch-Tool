"""Input, prerequisite, and asset-record contracts for pending decisions."""

from __future__ import annotations

import hashlib
import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

from asset_record_validation import (
    ASSET_ID_PREFIXES,
    ASSET_ID_RE,
    CATEGORY_FILES,
    FACTION_CATEGORIES,
    normalize,
    valid_entity_id,
)
from delivery_validation_support import clean_text
from project_storage_layout import screenplay_storage_paths
from world_records_protocol import (
    PAGE_SIZE as WORLD_PAGE_SIZE,
    RECEIPT_FIELDS as WORLD_RECEIPT_FIELDS,
    facts_fingerprint as world_facts_fingerprint,
    validate_fact_library,
)


DECISIONS = {"independent", "merge", "new_form", "exclude"}
OPERATIONS = {"save", "undo", "finalize"}
FINGERPRINT_RE = re.compile(r"^[0-9a-f]{64}$")
SOURCE_MANIFEST_FIELDS = {"name", "size", "sha256"}
WORLD_OVERVIEW_FIELDS = {
    "version",
    "content",
    "factsFingerprint",
    "coverageFingerprint",
    "finalizedAt",
}
WORLD_OVERVIEW_V3_FIELDS = WORLD_OVERVIEW_FIELDS | {"genre"}
# Public compatibility fixture for unmarked layout-v1 projects. Runtime path
# checks below always resolve the active layout through screenplay_storage_paths.
EMPTY_DOWNSTREAM_PLACEHOLDERS = {
    Path("cache/出图队列.json"): {"version": 4, "items": []},
    Path("cache/出图进度.json"): {"version": 3, "items": {}},
}
REQUIRED_PENDING_ASSET_FIELDS = {
    "assetName",
    "productionNotes",
    "scriptSetting",
    "inferenceBasis",
    "aliases",
    "firstRequiredEpisode",
    "firstRequiredOrder",
}


class UserError(Exception):
    pass


def fail(message: str) -> None:
    raise UserError(message)


def _validate_aliases(value: object, location: str, asset_name: str) -> list[str]:
    if not isinstance(value, list):
        fail(f"{location}.aliases 必须是数组")
    aliases: list[str] = []
    seen: set[str] = set()
    for index, alias in enumerate(value, start=1):
        text = clean_text(alias)
        if not text:
            fail(f"{location}.aliases[{index}] 必须是非空字符串")
        key = normalize(text)
        if key == normalize(asset_name):
            fail(f"{location}.aliases 不要重复资产名称“{asset_name}”")
        if key in seen:
            fail(f"{location}.aliases 存在重复称呼“{text}”")
        seen.add(key)
        aliases.append(text)
    return aliases


def validate_asset_record(
    record: object,
    category: str,
    index: int,
    discovered: set[int],
    *,
    require_asset_id: bool,
    allow_entity_id: bool = False,
) -> dict[str, object]:
    """Validate the frozen cumulative-record contract for legacy review only."""
    location = f"assets.{category}[{index}]"
    if category not in CATEGORY_FILES or not isinstance(record, dict):
        fail(f"{location} 必须是完整记录对象")
    missing = sorted(REQUIRED_PENDING_ASSET_FIELDS.difference(record))
    if category in FACTION_CATEGORIES and "faction" not in record:
        missing.append("faction")
    if require_asset_id and "assetId" not in record:
        missing.append("assetId")
    if missing:
        fail(f"{location} 缺少完整记录字段：{', '.join(missing)}")
    allowed = set(REQUIRED_PENDING_ASSET_FIELDS) | {"assetId"}
    if allow_entity_id:
        allowed.add("entityId")
    if category in FACTION_CATEGORIES:
        allowed.add("faction")
    extra = sorted(set(record).difference(allowed))
    if extra:
        fail(f"{location} 含未定义或已取消字段：{', '.join(extra)}")
    if "entityId" in record and not valid_entity_id(record.get("entityId")):
        fail(f"{location}.entityId 必须是 ENTITY-000001 形式的正整数序号")
    asset_name = clean_text(record.get("assetName"))
    if not asset_name or not clean_text(record.get("scriptSetting")):
        fail(f"{location}.assetName 和 scriptSetting 必须是非空字符串")
    for field in ("productionNotes", "inferenceBasis"):
        value = record.get(field)
        if value is not None and not clean_text(value):
            fail(f"{location}.{field} 必须是字符串或 null")
    aliases = _validate_aliases(record.get("aliases"), location, asset_name)
    for field in ("firstRequiredEpisode", "firstRequiredOrder"):
        value = record.get(field)
        if type(value) is not int or value < 1:
            fail(f"{location}.{field} 必须是正整数")
    if record["firstRequiredEpisode"] not in discovered:
        fail(f"{location}.firstRequiredEpisode 不在已切分集数中")
    asset_id = clean_text(record.get("assetId"))
    if asset_id:
        match = ASSET_ID_RE.fullmatch(asset_id)
        if not match or match.group(1) != ASSET_ID_PREFIXES[category]:
            fail(f"{location}.assetId 格式或类别前缀无效：{asset_id}")
        if int(match.group(2)) < 1 or int(match.group(3)) != record["firstRequiredEpisode"]:
            fail(f"{location}.assetId 顺序号或 EP 锚点无效")
    elif require_asset_id:
        fail(f"{location}.assetId 不能为空")
    if category in FACTION_CATEGORIES:
        faction = clean_text(record.get("faction"))
        if faction.count("｜") != 1 or not all(part.strip() for part in faction.split("｜")):
            fail(f"{location}.faction 必须且只能包含一个“｜”，两侧均不能为空")
    result = dict(record)
    result["assetName"] = asset_name
    result["aliases"] = aliases
    if asset_id:
        result["assetId"] = asset_id
    return result


def now_text() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def canonical_sha256(value: object) -> str:
    payload = json.dumps(
        value,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def read_json(path: Path, label: str) -> object:
    if not path.is_file():
        fail(f"缺少{label}：{path}")
    try:
        return json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, json.JSONDecodeError) as exc:
        fail(f"{label}不是有效 JSON：{exc}")


def validate_source_manifest(value: object, label: str) -> list[dict[str, object]]:
    if not isinstance(value, list) or not value:
        fail(f"{label}必须是非空数组")
    result: list[dict[str, object]] = []
    names: set[str] = set()
    for index, item in enumerate(value, start=1):
        if not isinstance(item, dict) or set(item) != SOURCE_MANIFEST_FIELDS:
            fail(f"{label}[{index}] 必须且只能包含 name、size、sha256")
        name = clean_text(item.get("name"))
        size = item.get("size")
        fingerprint = item.get("sha256")
        if (
            not name
            or name in names
            or Path(name).name != name
            or type(size) is not int
            or size < 1
            or not isinstance(fingerprint, str)
            or not FINGERPRINT_RE.fullmatch(fingerprint)
        ):
            fail(f"{label}[{index}] 含无效或重复来源记录")
        names.add(name)
        result.append({"name": name, "size": size, "sha256": fingerprint})
    return result


def pending_revision(value: object) -> str:
    return canonical_sha256(value)


def _validate_expected_fingerprint(value: object, label: str) -> str:
    if not isinstance(value, str) or not FINGERPRINT_RE.fullmatch(value):
        fail(f"人工确认提交.{label} 必须是小写 SHA-256")
    return value


def parse_payload() -> dict[str, object]:
    try:
        value = json.load(sys.stdin)
    except (OSError, json.JSONDecodeError):
        fail("人工确认提交不是有效 JSON")
    if not isinstance(value, dict):
        fail("人工确认提交顶层必须是对象")
    operation = clean_text(value.get("operation"))
    if operation not in OPERATIONS:
        fail("人工确认提交.operation 只能是 save、undo 或 finalize")
    common = {
        "operation",
        "expectedSourceManifest",
        "expectedWorldOverviewFingerprint",
        "expectedDecisionRevision",
    }
    allowed = common | (
        {
            "pendingId",
            "decision",
            "resolution",
            "targetAssetId",
            "targetPendingId",
            "finalAsset",
            "reviewCaseId",
            "caseOptionId",
        }
        if operation == "save"
        else {"pendingId", "reviewCaseId"} if operation == "undo" else set()
    )
    extra = sorted(set(value).difference(allowed))
    if extra:
        fail("人工确认提交含未定义字段：" + "、".join(extra))
    value["expectedSourceManifest"] = validate_source_manifest(
        value.get("expectedSourceManifest"),
        "人工确认提交.expectedSourceManifest",
    )
    _validate_expected_fingerprint(
        value.get("expectedWorldOverviewFingerprint"),
        "expectedWorldOverviewFingerprint",
    )
    _validate_expected_fingerprint(
        value.get("expectedDecisionRevision"),
        "expectedDecisionRevision",
    )
    review_case_id = clean_text(value.get("reviewCaseId"))
    is_review_case = bool(review_case_id)
    if operation in {"save", "undo"} and not (
        clean_text(value.get("pendingId")) or review_case_id
    ):
        fail("人工确认提交必须提供 pendingId 或 reviewCaseId")
    if operation == "save":
        if is_review_case:
            if clean_text(value.get("pendingId")):
                fail("组件级人工确认不得同时提交 pendingId")
            case_option_id = clean_text(value.get("caseOptionId"))
            if not case_option_id:
                fail("组件级人工确认必须提供 caseOptionId")
            forbidden = {
                "decision", "resolution", "targetAssetId", "targetPendingId", "finalAsset",
            }.intersection(value)
            if forbidden:
                fail("组件级人工确认不得提交任意资产变更字段")
            return value
        for field in ("decision", "resolution"):
            if not clean_text(value.get(field)):
                fail(f"人工确认提交.{field} 必须是非空字符串")
        decision = clean_text(value.get("decision"))
        if decision not in DECISIONS:
            fail("人工确认提交.decision 只能是 independent、merge、new_form 或 exclude")
        target_asset_id = clean_text(value.get("targetAssetId"))
        target_pending_id = clean_text(value.get("targetPendingId"))
        if decision in {"merge", "new_form"}:
            if bool(target_asset_id) == bool(target_pending_id):
                fail(f"{decision} 决定必须且只能提供 targetAssetId 或 targetPendingId 之一")
        elif "targetAssetId" in value or "targetPendingId" in value:
            fail(f"{decision} 决定不得提供 targetAssetId 或 targetPendingId")
        requires_final_asset = (
            decision in {"independent", "new_form"}
            or decision == "merge" and bool(target_asset_id)
        )
        if requires_final_asset and not isinstance(value.get("finalAsset"), dict):
            fail("当前决定必须提供人工核定的 finalAsset 完整记录")
        if not requires_final_asset and "finalAsset" in value:
            fail("当前决定不得提供 finalAsset")
    if operation == "undo" and is_review_case and clean_text(value.get("pendingId")):
        fail("组件级撤销不得同时提交 pendingId")
    return value


def load_progress(
    cache: Path,
    current_source_manifest: list[dict[str, object]],
    expected_source_manifest: object,
    expected_overview_fingerprint: object,
) -> tuple[set[int], list[int]]:
    paths = screenplay_storage_paths(cache)
    progress = read_json(paths.reading_progress, "阅读进度")
    if not isinstance(progress, dict):
        fail("阅读进度.json 顶层必须是对象")
    discovered = progress.get("discoveredEpisodes")
    completed = progress.get("completedEpisodes")
    if (
        progress.get("status") != "complete"
        or not isinstance(discovered, list)
        or not discovered
        or not isinstance(completed, list)
        or discovered != completed
        or any(type(item) is not int or item < 1 for item in discovered)
    ):
        fail("必须先完成全部单集分析，才能提交待确认结论")
    progress_manifest = validate_source_manifest(
        progress.get("sourceManifest"),
        "阅读进度.sourceManifest",
    )
    if progress_manifest != current_source_manifest:
        fail("剧本来源已变化，请重新切分和分析后再提交待确认结论")
    if progress_manifest != expected_source_manifest:
        fail("待确认页面依据的剧本来源已经过期，请刷新后重试")

    overview = read_json(paths.world_overview, "世界观总览")
    if (
        not isinstance(overview, dict)
        or set(overview) not in (WORLD_OVERVIEW_FIELDS, WORLD_OVERVIEW_V3_FIELDS)
        or overview.get("version") not in {2, 3}
        or not clean_text(overview.get("content"))
        or not isinstance(overview.get("factsFingerprint"), str)
        or not FINGERPRINT_RE.fullmatch(overview["factsFingerprint"])
        or not isinstance(overview.get("coverageFingerprint"), str)
        or not FINGERPRINT_RE.fullmatch(overview["coverageFingerprint"])
    ):
        fail("必须先完成有效的 version 2 或 version 3 世界观总览，才能提交待确认结论")
    if canonical_sha256(overview) != expected_overview_fingerprint:
        fail("待确认页面依据的世界观总览已经过期，请刷新后重试")

    facts = validate_fact_library(
        read_json(paths.cumulative_records / "世界观记录.json", "世界观记录"),
        fail=fail,
    )
    facts_fingerprint = world_facts_fingerprint(facts)
    receipt = read_json(paths.world_pagination_progress, "世界观分页进度")
    expected_offsets = list(range(0, len(facts), WORLD_PAGE_SIZE))
    if (
        overview.get("factsFingerprint") != facts_fingerprint
        or not isinstance(receipt, dict)
        or set(receipt) != WORLD_RECEIPT_FIELDS
        or receipt.get("factsFingerprint") != facts_fingerprint
        or receipt.get("totalRecords") != len(facts)
        or receipt.get("pageSize") != WORLD_PAGE_SIZE
        or receipt.get("coveredOffsets") != expected_offsets
        or receipt.get("nextOffset") is not None
        or receipt.get("complete") is not True
        or overview.get("coverageFingerprint") != canonical_sha256(receipt)
    ):
        fail("世界观总览与当前事实库或分页凭证不一致，请重新生成总览")
    return set(discovered), discovered


def assert_no_downstream_artifacts(root: Path, cache: Path | None = None) -> None:
    cache_root = cache if cache is not None else root / "cache"
    paths = screenplay_storage_paths(cache_root)
    downstream = (
        (paths.visual_spec_progress, None),
        (paths.validation_receipt, None),
        (paths.workbook_scope, None),
        (paths.image_queue, {"version": 4, "items": []}),
        (paths.image_progress, {"version": 3, "items": {}}),
        (root / "输出" / "剧本资产制表.xlsx", None),
    )
    existing = []
    for path, placeholder in downstream:
        if not path.exists():
            continue
        if placeholder is not None:
            try:
                if json.loads(path.read_text(encoding="utf-8-sig")) == placeholder:
                    continue
            except (OSError, json.JSONDecodeError):
                pass
        existing.append(path.as_posix())
    if existing:
        fail("已经建立依赖资产 ID 的下游产物，禁止自动整理编号：" + "、".join(existing))


def load_assets(cache: Path) -> dict[str, list[dict[str, object]]]:
    registry = screenplay_storage_paths(cache).cumulative_records
    result: dict[str, list[dict[str, object]]] = {}
    for category, filename in CATEGORY_FILES.items():
        value = read_json(registry / filename, filename)
        if not isinstance(value, list) or any(not isinstance(item, dict) for item in value):
            fail(f"{filename} 顶层必须是完整记录数组")
        result[category] = [dict(item) for item in value]
    return result


def find_asset(
    assets: dict[str, list[dict[str, object]]], asset_id: str
) -> tuple[str, dict[str, object]]:
    matches = [
        (category, record)
        for category, records in assets.items()
        for record in records
        if clean_text(record.get("assetId")) == asset_id
    ]
    if len(matches) != 1:
        fail(f"targetAssetId 无法唯一命中累计资产：{asset_id}")
    return matches[0]


def validate_final_asset(
    value: object,
    category: str,
    discovered: set[int],
) -> dict[str, object]:
    if not isinstance(value, dict):
        fail("finalAsset 必须是完整记录对象")
    forbidden_ids = sorted({"assetId", "entityId"}.intersection(value))
    if forbidden_ids:
        fail(
            "finalAsset 不得填写 " + "、".join(forbidden_ids)
            + "；实体与资产编号由固定脚本统一生成"
        )
    record = validate_asset_record(
        value,
        category,
        1,
        discovered,
        require_asset_id=False,
        allow_entity_id=False,
    )
    if record.get("productionNotes") is not None or record.get("inferenceBasis") is not None:
        fail("人工确认阶段不得提前填写视觉规格字段")
    return record
