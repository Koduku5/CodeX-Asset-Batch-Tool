"""Prepare and atomically commit one final asset visual specification at a time."""

from __future__ import annotations

import json
import sys
from datetime import datetime, timezone
from pathlib import Path

LIB_DIR = Path(__file__).resolve().parents[1] / "lib"
if str(LIB_DIR) not in sys.path:
    sys.path.insert(0, str(LIB_DIR))

from pipeline_protocol import (  # noqa: E402
    acquire_pipeline_lock,
    atomic_write_json,
    read_json,
    recover_pending_transaction,
    release_pipeline_lock,
    transactional_commit_json,
)
from source_manifest_protocol import validate_root_and_sources  # noqa: E402
from world_records_protocol import canonical_sha256  # noqa: E402
from asset_visual_spec_inputs import (  # noqa: E402
    CATEGORY_FILES,
    CATEGORY_LABELS,
    MAX_TEXT_LENGTH,
    load_visual_spec_inputs,
    registry_fingerprints,
    tracked_input_paths,
)
from asset_visual_spec_staging import (  # noqa: E402
    STAGING_VERSION,
    create_session,
    read_overview_content,
    read_result,
    read_session,
    read_work,
    result_path,
    verify_inputs,
)


PROGRESS_VERSION = 1

def fail(message: str) -> None:
    raise ValueError(message)


def now_text() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def clean_text(value: object) -> str:
    return value.strip() if isinstance(value, str) else ""


def load_state(root: Path, *, full_source_check: bool) -> dict[str, object]:
    return load_visual_spec_inputs(root, full_source_check=full_source_check, fail=fail)


def progress_path(state: dict[str, object]) -> Path:
    return Path(state["cache"]) / "视觉规格回填进度.json"


def validate_saved_progress(value: object) -> dict[str, object] | None:
    if value is None:
        return None
    if not isinstance(value, dict) or value.get("version") != PROGRESS_VERSION:
        fail("视觉规格回填进度格式无效")
    required = {
        "version", "status", "overviewFingerprint", "assetFactsFingerprint", "total",
        "completedAssetIds", "current", "startedAt", "updatedAt", "completedAt",
    }
    if set(value) != required:
        fail("视觉规格回填进度字段结构无效")
    if value.get("status") == "not_started":
        return None
    if value.get("status") not in {"in_progress", "complete"}:
        fail("视觉规格回填进度状态无效")
    if not isinstance(value.get("completedAssetIds"), list):
        fail("视觉规格回填完成列表无效")
    completed = value.get("completedAssetIds")
    if (
        isinstance(completed, list)
        and (
            any(not isinstance(item, str) or not item.strip() for item in completed)
            or len(set(completed)) != len(completed)
            or type(value.get("total")) is not int
            or value["total"] < len(completed)
        )
    ):
        fail("视觉规格回填完成列表无效")
    return dict(value)


def read_saved_progress(state: dict[str, object]) -> dict[str, object] | None:
    path = progress_path(state)
    if not path.exists():
        return None
    return validate_saved_progress(read_json(path))


def new_progress(state: dict[str, object]) -> dict[str, object]:
    timestamp = now_text()
    total = len(state["assetFacts"])
    return {
        "version": PROGRESS_VERSION,
        "status": "complete" if total == 0 else "in_progress",
        "overviewFingerprint": state["overviewFingerprint"],
        "assetFactsFingerprint": state["assetFactsFingerprint"],
        "total": total,
        "completedAssetIds": [],
        "current": None,
        "startedAt": timestamp,
        "updatedAt": timestamp,
        "completedAt": timestamp if total == 0 else None,
    }


def progress_matches(progress: dict[str, object], state: dict[str, object]) -> bool:
    return progress.get("overviewFingerprint") == state["overviewFingerprint"] and progress.get("assetFactsFingerprint") == state["assetFactsFingerprint"] and progress.get("total") == len(state["assetFacts"])


def session_matches_state(session: dict[str, object], state: dict[str, object]) -> bool:
    return (
        session.get("overviewFingerprint") == state["overviewFingerprint"]
        and session.get("assetFactsFingerprint") == state["assetFactsFingerprint"]
        and session.get("total") == len(state["assetFacts"])
        and session.get("assetIds") == [item["assetId"] for item in state["assetFacts"]]
        and session.get("assetFingerprints") == [
            canonical_sha256(item) for item in state["assetFacts"]
        ]
    )


def progress_matches_session(progress: dict[str, object], session: dict[str, object]) -> bool:
    return progress.get("overviewFingerprint") == session["overviewFingerprint"] and progress.get("assetFactsFingerprint") == session["assetFactsFingerprint"] and progress.get("total") == session["total"]


