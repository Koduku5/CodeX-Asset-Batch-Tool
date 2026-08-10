import * as React from "react"

import { controlAdapter } from "@/features/workbench/workbench-adapters"
import type { JsonRecord, ProjectCard, ToastState } from "@/features/workbench/workbench-types"
import { safeMessage } from "@/features/workbench/workbench-utils"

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
  const runTask = React.useCallback(async (action: string, workbookScope: WorkbookScope = {}) => {
    if (!activeProjectId || projectBusy) return false
    setBusyAction(action)
    try {
      const savedProjectTiming = await getProjectStageTimings(activeProjectId)
      const task = await controlAdapter.startTask({
        projectId: activeProjectId,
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
        resetProjectStageTimings(activeProjectId)
      }
      recordProjectTask(activeProjectId, task)
      notify("任务已进入当前项目的独立队列")
      void watchTask(activeProjectId, task)
      return true
    } catch (error) {
      notify(safeMessage(error, "任务启动失败"), "error")
      return false
    } finally {
      setBusyAction(null)
    }
  }, [activeProject?.statusSummary?.phase, activeProjectId, activeTask?.status, getProjectStageTimings, notify, projectBusy, recordProjectTask, resetProjectStageTimings, setBusyAction, snapshot?.pipeline?.phase, watchTask])

  return { runTask }
}
