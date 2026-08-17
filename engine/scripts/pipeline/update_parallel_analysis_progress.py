"""Maintain the script-owned readable progress for protocol-v2 analysis."""

from __future__ import annotations

import json
import sys
from datetime import datetime, timezone
from pathlib import Path

LIB_DIR = Path(__file__).resolve().parents[1] / "lib"
if str(LIB_DIR) not in sys.path:
    sys.path.insert(0, str(LIB_DIR))

from pipeline_protocol import (  # noqa: E402
    ProtocolError,
    acquire_pipeline_lock,
    atomic_write_json,
    read_json,
    release_pipeline_lock,
)
from screenplay_storage_layout import (  # noqa: E402
    ScreenplayStorageLayoutError,
    resolve_screenplay_cache_root,
)
from project_storage_layout import screenplay_storage_paths  # noqa: E402


MAX_SYNC_PAYLOAD_BYTES = 64 * 1024
PROGRESS_LOCK_NAME = ".parallel-analysis-progress.lock"


class UserError(Exception):
    pass


def fail(message: str) -> None:
    raise UserError(message)


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def positive_int(value: object, label: str) -> int:
    if type(value) is not int or value < 1:
        fail(f"{label} 必须是正整数")
    return value


def nonnegative_int(value: object, label: str) -> int:
    if type(value) is not int or value < 0:
        fail(f"{label} 必须是非负整数")
    return value


def episode_list(value: object, label: str, discovered: list[int]) -> list[int]:
    if not isinstance(value, list):
        fail(f"{label} 必须是数组")
    if any(type(item) is not int or item not in discovered for item in value):
        fail(f"{label} 含无效集数")
    if len(set(value)) != len(value):
        fail(f"{label} 含重复集数")
    present = set(value)
    return [episode for episode in discovered if episode in present]


