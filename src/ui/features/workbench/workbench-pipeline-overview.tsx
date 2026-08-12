import { LoaderCircle, Pause, Play } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Progress } from "@/components/ui/progress"
import { formatDuration } from "@/features/workbench/workbench-utils"
import {
  type JsonRecord,
} from "@/features/workbench/workbench-types"
import { type StageTimingDisplay, useProjectStageTimingDisplay } from "@/features/workbench/use-workbench-stage-timings"
import { WorkbenchStageCard } from "@/features/workbench/workbench-stage-card"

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
  registerExternalWorkbook: () => void
  pause: () => void
  start: () => void
}

export function WorkbenchPipelineOverview({ studio }: { studio: WorkbenchPipelineOverviewStudio }) {
  const {
    activeProjectAvailable,
    projectBusy,
    pauseTaskAllowed,
    activeProjectId,
    pipelineActuallyRunning,
    activePipelineStageId,
    busyAction,
    currentStageLabel,
    displayPipelineStages,
    pause,
    pendingAssetsReady,
    screenplaySource,
    showSummaryProgressPercent,
    showVisualSpecsCard,
    stageTimingDisplay,
    start,
    startTaskAction,
    startTaskAllowed,
    startTaskIntent,
    summaryProgress,
    visualSpecsTask,
    activateStage,
    registerExternalWorkbook,
  } = studio
  const { activeStageElapsedSeconds, projectElapsedSeconds, stageElapsedSeconds } = (
    useProjectStageTimingDisplay(stageTimingDisplay, activeProjectId, activePipelineStageId)
  )
  const startBusy = Boolean(startTaskAction && busyAction === startTaskAction)
  const startTaskLabel = startTaskIntent === "start"
    ? "开始任务"
    : startTaskIntent === "resume" ? "继续任务" : "暂无可执行任务"

  return (
    <>
      <div className="flex flex-wrap justify-end gap-2 px-1" aria-label="流水线任务操作">
        <Button onClick={start} disabled={!activeProjectAvailable || !startTaskAllowed || projectBusy || pendingAssetsReady || startBusy}>
          {startBusy ? <LoaderCircle className="animate-spin" /> : <Play />}{startTaskLabel}
        </Button>
        <Button variant="destructive" onClick={pause} disabled={!pauseTaskAllowed || busyAction === "pause-task"}>
          {busyAction === "pause-task" ? <LoaderCircle className="animate-spin" /> : <Pause />}暂停任务
        </Button>
      </div>

      <Card className="gap-2.5 overflow-hidden border-border/80 py-4 shadow-panel">
        <CardHeader className="px-4">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <CardTitle className="truncate text-xl" aria-live="polite">当前阶段：{currentStageLabel}</CardTitle>
              <p className="mt-0.5 truncate text-xs text-muted-foreground">当前剧本来源：“{screenplaySource}”</p>
            </div>
            <Badge variant="muted" className="shrink-0">项目用时 {formatDuration(projectElapsedSeconds)}</Badge>
          </div>
        </CardHeader>
        <CardContent className="space-y-3 px-4">
          <div className="flex items-center gap-3">
            <Progress
              value={summaryProgress}
              aria-label="当前流水线真实总进度"
              aria-valuetext={showSummaryProgressPercent ? `${Math.round(summaryProgress)}%` : "当前阶段正在运行，总进度暂不可精确计算"}
              className="h-2.5 flex-1"
            />
            {showSummaryProgressPercent && (
              <span className="w-10 shrink-0 text-right text-[11px] font-medium tabular-nums text-muted-foreground">{Math.round(summaryProgress)}%</span>
            )}
          </div>
          {showVisualSpecsCard && (
            <div className="rounded-lg border border-primary/25 bg-primary/5 px-3 py-2 text-xs" aria-live="polite">
              <p className="font-semibold text-foreground">当前阶段：资产设定生成中</p>
              <p className="mt-1 text-muted-foreground">
                正在处理：{visualSpecsTask?.assetId
                  ? `当前${visualSpecsTask.sheetName ?? "资产"} ${visualSpecsTask.assetId}`
                  : "正在准备下一项资产"}
              </p>
            </div>
          )}
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 xl:grid-cols-6">
            {displayPipelineStages.map((stage: JsonRecord) => {
              const completedElapsedSeconds = activeProjectId
                ? stageElapsedSeconds[String(stage.id)] ?? null
                : null
              return (
                <WorkbenchStageCard
                  key={stage.id}
                  activeProjectAvailable={activeProjectAvailable}
                  activePipelineStageId={activePipelineStageId}
                  activeStageElapsedSeconds={activeStageElapsedSeconds}
                  completedElapsedSeconds={completedElapsedSeconds}
                  interactionDisabled={projectBusy || Boolean(busyAction)}
                  onActivate={activateStage}
                  onRegisterExternalWorkbook={registerExternalWorkbook}
                  pipelineActuallyRunning={pipelineActuallyRunning}
                  stage={stage}
                />
              )
            })}
          </div>
        </CardContent>
      </Card>
    </>
  )
}
