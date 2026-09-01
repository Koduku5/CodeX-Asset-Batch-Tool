import {
  CURRENT_STAGE_LABELS,
  PHASE_LABELS,
  TASK_STAGE_BY_ACTION,
} from "@/features/workbench/workbench-constants"
import { JsonRecord, ProjectCard } from "@/features/workbench/workbench-types"
import { percent } from "@/features/workbench/workbench-utils"
import {
  deriveVisibleWorkbenchTask,
  deriveWorkbenchExecutionState,
} from "@/services/workbench-execution-state.mjs"
import {
  builtinGenerationRunMessage,
  builtinGenerationRunProgress,
  deriveTaskProgress,
} from "@/services/task-progress.mjs"
import {
  PIPELINE_STAGE_DESCRIPTORS,
} from "@/../shared/pipeline-stage-descriptors.mjs"

export { deriveVisibleWorkbenchTask }

const readableParallelAnalysis = (detail: JsonRecord | null | undefined) => {
  if (!detail) return null
  const phase = String(detail.phase ?? "")
  const candidateCompleted = Number(detail.candidate?.completed)
  const candidateTotal = Number(detail.candidate?.total)
  if (phase === "candidate_extraction" || phase === "ready") {
    if (!Number.isInteger(candidateCompleted) || !Number.isInteger(candidateTotal) || candidateTotal < 1) return null
    const activeEpisodes = Array.isArray(detail.activeEpisodes)
      ? detail.activeEpisodes.filter((episode: unknown) => Number.isInteger(episode) && Number(episode) > 0)
      : []
    const visible = activeEpisodes.slice(0, 4).map((episode: number) => `第 ${episode} 集`).join("、")
    const active = visible
      ? `，正在分析${visible}${activeEpisodes.length > 4 ? `等 ${activeEpisodes.length} 集` : ""}`
      : ""
    return `候选提取：${candidateCompleted}/${candidateTotal} 集${active}`
  }
  if (phase === "coreference_preparation") return "身份召回：正在构建案件包"
  if (phase === "coreference_resolution") {
    const completed = Number(detail.coreference?.completed)
    const total = Number(detail.coreference?.total)
    if (Number.isInteger(completed) && Number.isInteger(total) && total >= 0) {
      return total === 0 ? "身份与视觉形态：没有待判断案件" : `身份与视觉形态：${completed}/${total} 个案件`
    }
    return "身份与视觉形态：案件判断中"
  }
  if (phase === "residual_targeting") return "残余目标生成：脚本正在生成有限候选"
  if (phase === "residual_resolution") {
    const completed = Number(detail.residual?.completed)
    const total = Number(detail.residual?.total)
    if (Number.isInteger(completed) && Number.isInteger(total) && total >= 0) {
      return total === 0
        ? "残余身份与视觉形态：没有受影响案件"
        : `残余身份与视觉形态：${completed}/${total} 个案件`
    }
    return "残余身份与视觉形态：案件判断中"
  }
  if (phase === "finalizing") return "资产合并：正在分配正式 ID"
  return null
}


export function deriveActivePipelineState({
  snapshot,
  activeProject,
  activeTask,
  activeProjectHasRunningTask,
  activeTaskActuallyRunning,
  snapshotAvailable,
  snapshotStale,
}: {
  snapshot: JsonRecord | null
  activeProject: ProjectCard | null
  activeTask: JsonRecord | null
  activeProjectHasRunningTask: boolean
  activeTaskActuallyRunning: boolean
  snapshotAvailable: boolean
  snapshotStale: boolean
}) {
  const rawPipelinePhase = snapshot?.pipeline?.phase ?? activeProject?.statusSummary?.phase ?? "split"
  const activeTaskStageId = activeProjectHasRunningTask
    ? activeTask?.action === "run-full-pipeline" || activeTask?.action === "build-scoped-workbook"
      ? rawPipelinePhase === "waiting-generation" || rawPipelinePhase === "complete" ? "excel" : rawPipelinePhase
      : TASK_STAGE_BY_ACTION[activeTask?.action]
    : null
  const snapshotIsFresh = snapshotAvailable && !snapshotStale
  const serverPauseTaskId = snapshotIsFresh
    && snapshot?.pipeline?.control?.canPause === true
    && snapshot?.pipeline?.execution?.liveness === "live"
    && snapshot?.pipeline?.execution?.owner === "pipeline"
    && typeof snapshot?.pipeline?.execution?.taskId === "string"
      ? snapshot.pipeline.execution.taskId
      : null
  const localPauseTaskId = ["queued", "running"].includes(String(activeTask?.status))
    && typeof activeTask?.taskId === "string"
      ? activeTask.taskId
      : null
  // A verified server task id is authoritative; the local id bridges the
  // short window before the newly acquired lease appears in the next poll.
  const pauseTaskId = activeTask?.status === "pausing"
    ? null
    : serverPauseTaskId ?? localPauseTaskId
  return {
    rawPipelinePhase,
    activeTaskStageId,
    pauseTaskAllowed: pauseTaskId !== null,
    pauseTaskId,
    ...deriveWorkbenchExecutionState({
      snapshot,
      snapshotAvailable,
      snapshotStale,
      statusSummary: activeProject?.statusSummary,
      localTaskBusy: activeProjectHasRunningTask,
      localTaskActuallyRunning: activeTaskActuallyRunning,
      localTaskStageId: activeTaskStageId,
    }),
  }
}


