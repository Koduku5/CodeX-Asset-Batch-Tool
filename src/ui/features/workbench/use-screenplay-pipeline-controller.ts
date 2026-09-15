import * as React from "react"

import { controlAdapter } from "@/features/workbench/workbench-adapters"
import {
  allEpisodesCommitted,
  candidateIndex,
  operationId,
  record,
  records,
  reviewAssets,
  reviewCases,
  revisionReference,
  type Notify,
  type ReviewCommand,
  type ScreenplayPipelineTaskControl,
} from "@/features/workbench/screenplay-pipeline-model"
import { deriveScreenplayTaskControl } from "@/features/workbench/screenplay-task-control.mjs"
import { deriveScreenplayDeliveryStatus } from "./screenplay-delivery-status.mjs"
import { safeMessage } from "@/features/workbench/workbench-utils"
import type { JsonRecord } from "@/features/workbench/workbench-types"
import type { ProductionWorkbenchMonitorData } from "./production-workbench-types"

type ControllerOptions = {
  projectId: string | null
  productionWorkbench?: ProductionWorkbenchMonitorData | null
  screenplayAvailable: boolean
  stages: JsonRecord[]
  notify: Notify
  onProjectRefresh: () => Promise<void>
  onOpenProductionWorkbench?: () => void
}

