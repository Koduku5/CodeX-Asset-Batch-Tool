import * as React from "react"

import type { CurrentBatchPresentation } from "@/features/workbench/workbench-command-center-types"
import type { ScreenplayPipelineTaskControl } from "@/features/workbench/screenplay-pipeline-model"
import type { ScreenplayPipelineController } from "@/features/workbench/use-screenplay-pipeline-controller"
import { productionCurrentBatch } from "./production-pipeline-presentation.mjs"

export function useScreenplayPipelinePresentation({
  controller,
  onTaskControlChange,
  onProgressChange,
}: {
  controller: ScreenplayPipelineController
  onTaskControlChange?: (control: ScreenplayPipelineTaskControl | null) => void
  onProgressChange?: (progress: CurrentBatchPresentation | null) => void
}) {
  const {
    projectId, screenplayAvailable, taskControl, cases, completedEpisodes, status,
    deliveryFinished, stageBusy, review, episodes,
    lifecycle, scheduling, schedulerQueued, productionPublication, productionWorkbench, runtimeProjection,
  } = controller

  React.useEffect(() => {
    if (!projectId || !screenplayAvailable) {
      onTaskControlChange?.(null)
      return
    }
    onTaskControlChange?.(taskControl)
  }, [
    cases.length, completedEpisodes, deliveryFinished, onTaskControlChange,
    projectId, screenplayAvailable, taskControl,
  ])

  React.useEffect(() => {
    if (!projectId || !screenplayAvailable) {
      onProgressChange?.(null)
      return
    }
    const analysisBatch = runtimeProjection.analysisBatch as CurrentBatchPresentation | null
    if (analysisBatch) {
      onProgressChange?.(analysisBatch)
      return
    }
    const productionBatch = productionCurrentBatch(productionWorkbench) as CurrentBatchPresentation | null
    if (productionBatch || deliveryFinished) {
      onProgressChange?.(productionBatch)
      return
    }
    if (productionPublication) {
      const publishing = productionPublication.state === "publishing"
      onProgressChange?.({ phase: publishing ? "preparing" : "attention-required",
        label: publishing ? "正在锁定并导出资产表" : productionPublication.state === "idle" ? "制作内容待锁定" : "资产表发布需要处理",
        message: String(productionPublication.error || (publishing ? "正在保存同一次核对结果与资产表。" : "请在出图队列工作台核对后锁定并导出。")),
        completed: 0, failed: productionPublication.state === "failed" ? 1 : 0,
        progress: publishing ? { mode: "indeterminate" } : { mode: "none" }, state: publishing ? "running" : "paused",
        statusLabel: publishing ? "发布中" : productionPublication.state === "idle" ? "待锁定" : "待重试" })
      return
    }
    if (stageBusy) {
      const copy = {
        split: ["剧本切分", "正在生成逐集结构化 JSON"],
        "world-overview": ["世界观总览", "正在生成世界观总览"],
        "asset-visual-specs": ["制作说明", "正在生成制作说明，完成后请核对并锁定"],
        excel: ["核验", "正在保存已核对的出图队列并导出资产表"],
        delivery: ["交付收尾", "正在依次生成世界观、制作说明、当前正式资产 JSON 与最终 Excel"],
      }[stageBusy] ?? ["剧本资产流程", "正在处理当前阶段"]
      onProgressChange?.({
        phase: "preparing",
        label: copy[0],
        message: copy[1],
        completed: 0,
        failed: 0,
        progress: { mode: "indeterminate" },
        state: "running",
        statusLabel: "处理中",
      })
      return
    }
    if (review) {
      onProgressChange?.({
        phase: "attention-required",
        label: "等待人工审核",
        message: cases.length > 0 ? `还有 ${cases.length} 个归并结果待确认` : "审核修改已完成，请在工作台核对队列后显式生成世界观及制作说明",
        completed: 0,
        failed: 0,
        progress: { mode: "determinate", done: 1, total: 1, percent: 100 },
        state: "paused",
        statusLabel: cases.length > 0 ? "待审核" : "待核对",
      })
      return
    }
    const extractionTotal = episodes.length
    const extractionDone = Math.min(completedEpisodes, extractionTotal)
    const done = extractionDone
    const total = Math.max(1, extractionTotal)
    const percent = Math.min(100, Math.round((done / total) * 100))
    const paused = lifecycle === "paused"
    onProgressChange?.({
      phase: paused ? "paused" : taskControl.running ? "preparing" : "idle",
      label: "分类提取",
      message: schedulerQueued && !paused ? "已加入本窗口调度队列，前一请求结束后自动开始；可以暂停或取消。"
        : `已完成 ${extractionDone} / ${extractionTotal || "—"} 集分类提取`,
      completed: 0,
      failed: 0,
      progress: extractionTotal === 0
        ? { mode: "none" }
        : { mode: "determinate", done, total, percent },
      state: paused ? "paused" : taskControl.running ? "running" : "idle",
      statusLabel: paused ? "已暂停" : schedulerQueued ? "等待调度" : taskControl.running ? "运行中" : "等待开始",
    })
  }, [
    cases.length, completedEpisodes, deliveryFinished,
    episodes.length, lifecycle, onProgressChange,
    projectId, review, scheduling, schedulerQueued, screenplayAvailable, stageBusy, taskControl.running, productionPublication, productionWorkbench, runtimeProjection, status,
  ])
}