export function derivePipelinePresentation({
  snapshot,
  activeProject,
  activeTask,
  builtinGenerationRun,
  pipelineActuallyRunning,
  activePipelineStageId,
  rawPipelinePhase,
  snapshotAvailable,
  snapshotStale,
}: {
  snapshot: JsonRecord | null
  activeProject: ProjectCard | null
  activeTask: JsonRecord | null
  builtinGenerationRun: JsonRecord | null
  pipelineActuallyRunning: boolean
  activePipelineStageId: string | null | undefined
  rawPipelinePhase: string
  snapshotAvailable: boolean
  snapshotStale: boolean
}) {
  const summary = activeProject?.statusSummary ?? {}
  const batchCounts = snapshot?.batch?.counts ?? {}
  const activeProjectIsIsolated = activeProject?.storageMode === "isolated-project"
  const pendingAssetCount = snapshot?.pending?.known === true
    ? Math.max(0, Number(snapshot.pending.count) || 0)
    : 0
  const pipelineStages = snapshot?.pipeline?.stages ?? PIPELINE_STAGE_DESCRIPTORS.map(({
    id, label, action, interaction,
  }) => ({
    id,
    label,
    state: "idle",
    ...(action === null ? {} : { action }),
    ...(interaction === null ? {} : { interaction }),
  }))
  const pendingAssetsReady = pendingAssetCount > 0
    && pipelineStages.find((stage: JsonRecord) => stage.id === "analysis")?.state === "complete"
    && pipelineStages.find((stage: JsonRecord) => stage.id === "world-overview")?.state === "complete"
  const pipelineControl = snapshot?.pipeline?.control
  const startTaskAction = typeof pipelineControl?.nextAction === "string"
    ? pipelineControl.nextAction
    : null
  const startTaskAllowed = snapshotAvailable && !snapshotStale
    && pipelineControl?.canStart === true && startTaskAction !== null
  const startTaskIntent: "start" | "resume" | "none" = ["start", "resume", "none"].includes(String(pipelineControl?.intent))
    ? pipelineControl.intent
    : "none"
  const builtinProgress = builtinGenerationRunProgress(builtinGenerationRun)
  const classificationTaskProgress = builtinProgress?.phase === "classifying"
    && activeTask?.action === "classify-prompt-branches"
    ? deriveTaskProgress(activeTask)
    : null
  const displayPipelineStages = pipelineStages.map((stage: JsonRecord) => {
    if (pipelineActuallyRunning && activePipelineStageId === stage.id) return { ...stage, state: "active" }
    if (!pipelineActuallyRunning && activeTask?.status === "paused" && stage.state === "active") return { ...stage, state: "warning" }
    if (!pipelineActuallyRunning && stage.state === "active") return { ...stage, state: "waiting" }
    return stage
  }).map((stage: JsonRecord) => {
    if (stage.id !== "generation") return stage
    if (builtinProgress?.phase === "completed") return { ...stage, state: "complete", progress: { mode: "determinate", done: 1, total: 1 } }
    if (classificationTaskProgress !== null && classificationTaskProgress.total !== null) {
      const { done, total } = classificationTaskProgress
      return {
        ...stage,
        progress: {
          mode: "determinate",
          done: done ?? 0,
          total,
        },
      }
    }
    if (builtinProgress && builtinProgress.total !== null) {
      return { ...stage, progress: { mode: "determinate", done: builtinProgress.done, total: builtinProgress.total } }
    }
    return stage
  })
  const currentPipelinePhase = activePipelineStageId ?? rawPipelinePhase
  const analysisStage = pipelineStages.find((stage: JsonRecord) => stage.id === "analysis")
  const currentAnalysisEpisode = typeof analysisStage?.currentEpisode === "number"
    && Number.isInteger(analysisStage.currentEpisode)
    && analysisStage.currentEpisode > 0
      ? analysisStage.currentEpisode
      : null
  const parallelAnalysisLabel = currentPipelinePhase === "analysis"
    ? readableParallelAnalysis(analysisStage?.analysisDetail)
    : null
  const builtinStageMessage = classificationTaskProgress?.message
    ?? (builtinProgress && (builtinProgress.active || builtinProgress.phase === "completed")
      ? builtinGenerationRunMessage(builtinGenerationRun)
      : null)
  const maintenanceTask = snapshot?.pipeline?.currentTask?.scope === "operation"
    ? snapshot.pipeline.currentTask
    : null
  const maintenanceStageMessage = maintenanceTask && !pipelineActuallyRunning
    ? `正在${String(maintenanceTask.label ?? "执行项目维护操作")}`
    : null
  const currentStageLabel = builtinStageMessage
    ?? maintenanceStageMessage
    ?? (pendingAssetsReady && !pipelineActuallyRunning
    ? "等待人工确认"
    : activeTask?.status === "paused" && !pipelineActuallyRunning
      ? parallelAnalysisLabel ? `${parallelAnalysisLabel}（已暂停）` : "流水线已暂停"
    : activeTask?.status === "pausing"
      ? "流水线正在暂停"
      : activeTask?.status === "queued"
        ? "任务已排队"
        : !pipelineActuallyRunning && currentPipelinePhase !== "complete"
          ? parallelAnalysisLabel
            ? `${parallelAnalysisLabel}（未运行）`
            : currentPipelinePhase === "analysis" && currentAnalysisEpisode !== null
            ? `剧本分析 - 第 ${currentAnalysisEpisode} 集（未运行）`
            : `${PHASE_LABELS[currentPipelinePhase] ?? "流水线"}（未运行）`
          : parallelAnalysisLabel
            ? parallelAnalysisLabel
            : currentPipelinePhase === "analysis" && currentAnalysisEpisode !== null
            ? `剧本分析 - 第 ${currentAnalysisEpisode} 集分析中`
            : CURRENT_STAGE_LABELS[currentPipelinePhase] ?? `${PHASE_LABELS[currentPipelinePhase] ?? "流水线"}中`)
  const visualSpecsStage = pipelineStages.find((stage: JsonRecord) => stage.id === "asset-visual-specs")
  const visualSpecsTask = snapshot?.pipeline?.currentTask?.scope === "asset-visual-specs"
    ? snapshot.pipeline.currentTask
    : null
  const showVisualSpecsCard = pipelineActuallyRunning && (currentPipelinePhase === "asset-visual-specs"
    || visualSpecsStage?.state === "active")
  const externalAssetFilename = snapshot?.pipeline?.externalAssetRegistration?.filename
  const externalAssetRoute = pipelineStages.slice(0, 4).every((stage: JsonRecord) => (
    stage.state === "skipped"
  ))
  const screenplaySource = Number(snapshot?.screenplay?.count) > 0
    ? snapshot?.screenplay?.label ?? snapshot?.screenplay?.filename ?? "已导入剧本"
    : (typeof externalAssetFilename === "string" && externalAssetFilename.trim()
      ? `外部资产表：${externalAssetFilename.trim()}`
      : externalAssetRoute ? "外部资产表" : "尚未导入剧本")
  const completedStageCount = displayPipelineStages.filter((stage: JsonRecord) => (
    ["complete", "registered", "skipped"].includes(String(stage.state))
  )).length
  const activePipelineStage = displayPipelineStages.find((stage: JsonRecord) => stage.state === "active")
  const activeStageProgress = activePipelineStage?.progress?.mode === "determinate"
    ? percent(activePipelineStage.progress.done, activePipelineStage.progress.total)
    : null
  const summaryProgress = currentPipelinePhase === "complete"
    ? 100
    : displayPipelineStages.length
      ? Math.min(100, ((completedStageCount + (activeStageProgress ?? 0) / 100) / displayPipelineStages.length) * 100)
      : 0
  const showSummaryProgressPercent = currentPipelinePhase === "complete"
    || !activePipelineStage
    || activeStageProgress !== null

  return {
    activeProjectIsIsolated,
    batchCounts,
    currentStageLabel,
    displayPipelineStages,
    pendingAssetCount,
    pendingAssetsReady,
    screenplaySource,
    showSummaryProgressPercent,
    showVisualSpecsCard,
    startTaskAction,
    startTaskAllowed,
    startTaskIntent,
    summary,
    summaryProgress,
    visualSpecsTask,
  }
}