def sync_payload() -> dict[str, object]:
    payload = sys.stdin.buffer.read(MAX_SYNC_PAYLOAD_BYTES + 1)
    if not payload or len(payload) > MAX_SYNC_PAYLOAD_BYTES:
        fail("candidate-sync 输入大小无效")
    try:
        value = json.loads(payload.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        fail("candidate-sync 输入不是有效 UTF-8 JSON")
    if not isinstance(value, dict) or set(value) != {"completedEpisodes"}:
        fail("candidate-sync 输入字段无效")
    return value


def update_progress(progress: dict[str, object], event: str, arguments: list[str]) -> None:
    discovered_value = progress.get("discoveredEpisodes")
    if progress.get("analysisProtocolVersion") != 2 or not isinstance(discovered_value, list):
        fail("阅读进度尚未初始化并发候选协议")
    discovered = episode_list(discovered_value, "discoveredEpisodes", discovered_value)
    if not discovered:
        fail("阅读进度没有可分析集数")
    completed = episode_list(
        progress.get("candidateCompletedEpisodes", []),
        "candidateCompletedEpisodes",
        discovered,
    )
    active = episode_list(progress.get("activeEpisodes", []), "activeEpisodes", discovered)
    active = [episode for episode in active if episode not in completed]

    if event == "candidate-sync":
        if arguments:
            fail("candidate-sync 不接受位置参数")
        completed = episode_list(
            sync_payload()["completedEpisodes"], "completedEpisodes", discovered,
        )
        active = []
        progress.update({
            "analysisPhase": "candidate_extraction",
            "candidateCompletedEpisodes": completed,
            "activeEpisodes": active,
            "coreferenceStatus": "not_started",
            "coreferenceCaseTotal": 0,
            "coreferenceCompletedCaseCount": 0,
            "residualStatus": "not_started",
            "residualCaseTotal": 0,
            "residualCompletedCaseCount": 0,
        })
    elif event in {"candidate-start", "candidate-complete"}:
        if len(arguments) != 1:
            fail(f"{event} 必须提供一个集数")
        try:
            episode = positive_int(int(arguments[0]), "episode")
        except ValueError:
            fail("episode 必须是正整数")
        if episode not in discovered:
            fail("episode 不属于当前切分结果")
        if event == "candidate-start":
            if episode in completed:
                fail("已完成候选集不能重新标记为活动")
            if episode not in active:
                active = [*active, episode]
        else:
            completed = [*completed, episode]
            active = [item for item in active if item != episode]
        progress.update({
            "analysisPhase": "candidate_extraction",
            "candidateCompletedEpisodes": episode_list(completed, "candidateCompletedEpisodes", discovered),
            "activeEpisodes": episode_list(active, "activeEpisodes", discovered),
            "coreferenceStatus": "not_started",
            "residualStatus": "not_started",
            "residualCaseTotal": 0,
            "residualCompletedCaseCount": 0,
        })
    elif event == "coreference-preparing":
        if arguments:
            fail("coreference-preparing 不接受位置参数")
        if completed != discovered:
            fail("候选屏障尚未满足，不能准备身份与视觉形态案件")
        progress.update({
            "analysisPhase": "coreference_preparation",
            "candidateCompletedEpisodes": completed,
            "activeEpisodes": [],
            "coreferenceStatus": "preparing",
            "coreferenceCaseTotal": 0,
            "coreferenceCompletedCaseCount": 0,
            "residualStatus": "not_started",
            "residualCaseTotal": 0,
            "residualCompletedCaseCount": 0,
        })
    elif event == "coreference-resolving":
        if len(arguments) != 2:
            fail("coreference-resolving 必须提供案件总数和已完成数")
        try:
            total = nonnegative_int(int(arguments[0]), "案件总数")
            resolved = nonnegative_int(int(arguments[1]), "已完成案件数")
        except ValueError:
            fail("案件数量必须是非负整数")
        if completed != discovered or resolved > total:
            fail("身份与视觉形态案件进度与候选屏障不一致")
        progress.update({
            "analysisPhase": "coreference_resolution",
            "candidateCompletedEpisodes": completed,
            "activeEpisodes": [],
            "coreferenceStatus": "in_progress" if resolved < total else "ready_to_finalize",
            "coreferenceCaseTotal": total,
            "coreferenceCompletedCaseCount": resolved,
            "residualStatus": "not_started",
            "residualCaseTotal": 0,
            "residualCompletedCaseCount": 0,
        })
    elif event == "case-complete":
        if len(arguments) != 1:
            fail("case-complete 必须提供已完成案件数")
        try:
            resolved = nonnegative_int(int(arguments[0]), "已完成案件数")
        except ValueError:
            fail("已完成案件数必须是非负整数")
        total = nonnegative_int(progress.get("coreferenceCaseTotal"), "案件总数")
        previous = nonnegative_int(
            progress.get("coreferenceCompletedCaseCount"), "原已完成案件数",
        )
        if progress.get("analysisPhase") != "coreference_resolution" \
                or resolved < previous or resolved > total:
            fail("身份与视觉形态案件完成进度发生回退或越界")
        progress.update({
            "coreferenceStatus": "in_progress" if resolved < total else "ready_to_finalize",
            "coreferenceCompletedCaseCount": resolved,
        })
    elif event == "residual-preparing":
        if arguments:
            fail("residual-preparing 不接受位置参数")
        total = nonnegative_int(progress.get("coreferenceCaseTotal"), "首轮案件总数")
        resolved = nonnegative_int(
            progress.get("coreferenceCompletedCaseCount"), "首轮已完成案件数",
        )
        if completed != discovered or resolved != total \
                or progress.get("coreferenceStatus") != "ready_to_finalize":
            fail("首轮身份与视觉形态案件尚未全部回执，不能复查残余候选")
        progress.update({
            "analysisPhase": "residual_targeting",
            "activeEpisodes": [],
            "residualStatus": "preparing",
            "residualCaseTotal": 0,
            "residualCompletedCaseCount": 0,
        })
    elif event == "residual-resolving":
        if len(arguments) != 2:
            fail("residual-resolving 必须提供残余案件总数和已完成数")
        try:
            total = nonnegative_int(int(arguments[0]), "残余案件总数")
            resolved = nonnegative_int(int(arguments[1]), "已完成残余案件数")
        except ValueError:
            fail("残余案件数量必须是非负整数")
        if completed != discovered or resolved > total \
                or progress.get("analysisPhase") not in {
                    "residual_review", "residual_targeting", "residual_resolution",
                } \
                or progress.get("residualStatus") not in {"preparing", "in_progress", "ready"}:
            fail("残余身份与视觉形态进度与单次复查状态不一致")
        previous_total = nonnegative_int(progress.get("residualCaseTotal", 0), "原残余案件总数")
        previous = nonnegative_int(
            progress.get("residualCompletedCaseCount", 0), "原已完成残余案件数",
        )
        if progress.get("analysisPhase") == "residual_resolution" \
                and (total != previous_total or resolved < previous):
            fail("残余身份与视觉形态案件进度发生回退或案件总数变化")
        progress.update({
            "analysisPhase": "residual_resolution",
            "activeEpisodes": [],
            "residualStatus": "in_progress" if resolved < total else "ready",
            "residualCaseTotal": total,
            "residualCompletedCaseCount": resolved,
        })
    elif event == "residual-case-complete":
        if len(arguments) != 1:
            fail("residual-case-complete 必须提供已完成残余案件数")
        try:
            resolved = nonnegative_int(int(arguments[0]), "已完成残余案件数")
        except ValueError:
            fail("已完成残余案件数必须是非负整数")
        total = nonnegative_int(progress.get("residualCaseTotal"), "残余案件总数")
        previous = nonnegative_int(
            progress.get("residualCompletedCaseCount"), "原已完成残余案件数",
        )
        if progress.get("analysisPhase") != "residual_resolution" \
                or progress.get("residualStatus") not in {"in_progress", "ready"} \
                or resolved < previous or resolved > total:
            fail("残余身份与视觉形态案件完成进度发生回退或越界")
        progress.update({
            "residualStatus": "in_progress" if resolved < total else "ready",
            "residualCompletedCaseCount": resolved,
        })
    elif event == "finalizing":
        if arguments:
            fail("finalizing 不接受位置参数")
        total = nonnegative_int(progress.get("coreferenceCaseTotal"), "案件总数")
        resolved = nonnegative_int(
            progress.get("coreferenceCompletedCaseCount"), "已完成案件数",
        )
        residual_total = nonnegative_int(progress.get("residualCaseTotal"), "残余案件总数")
        residual_resolved = nonnegative_int(
            progress.get("residualCompletedCaseCount"), "已完成残余案件数",
        )
        if completed != discovered or resolved != total \
                or progress.get("residualStatus") != "ready" \
                or residual_resolved != residual_total:
            fail("首轮或残余身份与视觉形态案件尚未全部回执，不能进入正式合并")
        progress.update({
            "analysisPhase": "finalizing",
            "activeEpisodes": [],
            "coreferenceStatus": "finalizing",
        })
    else:
        fail(f"未知并发分析进度事件：{event}")

    progress["status"] = "in_progress"
    progress["currentEpisode"] = None
    progress["currentStartedAt"] = None
    progress["currentSessionToken"] = None
    progress["currentResumedAt"] = None
    progress["updatedAt"] = now_iso()


def main() -> None:
    if len(sys.argv) < 3:
        fail("用法：update_parallel_analysis_progress.py <project-root> <event> [arguments]")
    root = Path(sys.argv[1]).resolve(strict=True)
    if not root.is_dir():
        fail("项目根不是普通目录")
    try:
        cache = resolve_screenplay_cache_root(root)
    except ScreenplayStorageLayoutError as exc:
        fail(str(exc))
    progress_path = screenplay_storage_paths(cache).reading_progress
    lock = acquire_pipeline_lock(
        cache,
        "parallel_analysis_progress",
        "reading-progress",
        lease_mode="transient",
        lock_name=PROGRESS_LOCK_NAME,
    )
    try:
        progress = read_json(progress_path)
        if not isinstance(progress, dict):
            fail("阅读进度顶层必须是对象")
        update_progress(progress, sys.argv[2], sys.argv[3:])
        atomic_write_json(progress_path, progress)
    finally:
        release_pipeline_lock(cache, lock, lock_name=PROGRESS_LOCK_NAME)
    print(json.dumps({
        "ok": True,
        "event": sys.argv[2],
        "analysisPhase": progress["analysisPhase"],
        "candidateCompleted": len(progress.get("candidateCompletedEpisodes", [])),
        "candidateTotal": len(progress.get("discoveredEpisodes", [])),
        "activeEpisodes": progress.get("activeEpisodes", []),
        "coreferenceCompleted": progress.get("coreferenceCompletedCaseCount", 0),
        "coreferenceTotal": progress.get("coreferenceCaseTotal", 0),
        "residualStatus": progress.get("residualStatus", "not_started"),
        "residualCompleted": progress.get("residualCompletedCaseCount", 0),
        "residualTotal": progress.get("residualCaseTotal", 0),
    }, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (UserError, ProtocolError, ScreenplayStorageLayoutError, OSError) as exc:
        print(f"错误：{exc}", file=sys.stderr)
        raise SystemExit(1) from None
