import * as React from "react"
import { Ban, LoaderCircle, Pause, Play } from "lucide-react"

import { WorkbenchStageCard } from "@/features/workbench/workbench-stage-card"
import { type StageTimingDisplay, useProjectStageTimingDisplay } from "@/features/workbench/use-workbench-stage-timings"
import type { JsonRecord } from "@/features/workbench/workbench-types"
import { cn } from "@/lib/utils"
import { stageInteractionDisabled } from "./production-pipeline-presentation.mjs"

export type WorkbenchPipelineOverviewStudio = {
  activeProjectAvailable: boolean
  projectBusy: boolean
  activeProjectId: string | null
  pauseTaskAllowed: boolean
  pipelineActuallyRunning: boolean
  activePipelineStageId: string | null | undefined
  busyAction: string | null
  currentStageLabel: string
  displayPipelineStages: JsonRecord[]
  screenplaySource: string
  showSummaryProgressPercent: boolean
  showVisualSpecsCard: boolean
  stageTimingDisplay: StageTimingDisplay
  startTaskAction: string | null
  startTaskAllowed: boolean
  startTaskIntent: "start" | "resume" | "none"
  summaryProgress: number
  visualSpecsTask: JsonRecord | null
  screenplayTaskControl?: {
    running: boolean
    busy: boolean
    canCancel: boolean
    canPause: boolean
    canStart: boolean
    intent: "start" | "resume" | "recover" | "restart"
  }
  activateStage: (stage: JsonRecord) => void
  cancel?: () => void
  pause: () => void
  start: () => void
  runtimeControls?: React.ReactNode
  idleEntry?: { label: string; activate: () => void }
}

export function WorkbenchPipelineOverview({ studio }: { studio: WorkbenchPipelineOverviewStudio }) {
  const {
    activeProjectAvailable, projectBusy, pauseTaskAllowed, activeProjectId,
    pipelineActuallyRunning, activePipelineStageId, busyAction, currentStageLabel,
    displayPipelineStages, pause, screenplaySource,
    showSummaryProgressPercent, showVisualSpecsCard, stageTimingDisplay, start,
    startTaskAction, startTaskAllowed, startTaskIntent, summaryProgress,
    visualSpecsTask, screenplayTaskControl,
    activateStage, cancel, runtimeControls, idleEntry,
  } = studio
  const { activeStageElapsedSeconds, stageElapsedSeconds } = (
    useProjectStageTimingDisplay(stageTimingDisplay, activeProjectId, activePipelineStageId)
  )
  const startBusy = screenplayTaskControl?.busy
    ?? Boolean(startTaskAction && busyAction === startTaskAction)
  const taskRunning = screenplayTaskControl?.running
    ?? (pipelineActuallyRunning || pauseTaskAllowed)
  const effectiveStartIntent = screenplayTaskControl?.intent ?? startTaskIntent
  const nextEntry = ["recover", "restart"].includes(effectiveStartIntent) ? undefined : idleEntry
  const startLabel = nextEntry?.label ?? (effectiveStartIntent === "recover" ? "恢复完成状态"
    : effectiveStartIntent === "restart" ? "重新开始分析"
    : effectiveStartIntent === "start" ? "开始任务" : effectiveStartIntent === "resume" ? "继续任务" : "暂无可执行任务")
  const taskLabel = taskRunning
    ? "暂停任务"
    : startLabel
  const taskDisabled = taskRunning
    ? screenplayTaskControl
      ? !screenplayTaskControl.canPause || screenplayTaskControl.busy
      : !pauseTaskAllowed || busyAction === "pause-task"
    : nextEntry ? !activeProjectAvailable || Boolean(busyAction) || Boolean(screenplayTaskControl?.busy)
    : screenplayTaskControl
      ? !screenplayTaskControl.canStart || screenplayTaskControl.busy
      : true
  return (
    <section className="command-panel command-pipeline" aria-labelledby="pipeline-control-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="command-kicker">Pipeline control</p>
          <h2 id="pipeline-control-title" className="mt-1 text-xl font-medium">制作流程</h2>
        </div>
        <div className="command-pipeline-actions">
          <button
            type="button"
            data-state={taskRunning ? "running" : "paused"}
            className={cn("command-task-toggle", taskRunning && "is-running")}
            onClick={taskRunning ? pause : nextEntry?.activate ?? start}
            disabled={taskDisabled}
            aria-label={taskLabel}
          >
            <span className="command-task-toggle-icon" aria-hidden="true">
              {startBusy || busyAction === "pause-task" ? <span className="is-visible"><LoaderCircle className="animate-spin" /></span> : <>
                <span className={cn(!taskRunning && "is-visible")}><Play /></span>
                <span className={cn(taskRunning && "is-visible")}><Pause /></span>
              </>}
            </span>
            <span className="command-task-toggle-copy" aria-hidden="true"><span className={cn("command-task-toggle-stack", taskRunning && "is-running")}><span>{startLabel}</span><span>暂停任务</span></span></span>
          </button>
          {screenplayTaskControl && cancel && (
            <button
              type="button"
              className="command-task-cancel"
              onClick={cancel}
              disabled={!screenplayTaskControl.canCancel || screenplayTaskControl.busy}
            >
              <Ban aria-hidden="true" />
              取消
            </button>
          )}
        </div>
      </div>

      <div className="command-stages">
        <div className="grid grid-cols-3 gap-[10px] lg:grid-cols-6">
          {showVisualSpecsCard && (
            <div className="col-span-6 rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs" aria-live="polite">
              <p className="font-semibold text-foreground">当前阶段：制作说明生成中</p>
              <p className="mt-1 text-muted-foreground">
                正在处理：{visualSpecsTask?.assetId
                  ? `当前${visualSpecsTask.sheetName ?? "资产"} ${visualSpecsTask.assetId}`
                  : "正在准备下一项资产"}
              </p>
            </div>
          )}
          {displayPipelineStages.map((stage: JsonRecord, index: number) => {
            const completedElapsedSeconds = activeProjectId
              ? stageElapsedSeconds[String(stage.id)] ?? null
              : null
            return (
              <WorkbenchStageCard
                key={stage.id}
                index={index}
                activeProjectAvailable={activeProjectAvailable}
                activePipelineStageId={activePipelineStageId}
                activeStageElapsedSeconds={activeStageElapsedSeconds}
                completedElapsedSeconds={completedElapsedSeconds}
                interactionDisabled={stage.state === "skipped" || stageInteractionDisabled(stage, { projectBusy, busyAction })}
                onActivate={activateStage}
                pipelineActuallyRunning={pipelineActuallyRunning}
                stage={stage}
              />
            )
          })}
        </div>
      </div>

      {runtimeControls}
      <span className="sr-only" aria-live="polite">
        {currentStageLabel}；剧本来源 {screenplaySource}；流水线进度 {showSummaryProgressPercent ? `${Math.round(summaryProgress)}%` : "计算中"}
      </span>
    </section>
  )
}
