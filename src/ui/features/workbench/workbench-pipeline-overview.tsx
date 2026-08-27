import * as React from "react"
import { LoaderCircle, Pause, Play } from "lucide-react"

import { WorkbenchStageCard } from "@/features/workbench/workbench-stage-card"
import { type StageTimingDisplay, useProjectStageTimingDisplay } from "@/features/workbench/use-workbench-stage-timings"
import type { JsonRecord } from "@/features/workbench/workbench-types"
import { cn } from "@/lib/utils"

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
  pendingAssetsReady: boolean
  screenplaySource: string
  showSummaryProgressPercent: boolean
  showVisualSpecsCard: boolean
  stageTimingDisplay: StageTimingDisplay
  startTaskAction: string | null
  startTaskAllowed: boolean
  startTaskIntent: "start" | "resume" | "none"
  summaryProgress: number
  visualSpecsTask: JsonRecord | null
  activateStage: (stage: JsonRecord) => void
  pause: () => void
  start: () => void
  runtimeControls?: React.ReactNode
}

export function WorkbenchPipelineOverview({ studio }: { studio: WorkbenchPipelineOverviewStudio }) {
  const {
    activeProjectAvailable, projectBusy, pauseTaskAllowed, activeProjectId,
    pipelineActuallyRunning, activePipelineStageId, busyAction, currentStageLabel,
    displayPipelineStages, pause, pendingAssetsReady, screenplaySource,
    showSummaryProgressPercent, showVisualSpecsCard, stageTimingDisplay, start,
    startTaskAction, startTaskAllowed, startTaskIntent, summaryProgress,
    visualSpecsTask, activateStage, runtimeControls,
  } = studio
  const { activeStageElapsedSeconds, stageElapsedSeconds } = (
    useProjectStageTimingDisplay(stageTimingDisplay, activeProjectId, activePipelineStageId)
  )
  const startBusy = Boolean(startTaskAction && busyAction === startTaskAction)
  const taskRunning = pipelineActuallyRunning || pauseTaskAllowed
  const taskLabel = taskRunning
    ? "暂停任务"
    : startTaskIntent === "start" ? "开始任务" : startTaskIntent === "resume" ? "继续任务" : "暂无可执行任务"
  const taskDisabled = taskRunning
    ? !pauseTaskAllowed || busyAction === "pause-task"
    : true

  return (
    <section className="command-panel command-pipeline" aria-labelledby="pipeline-control-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="command-kicker">Pipeline control</p>
          <h2 id="pipeline-control-title" className="mt-1 text-xl font-medium">制作流程</h2>
        </div>
        <button
          type="button"
          data-state={taskRunning ? "running" : "paused"}
          className={cn("command-task-toggle", taskRunning && "is-running")}
          onClick={taskRunning ? pause : start}
          disabled={taskDisabled}
          aria-label={taskLabel}
        >
          <span className="command-task-toggle-icon" aria-hidden="true">
            {startBusy || busyAction === "pause-task" ? <span className="is-visible"><LoaderCircle className="animate-spin" /></span> : <>
              <span className={cn(!taskRunning && "is-visible")}><Play /></span>
              <span className={cn(taskRunning && "is-visible")}><Pause /></span>
            </>}
          </span>
          <span className="command-task-toggle-copy" aria-hidden="true"><span className={cn("command-task-toggle-stack", taskRunning && "is-running")}><span>{startTaskIntent === "start" ? "开始任务" : "继续任务"}</span><span>暂停任务</span></span></span>
        </button>
      </div>

      <p role="note" className="mt-3 rounded-lg border border-warning/25 bg-warning/5 px-3 py-2 text-xs text-muted-foreground">
        <strong className="font-semibold text-warning">实验功能 / 1.3.0 暂未开放。</strong>
        当前正式流程请使用外部资产表注册。
      </p>

      <div className="command-stages">
        <div className="grid grid-cols-6 gap-[10px]">
          {showVisualSpecsCard && (
            <div className="col-span-6 rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs" aria-live="polite">
              <p className="font-semibold text-foreground">当前阶段：资产设定生成中</p>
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
                interactionDisabled={projectBusy || Boolean(busyAction)}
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