def request_token(session: dict[str, object], asset: dict[str, object]) -> str:
    return canonical_sha256({
        "overviewFingerprint": session["overviewFingerprint"],
        "assetFactsFingerprint": session["assetFactsFingerprint"],
        "asset": asset,
    })


def validate_work_item(value: object, session: dict[str, object], index: int) -> dict[str, object]:
    required = {
        "version", "index", "overviewFingerprint", "assetFactsFingerprint", "asset",
    }
    if (
        not isinstance(value, dict)
        or set(value) != required
        or value.get("version") != STAGING_VERSION
        or value.get("index") != index
        or value.get("overviewFingerprint") != session["overviewFingerprint"]
        or value.get("assetFactsFingerprint") != session["assetFactsFingerprint"]
        or not isinstance(value.get("asset"), dict)
        or value["asset"].get("assetId") != session["assetIds"][index]
        or value["asset"].get("category") not in CATEGORY_FILES
        or canonical_sha256(value["asset"]) != session["assetFingerprints"][index]
    ):
        fail("视觉规格暂存工作项无效")
    return dict(value["asset"])


def staged_result(
    session: dict[str, object],
    index: int,
    asset: dict[str, object],
    production_notes: str,
    inference_basis: str,
) -> dict[str, object]:
    return {
        "version": STAGING_VERSION,
        "index": index,
        "overviewFingerprint": session["overviewFingerprint"],
        "assetFactsFingerprint": session["assetFactsFingerprint"],
        "requestToken": request_token(session, asset),
        "assetId": asset["assetId"],
        "productionNotes": production_notes,
        "inferenceBasis": inference_basis,
    }


def validate_staged_result(
    value: object,
    session: dict[str, object],
    index: int,
    asset: dict[str, object],
) -> dict[str, object]:
    required = {
        "version", "index", "overviewFingerprint", "assetFactsFingerprint",
        "requestToken", "assetId", "productionNotes", "inferenceBasis",
    }
    if (
        not isinstance(value, dict)
        or set(value) != required
        or value.get("version") != STAGING_VERSION
        or value.get("index") != index
        or value.get("overviewFingerprint") != session["overviewFingerprint"]
        or value.get("assetFactsFingerprint") != session["assetFactsFingerprint"]
        or value.get("requestToken") != request_token(session, asset)
        or value.get("assetId") != asset["assetId"]
    ):
        fail("视觉规格暂存结果无效")
    for field in ("productionNotes", "inferenceBasis"):
        text = clean_text(value.get(field))
        if not text or len(text) > MAX_TEXT_LENGTH:
            fail(f"视觉规格暂存结果.{field} 无效")
    return dict(value)


def validate_progress_assets(progress: dict[str, object], session: dict[str, object]) -> None:
    valid_ids = set(session["assetIds"])
    completed = progress["completedAssetIds"]
    if len(completed) > session["total"] or any(item not in valid_ids for item in completed):
        fail("视觉规格回填完成列表与暂存资产不一致")
    if progress.get("status") == "complete" and len(completed) != session["total"]:
        fail("视觉规格回填完成状态与完成数量不一致")


def seed_legacy_results(
    state: dict[str, object],
    progress: dict[str, object],
) -> dict[int, dict[str, object]]:
    temporary_session = {
        "overviewFingerprint": state["overviewFingerprint"],
        "assetFactsFingerprint": state["assetFactsFingerprint"],
    }
    locations = {
        str(record["assetId"]): record
        for records in state["assets"].values()
        for record in records
    }
    seeded: dict[int, dict[str, object]] = {}
    completed = set(progress["completedAssetIds"])
    for index, asset in enumerate(state["assetFacts"]):
        if asset["assetId"] not in completed:
            continue
        record = locations.get(str(asset["assetId"]))
        production_notes = clean_text(record.get("productionNotes")) if record else ""
        inference_basis = clean_text(record.get("inferenceBasis")) if record else ""
        if not production_notes or not inference_basis:
            fail("旧版视觉规格进度缺少已完成资产的正式结果")
        seeded[index] = staged_result(
            temporary_session,
            index,
            asset,
            production_notes,
            inference_basis,
        )
    return seeded


