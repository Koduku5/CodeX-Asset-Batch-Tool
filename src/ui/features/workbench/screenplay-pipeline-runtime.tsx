import { AlertTriangle, Ban, ChevronRight, LoaderCircle, Pause, Play, RefreshCw } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog"
import { ScreenplayReviewWorkspace } from "@/features/workbench/screenplay-review-workspace"
import { allMergeBlocksCommitted } from "@/features/workbench/screenplay-pipeline-model"
import type { ScreenplayPipelineActions } from "@/features/workbench/use-screenplay-pipeline-actions"
import type { ScreenplayPipelineController } from "@/features/workbench/use-screenplay-pipeline-controller"
import { cn } from "@/lib/utils"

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

  const content = (
    <div className={cn("screenplay-pipeline-runtime", headless && "is-dialog")} aria-labelledby="screenplay-pipeline-runtime-title">
      <div className="screenplay-runtime-head flex-wrap">
        <div>
          <h3 id="screenplay-pipeline-runtime-title" className="text-sm font-medium">剧本流程控制</h3>
          <p className="mt-1 text-xs text-muted-foreground">
            候选 {completedEpisodes}/{episodes.length || "—"} 集 · 归并 {committedBlocks}/{mergeBlocks.length || "—"} 块
          </p>
        </div>
        <span className="command-batch-state screenplay-pipeline-state">
          <i className={cn("command-dot", cases.length > 0 && "is-warning")} aria-hidden="true" />
          <strong>{publicationFinished ? "已锁定并导出" : productionPublication ? productionPublication.state === "idle" ? "待锁定" : productionPublication.state === "publishing" ? "发布中" : "发布待重试" : deliveryFinished ? "交付完成" : review ? `待审核 ${cases.length}` : scheduling || stageBusy ? "处理中" : "已就绪"}</strong>
        </span>
      </div>

      <div className="command-progress-row screenplay-pipeline-progress">
        <div className="command-progress" role="progressbar" aria-label="剧本资产流水线进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={status ? Math.round(progress) : undefined}>
          <div className="command-progress-fill" style={{ width: `${status ? progress : 0}%` }} />
        </div>
        <strong>{status ? `${Math.round(progress)}%` : "—"}</strong>
      </div>

      <div className="screenplay-pipeline-controls">
        <Button className="screenplay-control-button is-primary" onClick={() => void runPipeline()} disabled={!taskControl.canStart || loading || scheduling || (!productionPublication && Boolean(review))}>
          {scheduling ? <LoaderCircle className="animate-spin" /> : <Play />}
          {productionPublication ? "核对制作队列" : mergeBlocks.length > 0 ? "继续提取与归并" : "开始提取与归并"}
        </Button>
        <Button className="screenplay-control-button" variant="outline" onClick={() => void pause()} disabled={!taskControl.canPause}><Pause />暂停</Button>
        <Button className="screenplay-control-button" variant="outline" onClick={() => void continuePipeline()} disabled={deliveryFinished || scheduling || lifecycle !== "paused"}><Play />继续</Button>
        <Button className="screenplay-control-button" variant="outline" onClick={() => void recover()} disabled={deliveryFinished || loading || scheduling}><RefreshCw />崩溃恢复</Button>
        <Button variant="ghost" onClick={() => void cancel()} disabled={!taskControl.canCancel} className="screenplay-control-button is-danger"><Ban />取消</Button>
        <Button className="screenplay-control-button" variant="ghost" onClick={() => void controller.refreshStatus()} disabled={loading || scheduling}><RefreshCw className={cn(loading && "animate-spin")} />刷新</Button>
      </div>

      {!productionPublication && <ScreenplayReviewWorkspace controller={controller} />}

      {!productionPublication && !review && allMergeBlocksCommitted(status) && (
        <p className="mt-4 text-sm text-muted-foreground">{reviewBusy ? "正在准备人工审核…" : "归并已完成，可进入人工审核。"}</p>
      )}
      <span className="sr-only">待审核来源候选 {unresolvedCandidateIds.size} 条</span>
    </div>
  )

  if (headless) return (
    <>
      {!productionPublication && monitorReviewCount > 0 && !reviewDialogOpen && (
        <button
          type="button"
          className="fixed top-4 left-1/2 z-[85] flex w-[min(calc(100vw-2rem),34rem)] -translate-x-1/2 items-center gap-3 rounded-xl border border-warning/55 bg-popover px-4 py-3 text-left text-popover-foreground shadow-overlay animate-popover-in transition-colors hover:border-warning hover:bg-accent"
          onClick={() => setReviewDialogOpen(true)}
          aria-label={`进入人工审核，还有 ${monitorReviewCount} 个归并结果待确认`}
        >
          <AlertTriangle className="size-5 shrink-0 text-warning" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            <strong className="block text-sm">有 {monitorReviewCount} 个归并结果需要人工审核</strong>
            <span className="mt-0.5 block text-xs text-muted-foreground">点击进入人工审核</span>
          </span>
          <ChevronRight className="size-5 shrink-0 text-warning" aria-hidden="true" />
        </button>
      )}
      <Dialog open={reviewDialogOpen} onOpenChange={(open) => !reviewBusy && !deliveryBusy && setReviewDialogOpen(open)}>
        {review && (
          <DialogContent className="studio-control-theme studio-workspace-theme studio-workspace-backdrop manual-review-dialog dark grid h-[94dvh] max-h-[94dvh] max-w-[96vw] overflow-y-auto p-0 sm:p-0">
            <DialogTitle className="sr-only">人工审核归并结果</DialogTitle>
            <DialogDescription className="sr-only">核对资产归并结果、来源证据及身份关系，然后确认审核。</DialogDescription>
            {content}
          </DialogContent>
        )}
      </Dialog>
    </>
  )

  return content
}
