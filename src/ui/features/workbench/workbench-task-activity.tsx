import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ClipboardCopy,
  FileText,
  LoaderCircle,
  Pause,
  RefreshCw,
  X,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import {
  ACTIVE_TASK_STATUSES,
  TASK_STATUS_LABELS,
} from "@/features/workbench/workbench-constants"
import {
  taskFailureSummary,
} from "@/features/workbench/workbench-utils"
import {
  type JsonRecord,
} from "@/features/workbench/workbench-types"
import { cn } from "@/lib/utils"
import { TaskProgressCard } from "@/features/workbench/task-progress-card"
import {
  taskRequiresApplicationUpdate,
  taskRequiresSdkAuthorization,
} from "@/services/task-runtime-compatibility.mjs"

export type WorkbenchTaskActivityStudio = {
  activeTask: JsonRecord | null
  failureDismissed: boolean
  open: boolean
  retryAllowed: boolean
  retryBusy: boolean
  copyLog: () => void
  dismissFailure: () => void
  retryFailure: () => void
  setOpen: (open: boolean) => void
}

export function WorkbenchTaskActivity({ studio }: { studio: WorkbenchTaskActivityStudio }) {
  const {
    activeTask,
    copyLog,
    dismissFailure,
    failureDismissed,
    open,
    retryAllowed,
    retryBusy,
    retryFailure,
    setOpen,
  } = studio
  const requiresApplicationUpdate = taskRequiresApplicationUpdate(activeTask)
  const requiresSdkAuthorization = taskRequiresSdkAuthorization(activeTask)
  const reviewBudget = activeTask?.reviewBudget && typeof activeTask.reviewBudget === "object"
    ? activeTask.reviewBudget as JsonRecord
    : null

  return (
    <>
      <TaskProgressCard task={activeTask} />
      <Card className="gap-0 py-0 shadow-panel">
        <div className="flex flex-wrap items-center gap-2 px-3 py-2">
          <Button variant="ghost" size="sm" className="min-w-0 flex-1 justify-start px-1" onClick={() => setOpen(!open)} aria-expanded={open} aria-controls="active-task-log">
            {activeTask && ACTIVE_TASK_STATUSES.has(String(activeTask.status))
              ? <LoaderCircle className="size-4 animate-spin text-primary" />
              : activeTask?.status === "succeeded"
                ? <CheckCircle2 className="size-4 text-success" />
                : activeTask?.status === "waiting_for_review"
                  ? <AlertTriangle className="size-4 text-warning" />
                : activeTask?.status === "paused"
                  ? <Pause className="size-4 text-warning" />
                  : activeTask?.status === "failed"
                    ? <AlertTriangle className="size-4 text-destructive" />
                    : <FileText className="size-4 text-muted-foreground" />}
            <span className="truncate text-xs font-semibold">开发者日志</span>
            <ChevronDown className={cn("ml-auto size-4 transition-transform", open && "rotate-180")} />
          </Button>
          <Badge variant={activeTask?.status === "succeeded" ? "success" : activeTask?.status === "failed" ? "destructive" : ["paused", "pausing", "waiting_for_review"].includes(String(activeTask?.status)) ? "warning" : activeTask ? "info" : "muted"}>
            {activeTask ? TASK_STATUS_LABELS[activeTask.status] ?? activeTask.status : "暂无任务"}
          </Badge>
          {open && <Button variant="outline" size="sm" onClick={copyLog} disabled={!activeTask?.log?.text}><ClipboardCopy />复制日志</Button>}
        </div>
        {open && (
          <CardContent id="active-task-log" className="space-y-2 border-t px-3 py-3">
            {activeTask ? (
              <>
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-[10px] text-muted-foreground">
                  <span>任务号 {activeTask.taskId}</span>
                  <span>退出码 {activeTask.exitCode ?? "—"}</span>
                  {activeTask.log?.truncated && <span className="text-warning">早期日志已截断</span>}
                </div>
                <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted/55 p-3 font-mono text-[11px] leading-relaxed text-muted-foreground">{activeTask.log?.text || "任务已启动，等待日志…"}</pre>
              </>
            ) : (
              <p className="py-2 text-xs text-muted-foreground">暂无任务日志，开始任务后将在这里显示。</p>
            )}
          </CardContent>
        )}
      </Card>

      {activeTask?.status === "waiting_for_review" && (
        <div role="status" className="flex gap-3 rounded-xl border border-warning/55 bg-warning/8 p-4">
          <AlertTriangle className="mt-0.5 size-5 shrink-0 text-warning" />
          <div className="min-w-0">
            <p className="text-sm font-semibold">自动分析完成，等待人工审核</p>
            <p className="mt-1 text-xs text-muted-foreground">
              共 {Number(activeTask.pendingReviewCases ?? 0)} 个真实决策；所有案件均已保留，未截断。
              {Array.isArray(activeTask.qualityFlags) && activeTask.qualityFlags.includes("REVIEW_BUDGET_EXCEEDED")
                ? ` 已超过 20 个验收上限 ${Number(reviewBudget?.excess_count ?? 0)} 个，本次运行标记为 REVIEW_BUDGET_EXCEEDED，但审核完成后仍可继续发布。`
                : " 审核等待时间不计入自动分析耗时。"}
            </p>
            {reviewBudget && (
              <p className="mt-1 text-[11px] text-muted-foreground">
                主要来源：身份 {Number(reviewBudget.identity_count ?? 0)}、视觉形态 {Number(reviewBudget.visual_count ?? 0)}、制作资格 {Number(reviewBudget.production_count ?? 0)}。
              </p>
            )}
          </div>
        </div>
      )}

      {activeTask?.status === "failed" && !failureDismissed && (
        <div role="alert" className="flex flex-col gap-3 rounded-xl border border-destructive/55 bg-destructive/8 p-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 gap-3">
            <AlertTriangle className="mt-0.5 size-5 shrink-0 text-destructive" />
            <div className="min-w-0">
              <p className="text-sm font-semibold text-destructive">流水线执行失败</p>
              <p className="mt-1 break-words text-xs text-foreground">{taskFailureSummary(activeTask)}</p>
              <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
                {requiresApplicationUpdate
                  ? "当前应用内置 Codex 版本过低。请返回监听页，在左侧 Codex SDK 授权状态卡点击“检查更新”；更新完成后可从现有检查点继续，不需要重新注册资产表。"
                  : requiresSdkAuthorization
                    ? "该用户的内置 Codex SDK 需要授权。请返回监听页，在左侧 Codex SDK 授权状态卡点击“授权 Codex SDK”；授权完成后可从现有检查点继续，不需要重新注册资产表。"
                    : "从失败阶段恢复会保留当前项目、原剧本和有效检查点；实际恢复阶段由服务器项目快照决定。"}
              </p>
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1">
            {requiresApplicationUpdate
              ? <span className="px-2 text-xs font-medium text-warning">请先更新应用</span>
              : requiresSdkAuthorization
                ? <span className="px-2 text-xs font-medium text-warning">请先授权 SDK</span>
              : (
                  <Button
                    size="sm"
                    onClick={retryFailure}
                    disabled={!retryAllowed || retryBusy}
                    title={!retryAllowed ? "等待项目状态同步完成后才能恢复" : undefined}
                    aria-live="polite"
                  >
                    {retryBusy ? <LoaderCircle className="animate-spin" /> : <RefreshCw />}
                    {retryBusy ? "正在恢复" : "从失败阶段恢复"}
                  </Button>
                )}
            <Button variant="outline" size="sm" className="border-destructive/35" onClick={() => setOpen(true)}>展开任务日志</Button>
            <Button variant="ghost" size="icon-sm" onClick={dismissFailure} aria-label="关闭错误提示"><X /></Button>
          </div>
        </div>
      )}
    </>
  )
}