def ensure_staging_session(
    state: dict[str, object],
    progress: dict[str, object],
) -> dict[str, object]:
    session = read_session(Path(state["cache"]))
    if session is not None and session_matches_state(session, state):
        if session["registryFingerprints"] != registry_fingerprints(state):
            fail("视觉规格暂存会话与资产登记表不一致")
        verify_inputs(Path(state["root"]), session, state["sourceFiles"], full=True)
        validate_progress_assets(progress, session)
        for asset_id in progress["completedAssetIds"]:
            index = session["assetIds"].index(asset_id)
            asset = validate_work_item(
                read_work(Path(state["cache"]), session, index), session, index,
            )
            validate_staged_result(
                read_result(Path(state["cache"]), session, index), session, index, asset,
            )
        return session
    seeded = seed_legacy_results(state, progress)
    session = create_session(
        Path(state["cache"]),
        Path(state["root"]),
        overview_fingerprint=str(state["overviewFingerprint"]),
        asset_facts_fingerprint=str(state["assetFactsFingerprint"]),
        registry_fingerprints=registry_fingerprints(state),
        asset_facts=state["assetFacts"],
        source_files=state["sourceFiles"],
        tracked_files=tracked_input_paths(state),
        overview_content=str(state["overview"]["content"]),
        created_at=now_text(),
        seeded_results=seeded,
    )
    refreshed = load_state(Path(state["root"]), full_source_check=True)
    if not session_matches_state(session, refreshed) or session["registryFingerprints"] != registry_fingerprints(refreshed):
        fail("视觉规格输入在建立暂存会话期间发生变化")
    verify_inputs(Path(refreshed["root"]), session, refreshed["sourceFiles"], full=True)
    validate_progress_assets(progress, session)
    return session


def run_start(root: Path) -> dict[str, object]:
    state = load_state(root, full_source_check=True)
    saved = read_saved_progress(state)
    progress = saved if saved is not None and progress_matches(saved, state) else new_progress(state)
    valid_ids = {item["assetId"] for item in state["assetFacts"]}
    completed = progress.get("completedAssetIds", [])
    if len(set(completed)) != len(completed) or any(item not in valid_ids for item in completed):
        fail("视觉规格回填完成列表与当前资产不一致")
    if progress.get("status") == "complete" and len(completed) != len(valid_ids):
        fail("视觉规格回填完成状态与完成数量不一致")
    if progress["status"] == "in_progress":
        ensure_staging_session(state, progress)
    atomic_write_json(progress_path(state), progress)
    return {
        "ok": True,
        "done": progress["status"] == "complete",
        "completed": len(completed),
        "total": progress["total"],
    }


def load_active_state(root: Path) -> dict[str, object]:
    validated_root, source_files = validate_root_and_sources(str(root))
    cache = validated_root / "cache"
    recover_pending_transaction(cache)
    progress = read_saved_progress({"cache": cache})
    session = read_session(cache)
    if session is None:
        state = load_state(validated_root, full_source_check=True)
        progress = read_saved_progress(state)
        if progress is None or not progress_matches(progress, state):
            fail("视觉规格回填输入已经变化，请重新启动该阶段")
        session = ensure_staging_session(state, progress)
        source_files = state["sourceFiles"]
    if progress is None or not progress_matches_session(progress, session):
        fail("视觉规格回填输入已经变化，请重新启动该阶段")
    validate_progress_assets(progress, session)
    if progress["status"] != "complete":
        verify_inputs(validated_root, session, source_files, full=False)
    return {
        "root": validated_root,
        "cache": cache,
        "sourceFiles": source_files,
        "progress": progress,
        "session": session,
    }


def run_next(root: Path) -> dict[str, object]:
    state = load_active_state(root)
    progress = state["progress"]
    session = state["session"]
    completed = set(progress["completedAssetIds"])
    if progress["status"] == "complete":
        return {"ok": True, "done": True, "completed": len(completed), "total": progress["total"]}
    index = next(
        (item for item, asset_id in enumerate(session["assetIds"]) if asset_id not in completed),
        None,
    )
    if index is None:
        fail("视觉规格回填进度缺少完成状态")
    asset = validate_work_item(read_work(state["cache"], session, index), session, index)
    token = request_token(session, asset)
    timestamp = now_text()
    current = {
        "category": asset["category"],
        "categoryLabel": CATEGORY_LABELS[str(asset["category"])],
        "assetId": asset["assetId"],
        "assetName": asset["assetName"],
        "requestToken": token,
        "startedAt": timestamp,
    }
    progress = {**progress, "current": current, "updatedAt": timestamp}
    atomic_write_json(progress_path(state), progress)
    return {
        "ok": True,
        "done": False,
        "completed": len(completed),
        "total": progress["total"],
        "requestToken": token,
        "worldOverview": read_overview_content(state["cache"], session),
        "asset": asset,
    }


def parse_commit_payload() -> dict[str, str]:
    try:
        value = json.load(sys.stdin)
    except (OSError, json.JSONDecodeError):
        fail("视觉规格回填结果不是有效 JSON")
    required = {"requestToken", "assetId", "productionNotes", "inferenceBasis"}
    if not isinstance(value, dict) or set(value) != required:
        fail("视觉规格回填结果字段结构无效")
    result: dict[str, str] = {}
    for field in required:
        text = clean_text(value.get(field))
        if not text or len(text) > MAX_TEXT_LENGTH:
            fail(f"视觉规格回填结果.{field} 必须是有效非空字符串")
        result[field] = text
    return result


