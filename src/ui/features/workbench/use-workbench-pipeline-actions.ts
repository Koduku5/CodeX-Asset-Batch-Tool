import * as React from "react"

import {
  createTaskStartGate,
  findLatestActiveProjectTask,
} from "@/services/task-start-coordination.mjs"
import { controlAdapter } from "@/features/workbench/workbench-adapters"
import type { JsonRecord, ProjectCard, ToastState } from "@/features/workbench/workbench-types"
import { safeMessage } from "@/features/workbench/workbench-utils"
import { upstreamPipelineActionIsDisabled } from "@/features/workbench/upstream-pipeline-gate.mjs"

type WorkbookScope = {
  workbookEpisodeStart?: number | null
  workbookEpisodeEnd?: number | null
  workbookAssetTypes?: string[]
}

type PipelineActionOptions = {
  activeProject: ProjectCard | null
  activeProjectId: string | null
  activeTask: JsonRecord | null
  getProjectStageTimings: (projectId: string) => Promise<Record<string, number>>
  notify: (message: string, tone?: ToastState["tone"]) => void
  projectBusy: boolean
  recordProjectTask: (projectId: string, task: JsonRecord) => boolean
  resetProjectStageTimings: (projectId: string) => void
  setBusyAction: (action: string | null) => void
  snapshot: JsonRecord | null
  watchTask: (projectId: string, task: JsonRecord) => Promise<void>
}

const TIMED_FRESH_ACTIONS = new Set([
  "run-full-pipeline", "build-scoped-workbook", "analyze-screenplay", "split",
])

export function useWorkbenchPipelineActions({
  activeProject,
  activeProjectId,
  activeTask,
  getProjectStageTimings,
  notify,
  projectBusy,
  recordProjectTask,
  resetProjectStageTimings,
  setBusyAction,
  snapshot,
  watchTask,
}: PipelineActionOptions) {
  const taskStartGate = React.useRef(createTaskStartGate())

  const runTask = React.useCallback(async (action: string, workbookScope: WorkbookScope = {}) => {
    if (upstreamPipelineActionIsDisabled(action)) {
      notify("实验功能 / 1.3.0 暂未开放。当前正式流程请使用外部资产表注册。", "warning")
      return false
    }
    if (!activeProjectId || projectBusy || !taskStartGate.current.tryEnter()) return false
    const projectId = activeProjectId
    setBusyAction(action)
    try {
      const savedProjectTiming = await getProjectStageTimings(projectId)
      const task = await controlAdapter.startTask({
        projectId,
        action,
        workbookEpisodeStart: workbookScope.workbookEpisodeStart ?? null,
        workbookEpisodeEnd: workbookScope.workbookEpisodeEnd ?? null,
        workbookAssetTypes: workbookScope.workbookAssetTypes ?? [],
      })
      const pipelinePhase = String(snapshot?.pipeline?.phase ?? activeProject?.statusSummary?.phase ?? "")
      const resumesAfterDesktopRestart = Object.keys(savedProjectTiming).length > 0
        && !["complete", "waiting-generation"].includes(pipelinePhase)
      const resumesInterruptedRun = ["paused", "failed"].includes(String(activeTask?.status))
        || resumesAfterDesktopRestart
      if (!resumesInterruptedRun && TIMED_FRESH_ACTIONS.has(action)) {
        resetProjectStageTimings(projectId)
      }
      recordProjectTask(projectId, task)
      notify("任务已进入当前项目的独立队列")
      void watchTask(projectId, task)
      return true
    } catch (error) {
      if ((error as JsonRecord)?.code === "PROJECT_TASK_BUSY") {
        try {
          const { tasks } = await controlAdapter.listTasks({ projectId })
          const active = findLatestActiveProjectTask(tasks)
          if (active) {
            recordProjectTask(projectId, active)
            void watchTask(projectId, active)
            if (active.action === action) {
              notify("任务已经启动，正在同步当前状态", "warning")
              return true
            }
            const message = active.status === "pausing"
              ? "上一任务仍在安全停止，请等待显示“已暂停”后再点击阶段卡片"
              : "当前项目仍有任务正在运行，请先暂停或等待完成"
            notify(message, "warning")
            return false
          }
        } catch {
          // Keep the original start failure when reconciliation itself is unavailable.
        }
      }
      notify(safeMessage(error, "任务启动失败"), "error")
      return false
    } finally {
      taskStartGate.current.leave()
      setBusyAction(null)
    }
  }, [activeProject?.statusSummary?.phase, activeProjectId, activeTask?.status, getProjectStageTimings, notify, projectBusy, recordProjectTask, resetProjectStageTimings, setBusyAction, snapshot?.pipeline?.phase, watchTask])

  return { runTask }
}
