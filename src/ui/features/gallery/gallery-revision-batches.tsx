import { LoaderCircle, RotateCcw } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import type { GalleryRevisionBatchStatus } from "@/features/gallery/gallery-types"

const STATUS_LABELS: Record<GalleryRevisionBatchStatus["status"], string> = {
  queued: "待派发",
  waiting_idle: "等待空闲",
  dispatched: "已派发",
  active: "返修中",
  review: "待审核",
  failed: "失败",
}

const statusVariant = (status: GalleryRevisionBatchStatus["status"]) => {
  if (status === "review") return "success" as const
  if (status === "failed") return "destructive" as const
  if (status === "waiting_idle" || status === "dispatched") return "warning" as const
  if (status === "active") return "info" as const
  return "muted" as const
}

export function GalleryRevisionBatches({
  batches,
  dispatchingIds,
  error,
  loading,
  onRetry,
}: {
  batches: readonly GalleryRevisionBatchStatus[]
  dispatchingIds: ReadonlySet<string>
  error: string
  loading: boolean
  onRetry: (batch: GalleryRevisionBatchStatus) => void | Promise<unknown>
}) {
  if (!batches.length && !error && !loading) return null
  return (
    <section className="border-b bg-background px-5 py-2 sm:px-6" aria-label="返修批次状态">
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs font-semibold">返修批次{batches.length ? `（${batches.length}）` : ""}</p>
        {loading && <LoaderCircle className="size-3.5 animate-spin text-muted-foreground" aria-label="读取中" />}
      </div>
      {error && <p role="alert" className="mt-1 text-[11px] text-destructive">{error}</p>}
      {batches.length > 0 && (
        <div className="mt-2 flex max-h-28 flex-col gap-1.5 overflow-y-auto pr-1">
          {batches.slice(0, 20).map((batch) => {
            const dispatching = dispatchingIds.has(batch.batchId)
            const retryable = batch.canRedispatch || (batch.status === "queued" && batch.canDispatch)
            return (
              <div key={batch.batchId} className="flex items-center gap-2 rounded-md border bg-muted/10 px-2.5 py-1.5 text-[11px]">
                <Badge variant={statusVariant(batch.status)}>{STATUS_LABELS[batch.status]}</Badge>
                <span className="font-mono text-[10px] text-muted-foreground">{batch.batchId.slice(-8)}</span>
                <span className="min-w-0 flex-1 truncate" title={batch.message}>{batch.message}</span>
                <span className="shrink-0 text-muted-foreground">
                  {batch.completed}/{batch.total}
                </span>
                {retryable && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-6 px-2 text-[10px]"
                    disabled={dispatching}
                    onClick={() => void onRetry(batch)}
                  >
                    {dispatching ? <LoaderCircle className="animate-spin" /> : <RotateCcw />}
                    {batch.status === "queued" ? "立即派发" : "恢复派发"}
                  </Button>
                )}
              </div>
            )
          })}
          {batches.length > 20 && (
            <p className="px-2 py-1 text-[10px] text-muted-foreground">仅显示最近 20 个批次</p>
          )}
        </div>
      )}
    </section>
  )
}
