"""Progress and staging invariants for the asset visual-spec workflow."""

from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

from asset_visual_spec_inputs import (
    CATEGORY_FILES,
    MAX_TEXT_LENGTH,
    registry_fingerprints,
    tracked_input_paths,
)
from asset_visual_spec_staging import (
    STAGING_VERSION,
    create_session,
    read_result,
    read_session,
    read_work,
    verify_inputs,
)
from pipeline_protocol import read_json
from project_storage_layout import screenplay_storage_paths
from world_records_protocol import canonical_sha256


PROGRESS_VERSION = 1
StateLoader = Callable[..., dict[str, object]]


def fail(message: str) -> None:
    raise ValueError(message)


def now_text() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def clean_text(value: object) -> str:
    return value.strip() if isinstance(value, str) else ""


def progress_path(state: dict[str, object]) -> Path:
    return screenplay_storage_paths(Path(state["cache"])).visual_spec_progress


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
    return (
        progress.get("overviewFingerprint") == state["overviewFingerprint"]
        and progress.get("assetFactsFingerprint") == state["assetFactsFingerprint"]
        and progress.get("total") == len(state["assetFacts"])
    )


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
    return (
        progress.get("overviewFingerprint") == session["overviewFingerprint"]
        and progress.get("assetFactsFingerprint") == session["assetFactsFingerprint"]
        and progress.get("total") == session["total"]
    )


def request_token(session: dict[str, object], asset: dict[str, object]) -> str:
    return canonical_sha256({
        "overviewFingerprint": session["overviewFingerprint"],
        "assetFactsFingerprint": session["assetFactsFingerprint"],
        "asset": asset,
    })


def validate_work_item(
    value: object,
    session: dict[str, object],
    index: int,
) -> dict[str, object]:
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


def validate_progress_assets(
    progress: dict[str, object],
    session: dict[str, object],
) -> None:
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
    reload_state: StateLoader,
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
    refreshed = reload_state(Path(state["root"]), full_source_check=True)
    if (
        not session_matches_state(session, refreshed)
        or session["registryFingerprints"] != registry_fingerprints(refreshed)
    ):
        fail("视觉规格输入在建立暂存会话期间发生变化")
    verify_inputs(Path(refreshed["root"]), session, refreshed["sourceFiles"], full=True)
    validate_progress_assets(progress, session)
    return session
