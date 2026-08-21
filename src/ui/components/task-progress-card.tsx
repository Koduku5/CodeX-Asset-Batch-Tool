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

export function TaskProgressCard({ action, task, compact = false, progress }: {
  action?: ReactNode
  task: JsonRecord | null
  compact?: boolean
  progress?: ReturnType<typeof deriveTaskProgress>
}) {
  if (!task) return null
  const resolvedProgress = progress ?? deriveTaskProgress(task)
  const percentage = resolvedProgress.done !== null && resolvedProgress.total
    ? Math.round((resolvedProgress.done / resolvedProgress.total) * 100)
    : null

  return (
    <Card className={compact ? "border-primary/25 bg-primary/5 shadow-none" : "border-primary/25 bg-primary/5 shadow-panel"}>
      <CardContent className={compact ? "space-y-2 px-3 py-2.5" : "space-y-3 px-3 py-3"}>
        <div className="flex min-w-0 items-start gap-2">
          <span className="mt-0.5 shrink-0">{iconForStatus(resolvedProgress.status)}</span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <p className="truncate text-xs font-semibold">{resolvedProgress.actionLabel}</p>
              <Badge variant={resolvedProgress.status === "failed" ? "destructive" : resolvedProgress.status === "succeeded" ? "success" : resolvedProgress.status === "paused" ? "warning" : "info"}>
                {resolvedProgress.phase}
              </Badge>
              {percentage !== null && <span className="text-[11px] tabular-nums text-muted-foreground">{resolvedProgress.done}/{resolvedProgress.total} · {percentage}%</span>}
            </div>
            <p className="mt-1 truncate text-[11px] text-muted-foreground" aria-live="polite">{resolvedProgress.message}</p>
          </div>
          {action && <div className="shrink-0">{action}</div>}
        </div>
        {(resolvedProgress.isActive || percentage !== null) && (
          <Progress value={percentage} aria-label={`${resolvedProgress.actionLabel}进度`} className="h-1.5" />
        )}
      </CardContent>
    </Card>
  )
}