def consolidated_registry_values(
    state: dict[str, object],
    session: dict[str, object],
    final_index: int,
    final_result: dict[str, object],
) -> dict[Path, object]:
    locations: dict[str, tuple[str, int]] = {}
    for category, records in state["assets"].items():
        for record_index, record in enumerate(records):
            asset_id = str(record["assetId"])
            if asset_id in locations:
                fail("无法唯一定位视觉规格回填资产")
            locations[asset_id] = (category, record_index)
    touched: set[str] = set()
    for index in range(session["total"]):
        asset = validate_work_item(read_work(Path(state["cache"]), session, index), session, index)
        raw_result = final_result if index == final_index else read_result(
            Path(state["cache"]), session, index,
        )
        result = validate_staged_result(raw_result, session, index, asset)
        location = locations.get(str(asset["assetId"]))
        if location is None or location[0] != asset["category"]:
            fail("无法唯一定位视觉规格回填资产")
        category, record_index = location
        records = state["assets"][category]
        records[record_index] = {
            **records[record_index],
            "productionNotes": result["productionNotes"],
            "inferenceBasis": result["inferenceBasis"],
        }
        touched.add(category)
    registry = Path(state["cache"]) / "累计记录"
    return {
        registry / CATEGORY_FILES[category]: state["assets"][category]
        for category in CATEGORY_FILES
        if category in touched
    }


def run_commit(root: Path, payload: dict[str, str]) -> dict[str, object]:
    active = load_active_state(root)
    progress = active["progress"]
    session = active["session"]
    if progress.get("status") != "in_progress":
        fail("视觉规格回填进度已经失效")
    current = progress.get("current")
    if (
        not isinstance(current, dict)
        or current.get("assetId") != payload["assetId"]
        or current.get("requestToken") != payload["requestToken"]
        or payload["assetId"] not in session["assetIds"]
    ):
        fail("视觉规格回填结果与当前资产不匹配")
    index = session["assetIds"].index(payload["assetId"])
    asset = validate_work_item(read_work(active["cache"], session, index), session, index)
    if (
        current.get("category") != asset["category"]
        or current.get("requestToken") != request_token(session, asset)
    ):
        fail("视觉规格回填结果与当前资产不匹配")
    category = str(asset["category"])
    result = staged_result(
        session,
        index,
        asset,
        payload["productionNotes"],
        payload["inferenceBasis"],
    )
    completed = list(progress["completedAssetIds"])
    if payload["assetId"] not in completed:
        completed.append(payload["assetId"])
    done = len(completed) == progress["total"]
    timestamp = now_text()
    updated_progress = {
        **progress,
        "status": "complete" if done else "in_progress",
        "completedAssetIds": completed,
        "current": None,
        "updatedAt": timestamp,
        "completedAt": timestamp if done else None,
    }
    values: dict[Path, object] = {result_path(active["cache"], session, index): result}
    if done:
        if set(completed) != set(session["assetIds"]):
            fail("视觉规格回填完成列表与暂存资产不一致")
        verify_inputs(active["root"], session, active["sourceFiles"], full=True)
        state = load_state(active["root"], full_source_check=True)
        if (
            not session_matches_state(session, state)
            or session["registryFingerprints"] != registry_fingerprints(state)
        ):
            fail("视觉规格最终合并前输入完整指纹已经变化")
        values = {
            **consolidated_registry_values(state, session, index, result),
            **values,
        }
        verify_inputs(active["root"], session, active["sourceFiles"], full=False)
        progress_target = progress_path(state)
    else:
        progress_target = progress_path(active)
    values[progress_target] = updated_progress
    transactional_commit_json(
        Path(active["cache"]),
        "asset_visual_spec_commit",
        values,
    )
    return {
        "ok": True,
        "done": done,
        "assetId": payload["assetId"],
        "category": category,
        "categoryLabel": CATEGORY_LABELS[category],
        "completed": len(completed),
        "total": updated_progress["total"],
    }


def main() -> int:
    if len(sys.argv) != 3 or sys.argv[2] not in {"start", "next", "commit"}:
        fail("用法：asset_visual_specs.py <project-root> <start|next|commit>")
    root = Path(sys.argv[1]).expanduser().resolve()
    cache = root / "cache"
    lock = acquire_pipeline_lock(
        cache,
        "asset_visual_specs",
        "visual_specs",
        lease_mode="transient",
    )
    try:
        command = sys.argv[2]
        if command == "start":
            result = run_start(root)
        elif command == "next":
            result = run_next(root)
        else:
            result = run_commit(root, parse_commit_payload())
        print(json.dumps(result, ensure_ascii=False))
        return 0
    finally:
        release_pipeline_lock(cache, lock)


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except SystemExit:
        raise
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        raise SystemExit(1) from None
