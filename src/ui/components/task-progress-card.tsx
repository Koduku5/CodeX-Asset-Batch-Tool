import type { ReactNode } from "react"
import { CheckCircle2, LoaderCircle, Pause, XCircle } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Card, CardContent } from "@/components/ui/card"
import { Progress } from "@/components/ui/progress"
import type { JsonRecord } from "@/lib/app-types"
import { deriveTaskProgress } from "@/services/task-progress.mjs"

const iconForStatus = (status: string) => {
  if (status === "succeeded") return <CheckCircle2 className="size-4 text-success" />
  if (status === "failed") return <XCircle className="size-4 text-destructive" />
  if (status === "paused" || status === "pausing") return <Pause className="size-4 text-warning" />
  return <LoaderCircle className="size-4 animate-spin text-primary" />
}

export function TaskProgressCard({ action, task, compact = false }: {
  action?: ReactNode
  task: JsonRecord | null
  compact?: boolean
}) {
  if (!task) return null
  const progress = deriveTaskProgress(task)
  const percentage = progress.done !== null && progress.total
    ? Math.round((progress.done / progress.total) * 100)
    : null

  return (
    <Card className={compact ? "border-primary/25 bg-primary/5 shadow-none" : "border-primary/25 bg-primary/5 shadow-panel"}>
      <CardContent className={compact ? "space-y-2 px-3 py-2.5" : "space-y-3 px-3 py-3"}>
        <div className="flex min-w-0 items-start gap-2">
          <span className="mt-0.5 shrink-0">{iconForStatus(progress.status)}</span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <p className="truncate text-xs font-semibold">{progress.actionLabel}</p>
              <Badge variant={progress.status === "failed" ? "destructive" : progress.status === "succeeded" ? "success" : progress.status === "paused" ? "warning" : "info"}>
                {progress.phase}
              </Badge>
              {percentage !== null && <span className="text-[11px] tabular-nums text-muted-foreground">{progress.done}/{progress.total} · {percentage}%</span>}
            </div>
            <p className="mt-1 truncate text-[11px] text-muted-foreground" aria-live="polite">{progress.message}</p>
          </div>
          {action && <div className="shrink-0">{action}</div>}
        </div>
        {(progress.isActive || percentage !== null) && (
          <Progress value={percentage} aria-label={`${progress.actionLabel}进度`} className="h-1.5" />
        )}
      </CardContent>
    </Card>
  )
}
