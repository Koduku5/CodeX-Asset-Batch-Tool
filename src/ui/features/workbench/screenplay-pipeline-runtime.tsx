import { AlertTriangle, Ban, ChevronRight, LoaderCircle, Pause, Play, RefreshCw } from "lucide-react"
import { useState } from "react"
import { identityFactSummary, relationshipFactSummary } from "../../../../engine/scripts/lib/person-fact-display.mjs"

import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog"
import { ScreenplayReviewWorkspace } from "@/features/workbench/screenplay-review-workspace"
import { allEpisodesCommitted, record, records, CATEGORY_LABELS } from "@/features/workbench/screenplay-pipeline-model"
import type { ScreenplayPipelineActions } from "@/features/workbench/use-screenplay-pipeline-actions"
import type { ScreenplayPipelineController } from "@/features/workbench/use-screenplay-pipeline-controller"
import { cn } from "@/lib/utils"
import { projectScreenplayStageAssets } from "./screenplay-stage-assets.mjs"
import { ScreenplayTurnMonitor } from "./screenplay-turn-monitor"

export function ScreenplayPipelineRuntime({
  controller,
  actions,
  headless,
}: {
  controller: ScreenplayPipelineController
  actions: ScreenplayPipelineActions
  headless: boolean
}) {
  const {
    status, loading, scheduling, reviewBusy, stageBusy, review,
    reviewDialogOpen, setReviewDialogOpen, completedEpisodes, episodes,
    committedBlocks, mergeBlocks, progress, cases, deliveryFinished, productionPublication, publicationFinished,
    taskControl, lifecycle, deliveryBusy, unresolvedCandidateIds, monitorReviewCount,
  } = controller
  const { runPipeline, pause, continuePipeline, recover, cancel } = actions

  const directory = record(status?.assetDirectory)
  const stageAssets = projectScreenplayStageAssets(status)
  const stagedVisuals = records(stageAssets.visuals)
  const categoryProgress = records(status?.categoryProgress)
  const taskLabels: Record<string, string> = { ...CATEGORY_LABELS, people: '人物与群演', scenes: '场景', props: '道具', scene_props: '场景与道具' }
  const [stageOpen, setStageOpen] = useState(false)
  const [stageSearch, setStageSearch] = useState("")
  const visibleStageVisuals = stagedVisuals.filter(visual => !stageSearch.trim()
    || `${String(visual.assetName)} ${records(stageAssets.entities).find(entity => entity.entityId === visual.entityId)?.name ?? ""}`.includes(stageSearch.trim()))
  const activeRequests = lifecycle === "running" ? records(status?.episodeExtractions).flatMap(episode =>
    Object.entries(record(record(episode.session)?.requests) ?? {}).flatMap(([key, value]) => {
      const request = record(value)
      if (!request || !["dispatched", "running", "outcome_unknown"].includes(String(request.status))) return []
      const finding = records(record(episode.parentReview)?.findings).find(item => key === `directed:${String(item.id)}`)
      const category = String(finding?.category ?? key.split(":")[0])
      const label = taskLabels[category] ?? (key === "review" ? "交叉查漏" : "资料核对")
      const progress = record(request.progress)
      return [{ key: `${String(episode.episodeIndex)}-${key}`, episode: episode.episodeIndex,
        label: `${label}${finding ? "定向修正" : ""}`, instruction: finding?.instruction,
        seconds: Math.max(0, Math.floor((Date.now() - Date.parse(String(request.dispatchedAt))) / 1000)),
        chars: Number(progress?.observedOutputChars ?? 0) }]
    })) : []

  const content = (
    <div className={cn("screenplay-pipeline-runtime", headless && !stageOpen && "is-dialog")} aria-labelledby="screenplay-pipeline-runtime-title">
      <div className="screenplay-runtime-head flex-wrap">
        <div>
          <h3 id="screenplay-pipeline-runtime-title" className="text-sm font-medium">剧本流程控制</h3>
          <p className="mt-1 text-xs text-muted-foreground">
            全分类共同完成 {completedEpisodes}/{episodes.length || "—"} 集 · 各分类已保存视觉 {stagedVisuals.length} 项
          </p>
        </div>
        <span className="command-batch-state screenplay-pipeline-state">
          <i className={cn("command-dot", cases.length > 0 && "is-warning")} aria-hidden="true" />
          <strong>{publicationFinished ? "已锁定并导出" : productionPublication ? productionPublication.state === "idle" ? "待锁定" : productionPublication.state === "publishing" ? "发布中" : "发布待重试" : deliveryFinished ? "交付完成" : review ? `待审核 ${cases.length}` : lifecycle === "running" || scheduling || stageBusy ? "处理中" : lifecycle === "paused" ? "已暂停" : lifecycle === "cancelled" ? (status?.run?.cancellationPending === true ? "取消收尾中" : "已取消，可重新开始") : "已就绪"}</strong>
        </span>
      </div>
      {categoryProgress.length > 0 && <div className="mb-3 grid gap-2 md:grid-cols-4">
        {categoryProgress.map(lane => <details key={String(lane.category)} className="rounded-md border p-3 text-xs">
          <summary className="cursor-pointer font-medium">
            {taskLabels[String(lane.category)] ?? String(lane.category)} · 已保存 {String(lane.completedEpisodes)}/{String(lane.totalEpisodes)} 集
            {lane.status === "exhausted" ? " · 本类待重试" : lane.status === "reconciling_outcome" ? " · 核对原调用" : ""}
          </summary>
          {record(lane.failure)?.message ? <p className="mt-2 text-warning">{String(record(lane.failure)?.message)}</p> : null}
          <p className="mt-2 text-muted-foreground">本类阶段资料；完整资产表待全部分类完成后锁定。</p>
          <ul className="mt-2 max-h-64 space-y-2 overflow-auto">
            {records(record(lane.directory)?.visuals).map(visual => <li key={String(visual.visualId)}>
              <p>{String(visual.assetName)}</p>
              <p className="whitespace-pre-wrap text-muted-foreground">{String(visual.visualDescription || "剧本未明示")}</p>
            </li>)}
          </ul>
        </details>)}
      </div>}

      <div className="command-progress-row screenplay-pipeline-progress">
        <div className="command-progress" role="progressbar" aria-label="剧本资产流水线进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={status ? Math.round(progress) : undefined}>
          <div className="command-progress-fill" style={{ width: `${status ? progress : 0}%` }} />
        </div>
        <strong>{status ? `${Math.round(progress)}%` : "—"}</strong>
      </div>

      {(directory || stagedVisuals.length > 0) && <details className="rounded-md border p-3" open>
        <summary className="cursor-pointer text-sm">阶段资产清单（随后续证据更新）</summary>
        <label className="mt-3 block text-xs">搜索已保存阶段资产
          <input className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm" aria-label="搜索已保存阶段资产" value={stageSearch} onChange={event => setStageSearch(event.target.value)} placeholder="输入主体或资产名称" />
        </label>
        <ul className="mt-2 space-y-2 text-sm">
          {visibleStageVisuals.map(visual => <li key={String(visual.visualId)}>
            <strong>{String(visual.assetName)}</strong>
            <span className="ml-2 text-muted-foreground">{CATEGORY_LABELS[String(visual.category)] ?? String(visual.category)}</span>
            <p className="whitespace-pre-wrap text-xs text-muted-foreground">{String(visual.visualDescription || "剧本未明示")}</p>
            <details className="text-xs">
              <summary className="cursor-pointer text-muted-foreground">造型适用原文与当次状态</summary>
              {records(visual.observations).map((item, index) => <div key={index} className="ml-3 mt-2">
                <p>第 {String(item.episodeIndex)} 集 · {({ observation: "本次观察", explicit_change: "明确变化", late_description: "晚补描写", recollection: "回忆", uncertain: "范围待核" } as Record<string, string>)[String(item.basis)]}</p>
                <p className="whitespace-pre-wrap">{String(item.description || "无适用视觉原文")}</p>
                {records(item.appliesTo).map((quote, i) => <p key={i} className="text-muted-foreground">场次 {String(quote.sceneIndex)}：{String(quote.text)}</p>)}
                {records(item.temporaryStates).map((state, i) => <p key={i}>当次状态：{String(state.state)} · {records(state.evidence).map(q => String(q.text)).join("；")}</p>)}
              </div>)}
            </details>
            {records(stageAssets.entities).filter(entity => entity.entityId === visual.entityId).map(entity => <details key={String(entity.entityId)} className="text-xs">
              <summary className="cursor-pointer text-muted-foreground">身份与关系来源</summary>
              {[...records(entity.identityFacts), ...records(entity.relationships)].map((fact, index) => {
                const summary = fact.statement ? identityFactSummary(fact) : relationshipFactSummary(fact)
                return summary ? <details key={String(fact.factId ?? index)} className="ml-3 mt-1">
                <summary>{summary}</summary>
                {Boolean(fact.qualification) && <p className="ml-3 text-muted-foreground">{String(fact.qualification)}</p>}
                {records(fact.evidence).map((quote, i) => <p key={i} className="ml-3 text-muted-foreground">场次 {String(quote.sceneIndex)}：{String(quote.text)}</p>)}
              </details> : null })}
            </details>)}
          </li>)}
        </ul>
        <p className="mt-2 text-xs text-muted-foreground">显示各分类已保存的提取资料，不等待其他分类；人工审核修改在审核清单中查看。正式编号在最终锁定时生成。</p>
        {records(stageAssets.reviewCases).map(item => <p key={`${item.episodeIndex}-${item.id}`} className="mt-2 text-xs text-warning">
          第 {String(item.episodeIndex)} 集待核：{String(item.instruction)}
        </p>)}
      </details>}

      {activeRequests.length > 0 && <div className="mb-3 space-y-1 text-xs text-muted-foreground" aria-live="polite">
        {activeRequests.map(request => <p key={request.key}>
          第 {String(request.episode)} 集 · {request.label} · 已等待 {Number.isFinite(request.seconds) ? request.seconds : 0} 秒
          {request.chars > 0 ? ` · 已观察到输出 ${request.chars} 字符` : " · 尚未观察到文本输出"}
          {request.instruction ? ` · ${String(request.instruction)}` : ""}
        </p>)}
      </div>}
      <div className="screenplay-pipeline-controls">
        {directory && !review && <Button variant="outline" disabled={reviewBusy} onClick={() => void controller.loadReview()}>审核已提交资料</Button>}
        <Button className="screenplay-control-button is-primary" onClick={() => void runPipeline()} disabled={!taskControl.canStart || loading || scheduling || (lifecycle !== "cancelled" && !productionPublication && Boolean(review) && allEpisodesCommitted(status))}>
          {scheduling ? <LoaderCircle className="animate-spin" /> : <Play />}
          {productionPublication ? "核对制作队列" : lifecycle === "cancelled" ? "重新开始分析" : completedEpisodes > 0 ? "继续逐集分析" : "开始逐集分析"}
        </Button>
        <Button className="screenplay-control-button" variant="outline" onClick={() => void pause()} disabled={!taskControl.canPause}><Pause />暂停</Button>
        <Button className="screenplay-control-button" variant="outline" onClick={() => void continuePipeline()} disabled={deliveryFinished || scheduling || lifecycle !== "paused"}><Play />继续</Button>
        <Button className="screenplay-control-button" variant="outline" onClick={() => void recover()} disabled={deliveryFinished || loading || scheduling}><RefreshCw />崩溃恢复</Button>
        <Button variant="ghost" onClick={() => void cancel()} disabled={!taskControl.canCancel} className="screenplay-control-button is-danger"><Ban />取消</Button>
        <Button className="screenplay-control-button" variant="ghost" onClick={() => void controller.refreshStatus()} disabled={loading || scheduling}><RefreshCw className={cn(loading && "animate-spin")} />刷新</Button>
      </div>

      {!productionPublication && <ScreenplayReviewWorkspace controller={controller} />}

      {!productionPublication && !review && allEpisodesCommitted(status) && (
        <p className="mt-4 text-sm text-muted-foreground">{reviewBusy ? "正在准备人工审核…" : "逐集目录已提交，可进入人工审核。"}</p>
      )}
      <span className="sr-only">待审核来源候选 {unresolvedCandidateIds.size} 条</span>
    </div>
  )

  if (headless) return (
    <>
      {(categoryProgress.length > 0 && !allEpisodesCommitted(status) || directory && !review && !productionPublication) && <Button variant="outline" className="fixed bottom-5 right-5 z-40" onClick={() => setStageOpen(true)}>{categoryProgress.length > 0 ? '查看分类进度与阶段资产' : `查看阶段资产（${stagedVisuals.length}）`}</Button>}
      {!productionPublication && monitorReviewCount > 0 && !reviewDialogOpen && (
        <button
          type="button"
          className="fixed top-4 left-1/2 z-[85] flex w-[min(calc(100vw-2rem),34rem)] -translate-x-1/2 items-center gap-3 rounded-xl border border-warning/55 bg-popover px-4 py-3 text-left text-popover-foreground shadow-overlay animate-popover-in transition-colors hover:border-warning hover:bg-accent"
          onClick={() => setReviewDialogOpen(true)}
          aria-label={`进入人工审核，还有 ${monitorReviewCount} 项资产资料待确认`}
        >
          <AlertTriangle className="size-5 shrink-0 text-warning" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            <strong className="block text-sm">有 {monitorReviewCount} 项资产资料需要人工审核</strong>
            <span className="mt-0.5 block text-xs text-muted-foreground">点击进入人工审核</span>
          </span>
          <ChevronRight className="size-5 shrink-0 text-warning" aria-hidden="true" />
        </button>
      )}
      <Dialog open={reviewDialogOpen || stageOpen} onOpenChange={(open) => {
        if (!open) setStageOpen(false)
        if (review && !reviewBusy && !deliveryBusy) setReviewDialogOpen(open)
      }}>
        {(review || stageOpen) && (
          <DialogContent className="studio-control-theme studio-workspace-theme studio-workspace-backdrop manual-review-dialog dark grid h-[94dvh] max-h-[94dvh] max-w-[96vw] overflow-y-auto p-0 sm:p-0">
            <DialogTitle className="sr-only">审核阶段资产与来源</DialogTitle>
            <DialogDescription className="sr-only">核对资产目录、来源证据及身份关系，然后确认审核。</DialogDescription>
            {content}
          </DialogContent>
        )}
      </Dialog>
      <ScreenplayTurnMonitor status={status} />
    </>
  )

  return <>{content}<ScreenplayTurnMonitor status={status} /></>
}