export function useScreenplayPipelineController({
  projectId,
  productionWorkbench,
  screenplayAvailable,
  stages,
  notify,
  onProjectRefresh,
  onOpenProductionWorkbench,
}: ControllerOptions) {
  const [status, setStatus] = React.useState<JsonRecord | null>(null)
  const [review, setReview] = React.useState<JsonRecord | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [scheduling, setScheduling] = React.useState(false)
  const [reviewBusy, setReviewBusy] = React.useState(false)
  const [stageBusy, setStageBusy] = React.useState<string | null>(null)
  const [reviewApproved, setReviewApproved] = React.useState(false)
  const [selectedAssetIds, setSelectedAssetIds] = React.useState<string[]>([])
  const [mergeName, setMergeName] = React.useState("")
  const [reviewDialogOpen, setReviewDialogOpen] = React.useState(false)
  const requestRevision = React.useRef(0)
  const selectionRevision = React.useRef(0)
  const selectedProjectId = React.useRef(projectId)
  selectedProjectId.current = projectId
  const candidateCache = React.useRef(new Map<string, JsonRecord>())
  const productionPublication = record(status?.productionPublication)

  const stageState = React.useCallback((stageId: string) => String(
    stages.find((stage) => stage.id === stageId)?.state ?? "idle"
  ), [stages])
  const stageComplete = React.useCallback(
    (stageId: string) => stageState(stageId) === "complete",
    [stageState],
  )
  const selectionRequest = React.useCallback(() => ({
    projectId,
    revision: selectionRevision.current,
  }), [projectId])
  const selectionIsCurrent = React.useCallback((request: {
    projectId: string | null
    revision: number
  }) => (
    request.projectId === selectedProjectId.current
    && request.revision === selectionRevision.current
  ), [])

  const rememberCandidates = React.useCallback((next: JsonRecord) => {
    for (const [candidateId, candidate] of candidateIndex(next)) {
      candidateCache.current.set(candidateId, candidate)
    }
  }, [])

  const refreshStatus = React.useCallback(async (quiet = false) => {
    if (!projectId || !screenplayAvailable) return null
    const revision = ++requestRevision.current
    if (!quiet) setLoading(true)
    try {
      const next = await controlAdapter.getScreenplayPipelineStatus({ projectId })
      if (requestRevision.current === revision && selectedProjectId.current === projectId) {
        setStatus(next)
      }
      return next
    } catch (error) {
      if (!quiet && requestRevision.current === revision && selectedProjectId.current === projectId) {
        notify(safeMessage(error, "读取剧本流水线状态失败"), "error")
      }
      return null
    } finally {
      if (!quiet && requestRevision.current === revision && selectedProjectId.current === projectId) {
        setLoading(false)
      }
    }
  }, [notify, projectId, screenplayAvailable])

  const loadReview = React.useCallback(async () => {
    if (!projectId) return null
    const request = selectionRequest()
    setReviewBusy(true)
    try {
      const next = await controlAdapter.startScreenplayReview({ projectId })
      if (!selectionIsCurrent(request)) return null
      rememberCandidates(next)
      setReview(next)
      return next
    } catch (error) {
      if (selectionIsCurrent(request)) notify(safeMessage(error, "进入人工审核失败"), "error")
      return null
    } finally {
      if (selectionIsCurrent(request)) setReviewBusy(false)
    }
  }, [notify, projectId, rememberCandidates, selectionIsCurrent, selectionRequest])

  const openProductionWorkbench = React.useCallback(() => {
    setReviewDialogOpen(false)
    if (onOpenProductionWorkbench) onOpenProductionWorkbench()
    else notify("请打开出图队列工作台核对后继续")
  }, [notify, onOpenProductionWorkbench])

  const submitReviewCommand = React.useCallback(async (command: ReviewCommand) => {
    const sourceRevision = revisionReference(review)
    if (!projectId || !sourceRevision) return
    const request = selectionRequest()
    setReviewBusy(true)
    try {
      const next = await controlAdapter.applyScreenplayReviewCommand({
        projectId,
        sourceRevision,
        operationId: operationId(`review-${command.type}`),
        command,
      })
      if (!selectionIsCurrent(request)) return
      rememberCandidates(next)
      setReview(next)
      setSelectedAssetIds([])
      setMergeName("")
      if (command.type === "set_protagonists") await refreshStatus(true)
    } catch (error) {
      if (selectionIsCurrent(request)) notify(safeMessage(error, "保存人工审核修改失败"), "error")
    } finally {
      if (selectionIsCurrent(request)) setReviewBusy(false)
    }
  }, [notify, projectId, rememberCandidates, review, selectionIsCurrent, selectionRequest, refreshStatus])

  const undo = React.useCallback(async () => {
    const sourceRevision = revisionReference(review)
    if (!projectId || !sourceRevision || !record(record(review?.draft)?.parentReference)) return
    const request = selectionRequest()
    setReviewBusy(true)
    try {
      const next = await controlAdapter.undoScreenplayReview({
        projectId,
        sourceRevision,
        operationId: operationId("review-undo"),
      })
      if (!selectionIsCurrent(request)) return
      rememberCandidates(next)
      setReview(next)
    } catch (error) {
      if (selectionIsCurrent(request)) notify(safeMessage(error, "撤销审核修改失败"), "error")
    } finally {
      if (selectionIsCurrent(request)) setReviewBusy(false)
    }
  }, [notify, projectId, rememberCandidates, review, selectionIsCurrent, selectionRequest])

  React.useEffect(() => {
    requestRevision.current += 1
    selectionRevision.current += 1
    setStatus(null)
    setReview(null)
    setLoading(false)
    setScheduling(false)
    setReviewBusy(false)
    setStageBusy(null)
    setReviewApproved(false)
    setSelectedAssetIds([])
    setReviewDialogOpen(false)
    candidateCache.current.clear()
    if (projectId && screenplayAvailable) void refreshStatus()
  }, [projectId, refreshStatus, screenplayAvailable])

  React.useEffect(() => {
    const serverWorkActive = status?.schedulerActive === true || status?.schedulerQueued === true
      || records(record(status?.run)?.activeCalls).length > 0
    const cancellationPending = record(status?.run)?.lifecycle === "cancelled"
      && record(status?.run)?.cancellationPending === true
    if (!projectId || (!scheduling && !serverWorkActive && !cancellationPending)) return
    let cancelled = false
    let timer = 0
    const poll = async () => {
      await refreshStatus(true)
      if (!cancelled) timer = window.setTimeout(poll, 1500)
    }
    timer = window.setTimeout(poll, 1500)
    return () => { cancelled = true; window.clearTimeout(timer) }
  }, [projectId, refreshStatus, scheduling, status])

  React.useEffect(() => {
    if (!productionPublication && !stageComplete("analysis") && !reviewApproved && !reviewBusy
      && (allEpisodesCommitted(status) && !review || review && record(review.sourceRevision)?.directoryHash !== record(status?.assetDirectory)?.revision)) {
      void loadReview()
    }
  }, [loadReview, productionPublication, review, reviewApproved, reviewBusy, stageComplete, status])

  React.useEffect(() => {
    if (!review) setReviewDialogOpen(false)
  }, [review])

  const episodes = records(status?.episodes)
  const extractions = records(status?.episodeExtractions)
  const mergeBlocks = records(status?.mergeBlocks)
  const committedBlocks = mergeBlocks.filter((block) => block.status === "committed").length
  const completedEpisodes = new Set(extractions.filter((item) => (
    ["committed", "completed", "succeeded"].includes(String(item.status))
  )).map((item) => item.episodeIndex)).size || records(status?.extractions).length
  const unitTotal = Math.max(episodes.length + mergeBlocks.length, 1)
  const progress = Math.min(100, ((completedEpisodes + committedBlocks) / unitTotal) * 100)
  const run = record(status?.run)
  const lifecycle = String(run?.lifecycle ?? "prepared")
  const schedulerActive = status?.schedulerActive === true
  const schedulerQueued = status?.schedulerQueued === true
  const assets = reviewAssets(review)
  const cases = reviewCases(review)
  const unresolvedCandidateIds = new Set(cases.flatMap((item) => (
    Array.isArray(item.candidateIds) ? item.candidateIds.map(String) : []
  )))
  const visibleAssets = assets
  const mergeSelection = visibleAssets.filter((asset) => (
    selectedAssetIds.includes(String(asset.draftAssetId))
  ))
  const mergeAllowed = mergeSelection.length >= 2
    && new Set(mergeSelection.map((asset) => asset.category)).size === 1
    && mergeName.trim().length > 0
  const { deliveryFinished, completionRecoveryRequired, publicationFinished, analysisOwnsControls } = deriveScreenplayDeliveryStatus(status, stageComplete("excel"))
  const deliveryBusy = stageBusy !== null
  const taskControl = React.useMemo(() => deriveScreenplayTaskControl({
    run: productionPublication && !analysisOwnsControls ? null : run,
    scheduling: productionPublication && !analysisOwnsControls ? productionPublication.state === "publishing" : scheduling || schedulerActive || schedulerQueued,
    deliveryBusy,
    loading,
    reviewBusy,
    deliveryFinished,
    completionRecoveryRequired,
    hasReview: Boolean(review) && allEpisodesCommitted(status) || Boolean(productionPublication),
    completedEpisodes,
  }) as ScreenplayPipelineTaskControl, [
    completedEpisodes, completionRecoveryRequired, deliveryBusy, deliveryFinished,
    loading, review, reviewBusy, run, schedulerActive, schedulerQueued, scheduling, productionPublication, analysisOwnsControls, status,
  ])

  const approveReview = React.useCallback(async () => {
    if (!review || cases.length > 0) return
    openProductionWorkbench()
  }, [cases.length, review, openProductionWorkbench])

  const monitorReview = productionWorkbench?.review
  const monitorReviewCount = monitorReview
    ? "unresolvedCount" in monitorReview ? monitorReview.unresolvedCount : monitorReview.cases.length
    : cases.length

  return {
    projectId, screenplayAvailable, notify, onProjectRefresh,
    productionWorkbench, monitorReviewCount,
    status, setStatus, review, loading, setLoading, scheduling, setScheduling,
    reviewBusy, stageBusy, setStageBusy, reviewApproved,
    selectedAssetIds, setSelectedAssetIds, mergeName, setMergeName,
    reviewDialogOpen, setReviewDialogOpen: (next: boolean) => {
      if (next) openProductionWorkbench()
      else setReviewDialogOpen(false)
    }, candidateCache,
    stageComplete, selectionRequest, selectionIsCurrent, refreshStatus,
    loadReview, openProductionWorkbench, submitReviewCommand, undo, approveReview,
    episodes, mergeBlocks, committedBlocks, completedEpisodes, progress,
    lifecycle, schedulerActive, schedulerQueued, assets, cases, unresolvedCandidateIds,
    visibleAssets, mergeSelection, mergeAllowed, deliveryFinished, productionPublication, publicationFinished,
    completionRecoveryRequired, deliveryBusy, taskControl,
  }
}

export type ScreenplayPipelineController = ReturnType<typeof useScreenplayPipelineController>
