import { controlAdapter } from "@/features/workbench/workbench-adapters"
import type { ScreenplayPipelineController } from "@/features/workbench/use-screenplay-pipeline-controller"
import { safeMessage } from "@/features/workbench/workbench-utils"
import {
  allMergeBlocksCommitted,
  operationId,
  record,
  reviewCases,
} from "@/features/workbench/screenplay-pipeline-model"
import { PIPELINE_STAGE_DESCRIPTOR_BY_ID } from "@/../shared/pipeline-stage-descriptors.mjs"

export function useScreenplayPipelineActions(controller: ScreenplayPipelineController) {
  const {
    projectId, notify, onProjectRefresh, status, setStatus, review,
    setLoading, scheduling, setScheduling, setStageBusy, reviewApproved,
    stageComplete, selectionRequest, selectionIsCurrent, refreshStatus,
    loadReview, sealReviewResult, cases, lifecycle, assets,
    setReviewDialogOpen,
  } = controller

  const finishDelivery = async () => {
    if (!projectId) return
    const request = selectionRequest()
    setStageBusy("delivery")
    try {
      const result = await controlAdapter.finishScreenplayPipeline({
        projectId,
        operationId: operationId("finish-delivery"),
      })
      if (!selectionIsCurrent(request)) return
      await onProjectRefresh()
      await refreshStatus(true)
      const delivered = record(result.excel)
      notify(`世界观、制作说明和最终 Excel 已完成，共 ${String(delivered?.assetCount ?? assets.length)} 项正式资产`)
    } catch (error) {
      if (!selectionIsCurrent(request)) return
      await onProjectRefresh().catch(() => undefined)
      notify(safeMessage(error, "一键完成交付失败"), "error")
    } finally {
      if (selectionIsCurrent(request)) setStageBusy(null)
    }
  }

  const runPipeline = async ({ finishWhenUnblocked = true } = {}) => {
    if (!projectId) return
    const request = selectionRequest()
    setScheduling(true)
    try {
      const started = await controlAdapter.startScreenplayPipeline({ projectId })
      if (!selectionIsCurrent(request)) return
      setStatus(started)
      await controlAdapter.scheduleScreenplayPipeline({
        projectId,
        operationId: operationId("schedule"),
      })
      if (!selectionIsCurrent(request)) return
      const next = await refreshStatus(true)
      if (!selectionIsCurrent(request)) return
      if (!next || !allMergeBlocksCommitted(next)) {
        notify("候选提取与逐块归并尚未完成", "warning")
        return
      }
      const nextReview = await loadReview()
      if (!nextReview) return
      const unresolved = reviewCases(nextReview)
      if (unresolved.length > 0) {
        notify(`候选提取与逐块归并已完成，还有 ${unresolved.length} 个结果需要人工审核`, "warning")
        return
      }
      if (await sealReviewResult(nextReview, false)) {
        if (finishWhenUnblocked) await finishDelivery()
        else notify("分析与消解已完成，没有需要人工处理的不确定项")
      }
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
      if (!next || !allMergeBlocksCommitted(next)) return
      const nextReview = await loadReview()
      if (!nextReview) return
      const unresolved = reviewCases(nextReview)
      if (unresolved.length > 0) {
        notify(`还有 ${unresolved.length} 个归并结果需要人工审核`, "warning")
        return
      }
      if (await sealReviewResult(nextReview, false)) await finishDelivery()
    } catch (error) {
      if (selectionIsCurrent(request)) notify(safeMessage(error, "继续流水线失败"), "error")
    } finally {
      if (selectionIsCurrent(request)) setScheduling(false)
    }
  }

  const recover = async () => {
    if (!projectId) return
    const request = selectionRequest()
    setLoading(true)
    try {
      if (stageComplete("excel") && lifecycle !== "completed") {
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
      notify("已取消流水线，并中断当前已知的 Agent 调用", "warning")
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

  const runWorldStage = async () => {
    if (!projectId) return
    const request = selectionRequest()
    setStageBusy("world-overview")
    try {
      await controlAdapter.generateScreenplayWorldOverview({
        projectId,
        operationId: `world-overview-${projectId}`,
      })
      if (!selectionIsCurrent(request)) return
      await onProjectRefresh()
      notify("世界观总览已生成")
    } catch (error) {
      if (!selectionIsCurrent(request)) return
      await onProjectRefresh().catch(() => undefined)
      notify(safeMessage(error, "生成世界观总览失败"), "error")
    } finally {
      if (selectionIsCurrent(request)) setStageBusy(null)
    }
  }

  const runProductionNotesStage = async () => {
    if (!projectId) return
    const request = selectionRequest()
    setStageBusy("asset-visual-specs")
    try {
      const result = await controlAdapter.generateScreenplayProductionNotes({
        projectId,
        operationId: `production-notes-${projectId}`,
      })
      if (!selectionIsCurrent(request)) return
      await onProjectRefresh()
      notify(`制作说明已生成，当前正式资产 JSON 已发布，共 ${String(result.assetCount ?? assets.length)} 项资产`)
    } catch (error) {
      if (!selectionIsCurrent(request)) return
      await onProjectRefresh().catch(() => undefined)
      notify(safeMessage(error, "生成制作说明失败"), "error")
    } finally {
      if (selectionIsCurrent(request)) setStageBusy(null)
    }
  }

  const runExcelStage = async () => {
    if (!projectId) return
    const request = selectionRequest()
    setStageBusy("excel")
    try {
      const result = await controlAdapter.generateScreenplayExcel({
        projectId,
        operationId: `excel-${projectId}`,
      })
      if (!selectionIsCurrent(request)) return
      await onProjectRefresh()
      await refreshStatus(true)
      notify(`最终 Excel 已生成，共 ${String(result.assetCount ?? assets.length)} 项正式资产`)
    } catch (error) {
      if (!selectionIsCurrent(request)) return
      await onProjectRefresh().catch(() => undefined)
      notify(safeMessage(error, "生成最终 Excel 失败"), "error")
    } finally {
      if (selectionIsCurrent(request)) setStageBusy(null)
    }
  }

  const openOrLoadReview = async () => {
    const next = review ?? (allMergeBlocksCommitted(status) ? await loadReview() : null)
    if (next) setReviewDialogOpen(true)
    return next
  }

  const startOrContinue = async () => {
    if (lifecycle === "paused") return continuePipeline()
    if (review) {
      if (cases.length > 0) {
        setReviewDialogOpen(true)
        notify(`请先处理 ${cases.length} 个待确认资产`, "warning")
      } else if (await sealReviewResult(review, false)) {
        await finishDelivery()
      }
      return
    }
    if (!stageComplete("analysis") && !reviewApproved) {
      await runPipeline()
      return
    }
    if (stageComplete("excel") && lifecycle !== "completed") return runExcelStage()
    if (!stageComplete("excel")) await finishDelivery()
  }

  const activateStage = async (stageId: string) => {
    const descriptor = PIPELINE_STAGE_DESCRIPTOR_BY_ID[stageId]
    if (!descriptor || descriptor.action === null) return
    const prerequisiteIsComplete = (prerequisiteId: string) => (
      stageComplete(prerequisiteId) || (prerequisiteId === "analysis" && reviewApproved)
    )
    const missingPrerequisite = descriptor.prerequisiteIds.find((prerequisiteId: string) => (
      !prerequisiteIsComplete(prerequisiteId)
    ))
    if (missingPrerequisite) {
      if (stageId === "world-overview" && missingPrerequisite === "analysis") {
        const nextReview = await openOrLoadReview()
        notify(nextReview ? "请先完成人工审核并确认审核结果" : "请先完成分析与消解", "warning")
        return
      }
      notify(`请先完成${PIPELINE_STAGE_DESCRIPTOR_BY_ID[missingPrerequisite]?.label ?? "前一步骤"}`, "warning")
      return
    }
    if (stageId === "split") {
      if (stageComplete("split")) return void notify("剧本切分已经完成")
      return runSplitStage()
    }
    if (stageId === "analysis") {
      if (review) {
        setReviewDialogOpen(true)
        notify(cases.length > 0
          ? `提取与归并已完成，还有 ${cases.length} 个资产待审核`
          : "提取与归并已完成，请确认人工审核结果")
        return
      }
      if (stageComplete("analysis") || reviewApproved) return void notify("分析与消解已经完成")
      return runPipeline({ finishWhenUnblocked: false })
    }
    if (stageId === "world-overview") {
      if (stageComplete("world-overview")) return void notify("世界观总览已经完成")
      return runWorldStage()
    }
    if (stageId === "asset-visual-specs") {
      if (stageComplete("asset-visual-specs")) {
        return void notify("制作说明已经完成，当前正式资产 JSON 已发布")
      }
      return runProductionNotesStage()
    }
    if (stageId === "excel") {
      if (stageComplete("excel") && lifecycle === "completed") return void notify("最终 Excel 已经生成")
      await runExcelStage()
    }
  }

  return {
    activateStage, cancel, continuePipeline, finishDelivery, pause, recover,
    runPipeline, runExcelStage, startOrContinue,
  }
}

export type ScreenplayPipelineActions = ReturnType<typeof useScreenplayPipelineActions>
