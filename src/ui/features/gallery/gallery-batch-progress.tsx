import * as React from "react"
import { ChevronDown, GitBranch, Wrench } from "lucide-react"

import { Progress } from "@/components/ui/progress"
import type { GalleryRevisionBatchStatus } from "@/features/gallery/gallery-types"
import { cn } from "@/lib/utils"

const TERMINAL_RUNTIME_STATUSES = new Set<GalleryRevisionBatchStatus["runtimeStatus"]>([
  "completed",
  "completed_with_failures",
  "cancelled",
])

const GALLERY_RUNTIME_LABELS: Record<GalleryRevisionBatchStatus["runtimeStatus"], string> = {
  queued: "已排队",
  awaiting_capacity: "等待容量",
  turn_starting: "正在启动任务",
  worker_active: "正在生成",
  recovering_output: "正在恢复落库",
  retry_wait: "等待重试",
  environment_blocked: "环境阻断",
  integrity_blocked: "完整性阻断",
  completed: "已完成",
  completed_with_failures: "完成但有失败",
  cancelled: "已取消",
  unknown: "状态待确认",
}

const RUNTIME_PRIORITY: readonly GalleryRevisionBatchStatus["runtimeStatus"][] = [
  "integrity_blocked",
  "environment_blocked",
  "recovering_output",
  "worker_active",
  "turn_starting",
  "retry_wait",
  "awaiting_capacity",
  "queued",
  "unknown",
]

type GalleryLane = GalleryRevisionBatchStatus["lane"]

type GalleryLaneProgress = {
  lane: GalleryLane
  batches: readonly GalleryRevisionBatchStatus[]
  activeBatchCount: number
  hasHistory: boolean
  hasLiveWork: boolean
  runtimeStatus: GalleryRevisionBatchStatus["runtimeStatus"] | null
  pending: number
  active: number
  completed: number
  failed: number
  total: number
  processed: number
  percentage: number
  configuredConcurrency: number | null
  effectiveConcurrency: number | null
}

const LANE_DETAILS = {
  "gallery-revision": {
    title: "返修队列",
    description: "图片返修与 Prompt 重绘",
    Icon: Wrench,
    indicatorClassName: "bg-primary",
  },
  "gallery-derivation": {
    title: "衍生队列",
    description: "三视图等衍生生成",
    Icon: GitBranch,
    indicatorClassName: "bg-info",
  },
} satisfies Record<GalleryLane, {
  title: string
  description: string
  Icon: React.ComponentType<{ className?: string }>
  indicatorClassName: string
}>

const batchKindLabel = (batch: GalleryRevisionBatchStatus) => (
  batch.kind === "derivation"
    ? "衍生"
    : batch.kind === "prompt_redraw" ? "Prompt 重绘" : "图片返修"
)

const isTerminal = (batch: GalleryRevisionBatchStatus) => (
  TERMINAL_RUNTIME_STATUSES.has(batch.runtimeStatus)
)

const newestBatch = (batches: readonly GalleryRevisionBatchStatus[]) => (
  batches.reduce<GalleryRevisionBatchStatus | null>((latest, batch) => {
    if (!latest) return batch
    return Date.parse(batch.updatedAt) > Date.parse(latest.updatedAt) ? batch : latest
  }, null)
)

const dominantRuntimeStatus = (
  batches: readonly GalleryRevisionBatchStatus[],
): GalleryRevisionBatchStatus["runtimeStatus"] | null => {
  for (const status of RUNTIME_PRIORITY) {
    if (batches.some((batch) => batch.runtimeStatus === status)) return status
  }
  return batches[0]?.runtimeStatus ?? null
}

const laneProgress = (
  batches: readonly GalleryRevisionBatchStatus[],
  lane: GalleryLane,
): GalleryLaneProgress => {
  const laneBatches = batches.filter((batch) => batch.lane === lane)
  const liveBatches = laneBatches.filter((batch) => !isTerminal(batch))
  const latest = newestBatch(laneBatches)
  const representedBatches = liveBatches.length > 0
    ? liveBatches
    : latest ? [latest] : []
  const sum = (field: "pending" | "active" | "completed" | "failed" | "total") => (
    representedBatches.reduce((total, batch) => total + batch[field], 0)
  )
  const total = sum("total")
  const completed = sum("completed")
  const failed = sum("failed")
  const processed = Math.min(total, completed + failed)
  const poolBatch = liveBatches.find((batch) => batch.capacity !== null)
    ?? liveBatches[0]
    ?? latest

  return {
    lane,
    batches: representedBatches,
    activeBatchCount: liveBatches.length,
    hasHistory: laneBatches.length > 0,
    hasLiveWork: liveBatches.length > 0,
    runtimeStatus: dominantRuntimeStatus(representedBatches),
    pending: sum("pending"),
    active: sum("active"),
    completed,
    failed,
    total,
    processed,
    percentage: total > 0 ? Math.round((processed / total) * 100) : 0,
    configuredConcurrency: poolBatch?.concurrency.configured ?? null,
    effectiveConcurrency: poolBatch?.capacity?.effective
      ?? poolBatch?.concurrency.effective
      ?? null,
  }
}

const statusTone = (status: GalleryRevisionBatchStatus["runtimeStatus"] | null) => {
  if (status === "completed") return "border-success/30 bg-success/12 text-foreground"
  if (["completed_with_failures", "retry_wait"].includes(status ?? "")) {
    return "border-warning/35 bg-warning/14 text-foreground"
  }
  if (["environment_blocked", "integrity_blocked"].includes(status ?? "")) {
    return "border-destructive/30 bg-destructive/10 text-foreground"
  }
  return "border-info/30 bg-info/10 text-foreground"
}

