import { controlAdapter } from "@/features/workbench/workbench-adapters"
import type { ScreenplayPipelineController } from "@/features/workbench/use-screenplay-pipeline-controller"
import { safeMessage } from "@/features/workbench/workbench-utils"
import {
  allEpisodesCommitted,
  operationId,
  reviewCases,
  records,
} from "@/features/workbench/screenplay-pipeline-model"
import { PIPELINE_STAGE_DESCRIPTOR_BY_ID } from "@/../shared/pipeline-stage-descriptors.mjs"

export function useScreenplayPipelineActions(controller: ScreenplayPipelineController) {
  const {
    projectId, notify, onProjectRefresh, status, setStatus, review,
    setLoading, scheduling, setScheduling, setStageBusy, reviewApproved,
    stageComplete, selectionRequest, selectionIsCurrent, refreshStatus,
    loadReview, cases, lifecycle, openProductionWorkbench, productionPublication, publicationFinished, completionRecoveryRequired,
  } = controller

  const stopAtWorkbench = () => {
    openProductionWorkbench()
    if (productionPublication) return notify(publicationFinished ? "当前队列已锁定并导出，可在工作台查看。"
      : productionPublication.state === "idle" ? "制作内容已修改，请在工作台核对后重新锁定并导出。" : "请在工作台核对并重试未完成的锁定导出。")
    notify(cases.length > 0
      ? `请在工作台处理 ${cases.length} 个待确认资产并核对队列`
      : "请在工作台核对队列，再点击生成世界观及制作说明")
  }
  const readyForWorkbench = () => {
    if (status?.phase === "frozen" && !allEpisodesCommitted(status)
      && ["running", "pausing", "paused"].includes(lifecycle)) return false
    return Boolean(productionPublication) || reviewApproved || stageComplete("analysis") || allEpisodesCommitted(status)
  }

  const runPipeline = async () => {
    if (!projectId) return
    const restartingCancelledRun = lifecycle === "cancelled" && status?.run?.cancellationPending !== true
    if (!restartingCancelledRun && readyForWorkbench()) return stopAtWorkbench()
    const request = selectionRequest()
    setScheduling(true)
    try {
      const started = lifecycle === "cancelled" && status?.run?.cancellationPending !== true
        ? await controlAdapter.restartScreenplayPipeline({ projectId, operationId: operationId("restart") })
        : await controlAdapter.startScreenplayPipeline({ projectId })
      if (!selectionIsCurrent(request)) return
      setStatus(started)
      await controlAdapter.scheduleScreenplayPipeline({
        projectId,
        operationId: operationId("schedule"),
      })
      if (!selectionIsCurrent(request)) return
      const next = await refreshStatus(true)
      if (!selectionIsCurrent(request)) return
      // Starting the analysis is asynchronous. A scheduler response can be
      // successful while the first lanes are still extracting or reconciling;
      // that is normal progress, not a blocked workbench action. Only open
      // the workbench after every episode is committed, and leave the live
      // status/poller to report the in-progress or retryable state meanwhile.
      if (!next || !allEpisodesCommitted(next)) return
      const nextReview = await loadReview()
      if (!nextReview) return
      const unresolved = reviewCases(nextReview)
      openProductionWorkbench()
      notify(unresolved.length > 0
        ? `提取与逐集目录已提交，请在工作台处理 ${unresolved.length} 个待确认结果`
        : "提取与逐集目录已提交，请核对队列后显式生成世界观及制作说明", unresolved.length > 0 ? "warning" : undefined)
    } catch (error) {
      if (!selectionIsCurrent(request)) return
      notify(safeMessage(error, "候选提取或逐块归并失败"), "error")
      await refreshStatus(true)
    } finally {
      if (selectionIsCurrent(request)) setScheduling(false)
    }
  }

  const pause = async () => {
    if (!projectId) return
    const request = selectionRequest()
    try {
      await controlAdapter.pauseScreenplayPipeline({ projectId, operationId: operationId("pause") })
      if (!selectionIsCurrent(request)) return
      await refreshStatus(true)
      notify("已请求暂停；正在运行的调用完成后进入暂停状态", "warning")
    } catch (error) {
      if (selectionIsCurrent(request)) notify(safeMessage(error, "暂停失败"), "error")
    }
  }

  const continuePipeline = async () => {
    if (!projectId) return
    if (readyForWorkbench()) return stopAtWorkbench()
    const request = selectionRequest()
    setScheduling(true)
    try {
      const continued = await controlAdapter.continueScreenplayPipeline({
        projectId,
        operationId: operationId("continue"),
      })
      if (!selectionIsCurrent(request)) return
      setStatus(continued)
      await controlAdapter.scheduleScreenplayPipeline({ projectId, operationId: operationId("schedule") })
      if (!selectionIsCurrent(request)) return
      const next = await refreshStatus(true)
      if (!selectionIsCurrent(request)) return
      if (!next || !allEpisodesCommitted(next)) return
      const nextReview = await loadReview()
      if (!nextReview) return
      openProductionWorkbench()
      notify(reviewCases(nextReview).length > 0 ? "提取与归并已恢复完成，请在工作台处理待确认项" : "提取与归并已恢复完成，请核对队列后显式生成世界观及制作说明")
    } catch (error) {
      if (selectionIsCurrent(request)) notify(safeMessage(error, "继续流水线失败"), "error")
    } finally {
      if (selectionIsCurrent(request)) setScheduling(false)
    }
  }

  const recover = async () => {
    if (!projectId) return
    if (productionPublication) return stopAtWorkbench()
    const request = selectionRequest()
    setLoading(true)
    try {
      if (completionRecoveryRequired) {
        await controlAdapter.generateScreenplayExcel({ projectId, operationId: `excel-${projectId}` })
      } else {
        await controlAdapter.recoverScreenplayPipeline({ projectId })
      }
      if (!selectionIsCurrent(request)) return
      await refreshStatus(true)
      await onProjectRefresh()
      notify(stageComplete("excel")
        ? "已核销最终 Excel 交付事务并恢复完成状态"
        : "已清理失联调用并恢复可继续状态")
    } catch (error) {
      if (selectionIsCurrent(request)) notify(safeMessage(error, "崩溃恢复失败"), "error")
    } finally {
      if (selectionIsCurrent(request)) setLoading(false)
    }
  }

  const cancel = async () => {
    if (!projectId) return
    const request = selectionRequest()
    try {
      const cancelled = await controlAdapter.cancelScreenplayPipeline({
        projectId,
        operationId: operationId("cancel"),
      })
      if (!selectionIsCurrent(request)) return
      setStatus(cancelled)
      await refreshStatus(true)
      notify(cancelled.cancellationPending === true
        ? "已停止派发，正在放弃本次分析并等待剩余 Agent 收尾" : "已取消并放弃本次分析，可重新开始", "warning")
    } catch (error) {
      if (selectionIsCurrent(request)) notify(safeMessage(error, "取消流水线失败"), "error")
    }
  }

  const runSplitStage = async () => {
    if (!projectId) return
    const request = selectionRequest()
    setStageBusy("split")
    try {
      const started = await controlAdapter.startScreenplayPipeline({ projectId })
      if (!selectionIsCurrent(request)) return
      setStatus(started)
      await onProjectRefresh()
      notify("剧本切分已完成，已生成逐集结构化 JSON")
    } catch (error) {
      if (selectionIsCurrent(request)) notify(safeMessage(error, "剧本切分失败"), "error")
    } finally {
      if (selectionIsCurrent(request)) setStageBusy(null)
    }
  }

  const startOrContinue = async () => {
    if (!projectId) return
    // Completing a previously committed Excel transaction is recovery, not a new delivery.
    if (completionRecoveryRequired) return recover()
    const restartingCancelledRun = lifecycle === "cancelled" && status?.run?.cancellationPending !== true
    if (!restartingCancelledRun && readyForWorkbench()) return stopAtWorkbench()
    const failedExtractions = records(status?.episodeExtractions).filter(entry => entry.status === "waiting_user_disposition")
    if (failedExtractions.length > 0) {
      const request = selectionRequest()
      setScheduling(true)
      try {
        await controlAdapter.retryScreenplayExtraction({ projectId, operationId: operationId("extraction-retry") })
        if (!selectionIsCurrent(request)) return
      } catch (error) {
        if (selectionIsCurrent(request)) notify(safeMessage(error, "提取重试未被接受"), "error")
        return
      } finally {
        if (selectionIsCurrent(request)) setScheduling(false)
      }
    }
    const blocked = controller.mergeBlocks.find((block) => block.status === "blocked")
    if (blocked?.canRetry === true && typeof blocked.attemptRevision === "string") {
      const request = selectionRequest()
      setScheduling(true)
      try {
        await controlAdapter.retryScreenplayMerge({ projectId, blockId: String(blocked.blockId),
          expectedAttemptHash: blocked.attemptRevision, operationId: operationId("merge-retry") })
        if (!selectionIsCurrent(request)) return
      } catch (error) {
        if (selectionIsCurrent(request)) notify(safeMessage(error, "归并重试未被接受，请刷新后检查"), "error")
        return
      } finally {
        if (selectionIsCurrent(request)) setScheduling(false)
      }
    }
    if (lifecycle === "paused") return continuePipeline()
    await runPipeline()
  }

  const activateStage = async (stageId: string) => {
    const descriptor = PIPELINE_STAGE_DESCRIPTOR_BY_ID[stageId]
    if (!descriptor || descriptor.action === null || !projectId) return
    if (["world-overview", "asset-visual-specs", "excel"].includes(stageId)) {
      if (stageId === "excel" && completionRecoveryRequired) return recover()
      return stopAtWorkbench()
    }
    if (stageId === "split") {
      if (stageComplete("split")) return void notify("剧本切分已经完成")
      return runSplitStage()
    }
    if (stageId === "analysis") {
      if (readyForWorkbench()) return stopAtWorkbench()
      if (!stageComplete("split")) return void notify("请先完成剧本切分", "warning")
      return startOrContinue()
    }
  }

  return {
    activateStage, cancel, continuePipeline, pause, recover,
    runPipeline, startOrContinue,
  }
}

export type ScreenplayPipelineActions = ReturnType<typeof useScreenplayPipelineActions>