function LaneProgressCard({ summary, loading }: {
  summary: GalleryLaneProgress
  loading: boolean
}) {
  const details = LANE_DETAILS[summary.lane]
  const { Icon } = details
  const statusLabel = summary.runtimeStatus
    ? GALLERY_RUNTIME_LABELS[summary.runtimeStatus]
    : loading ? "正在读取" : "暂无任务"
  const queueLabel = summary.hasLiveWork
    ? `${summary.activeBatchCount} 个批次在队列中`
    : summary.hasHistory ? "最近批次" : "提交后自动显示"

  return (
    <article className="rounded-lg border border-border bg-card p-3.5 text-card-foreground shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <span className="grid size-8 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground">
            <Icon className="size-4" />
          </span>
          <div className="min-w-0">
            <h3 className="text-xs font-semibold">{details.title}</h3>
            <p className="mt-0.5 text-[10px] text-muted-foreground">{details.description}</p>
          </div>
        </div>
        <span className={cn(
          "shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium",
          statusTone(summary.runtimeStatus),
        )}>
          {statusLabel}
        </span>
      </div>

      <div className="mt-3 flex items-end justify-between gap-3">
        <div>
          <span className="text-xl font-semibold tabular-nums">{summary.percentage}%</span>
          <span className="ml-2 text-[10px] text-muted-foreground">{queueLabel}</span>
        </div>
        <span className="text-[11px] tabular-nums text-muted-foreground">
          已处理 {summary.processed}/{summary.total}
        </span>
      </div>
      <Progress
        value={loading && !summary.hasHistory ? null : summary.percentage}
        aria-label={`${details.title}进度`}
        className="mt-2 h-2.5 border border-border bg-muted"
        indicatorClassName={details.indicatorClassName}
      />

      <dl className="mt-2.5 flex flex-wrap gap-x-3 gap-y-1 text-[10px] text-muted-foreground">
        <div><dt className="inline">生成中</dt> <dd className="inline font-medium tabular-nums text-foreground">{summary.active}</dd></div>
        <div><dt className="inline">等待</dt> <dd className="inline font-medium tabular-nums text-foreground">{summary.pending}</dd></div>
        <div><dt className="inline">完成</dt> <dd className="inline font-medium tabular-nums text-foreground">{summary.completed}</dd></div>
        <div><dt className="inline">失败</dt> <dd className={cn("inline font-medium tabular-nums", summary.failed ? "text-destructive" : "text-foreground")}>{summary.failed}</dd></div>
        {summary.effectiveConcurrency !== null && (
          <div>
            <dt className="inline">并发</dt>{" "}
            <dd className="inline font-medium tabular-nums text-foreground">
              {summary.effectiveConcurrency}
              {summary.configuredConcurrency !== summary.effectiveConcurrency
                ? `/${summary.configuredConcurrency}` : ""}
            </dd>
          </div>
        )}
      </dl>
    </article>
  )
}

function BatchDetail({ batch }: { batch: GalleryRevisionBatchStatus }) {
  const capacity = batch.capacity
  return (
    <li className="rounded-md border border-border bg-card px-3 py-2.5 text-card-foreground">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-medium">{batchKindLabel(batch)}</span>
        <span className="text-muted-foreground">{GALLERY_RUNTIME_LABELS[batch.runtimeStatus]}</span>
        {batch.queuePosition && (
          <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
            队列第 {batch.queuePosition} 位
          </span>
        )}
        <span className="ml-auto tabular-nums text-muted-foreground">
          {batch.completed + batch.failed}/{batch.total}
        </span>
      </div>
      <p className="mt-1.5 text-[10px] leading-relaxed text-muted-foreground">
        {batch.recovery.message || batch.message}
        {capacity
          ? ` · 可用容量 ${capacity.available}/${capacity.effective}${capacity.cooldownUntil ? " · 账号容量冷却中" : ""}`
          : " · 容量待确认"}
      </p>
    </li>
  )
}

export function GalleryBatchProgress({ batches, loading }: {
  batches: readonly GalleryRevisionBatchStatus[]
  loading: boolean
}) {
  const summaries = React.useMemo(() => [
    laneProgress(batches, "gallery-revision"),
    laneProgress(batches, "gallery-derivation"),
  ], [batches])
  const liveBatches = React.useMemo(
    () => batches.filter((batch) => !isTerminal(batch)),
    [batches],
  )

  return (
    <section
      aria-labelledby="gallery-batch-progress-heading"
      aria-busy={loading}
      className="mb-4 rounded-xl border border-border bg-card p-3 text-card-foreground shadow-panel sm:p-4"
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 id="gallery-batch-progress-heading" className="text-xs font-semibold">图库任务进度</h2>
          <p className="mt-0.5 text-[10px] text-muted-foreground">返修与衍生分别排队，共享账号出图容量。</p>
        </div>
        {liveBatches.length > 0 && (
          <span className="text-[10px] tabular-nums text-muted-foreground" aria-live="polite">
            当前 {liveBatches.length} 个未结束批次
          </span>
        )}
      </div>

      <div className="grid gap-3 sm:grid-cols-2" aria-live="polite">
        {summaries.map((summary) => (
          <LaneProgressCard key={summary.lane} summary={summary} loading={loading} />
        ))}
      </div>

      {liveBatches.length > 0 && (
        <details className="group mt-3 border-t pt-3 text-xs">
          <summary className="flex min-h-8 cursor-pointer list-none items-center gap-1.5 rounded-md px-1 font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <ChevronDown className="size-3.5 transition-transform group-open:rotate-180" />
            查看队列详情（{liveBatches.length}）
          </summary>
          <ol className="mt-2 grid gap-2 sm:grid-cols-2">
            {liveBatches.map((batch) => <BatchDetail key={batch.batchId} batch={batch} />)}
          </ol>
        </details>
      )}
    </section>
  )
}
