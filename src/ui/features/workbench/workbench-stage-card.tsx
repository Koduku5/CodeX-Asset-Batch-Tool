import * as React from "react"
import { Check, Timer } from "lucide-react"

import { IntersectingRings } from "@/components/ui/intersecting-rings"
import { STATE_LABELS } from "@/features/workbench/workbench-constants"
import { StatusDot } from "@/features/workbench/workbench-primitives"
import { upstreamPipelineStageIsDisabled } from "@/features/workbench/upstream-pipeline-gate.mjs"
import { formatDuration } from "@/features/workbench/workbench-utils"
import { type JsonRecord } from "@/features/workbench/workbench-types"
import { cn } from "@/lib/utils"

type WorkbenchStageCardProps = {
  index: number
  activeProjectAvailable: boolean
  activePipelineStageId: string | null | undefined
  activeStageElapsedSeconds: number | null
  completedElapsedSeconds: number | null
  interactionDisabled: boolean
  onActivate: (stage: JsonRecord) => void
  pipelineActuallyRunning: boolean
  stage: JsonRecord
}

/** A semantic stage button that preserves the existing pipeline activation behavior. */
export function WorkbenchStageCard({
  index,
  activeProjectAvailable,
  activePipelineStageId,
  activeStageElapsedSeconds,
  completedElapsedSeconds,
  interactionDisabled,
  onActivate,
  pipelineActuallyRunning,
  stage,
}: WorkbenchStageCardProps) {
  const isExcel = stage.id === "excel"
  const experimentalDisabled = upstreamPipelineStageIsDisabled(stage)
  const isRunning = stage.id === activePipelineStageId
    && stage.state === "active"
    && pipelineActuallyRunning
  const displayedElapsedSeconds = isRunning
    ? activeStageElapsedSeconds ?? 0
    : stage.state === "complete" ? completedElapsedSeconds : null
  const isSettled = stage.state === "complete"
    || stage.state === "registered"
    || stage.state === "skipped"
  return (
    <div className="relative min-w-0 overflow-visible">
      <button
        type="button"
        disabled={!activeProjectAvailable || experimentalDisabled}
        aria-disabled={interactionDisabled || experimentalDisabled || undefined}
        onClick={() => {
          if (interactionDisabled || experimentalDisabled) return
          onActivate(stage)
        }}
        className={cn(
          "command-stage-card flex min-h-[108px] w-full min-w-0 flex-col rounded-xl border bg-muted/20 px-3 py-3 text-left focus-visible:ring-[3px] focus-visible:ring-ring/25 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-55",
          isExcel && "is-excel",
          interactionDisabled && !experimentalDisabled && "cursor-wait",
          experimentalDisabled && "border-warning/30 bg-warning/5",
          stage.state === "active" && "border-foreground/45 bg-foreground/7 shadow-sm",
          stage.state === "complete" && "border-foreground/30 bg-foreground/5",
          stage.state === "registered" && "border-foreground/35 bg-foreground/6",
          stage.state === "skipped" && "border-border/70 bg-muted/40",
        )}
      >
        <span className="command-stage-top flex min-w-0 items-center justify-between gap-2 text-xs font-semibold leading-5 text-foreground">
          <span className="command-stage-index">{String(index + 1).padStart(2, "0")}</span>
          {isRunning
            ? <IntersectingRings theme="dark" label={`${String(stage.label ?? "阶段")}运行中`} />
            : isSettled
              ? <Check className="command-stage-check size-3.5 shrink-0" strokeWidth={1.8} aria-label="此阶段已完成" />
              : <StatusDot state={String(stage.state ?? "")} />}
        </span>
        <strong className="mt-3 min-w-0 truncate text-xs font-medium">{String(stage.label ?? "阶段")}</strong>
        {experimentalDisabled && (
          <span className="mt-1 truncate text-[10px] font-medium text-warning">
            实验功能 · 1.3.0 暂未开放
          </span>
        )}
        <span className="mt-auto flex min-w-0 items-center gap-2 text-[11px] leading-none text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">{STATE_LABELS[String(stage.state ?? "")] ?? "未开始"}</span>
          {displayedElapsedSeconds !== null && (
            <span
              className={cn("flex shrink-0 items-center gap-1 font-medium tabular-nums", isRunning ? "text-info" : "text-muted-foreground")}
              aria-label={`${String(stage.label ?? "阶段")}${isRunning ? "已运行" : "用时"} ${formatDuration(displayedElapsedSeconds)}`}
            >
              <Timer className="size-3 shrink-0" strokeWidth={1.75} aria-hidden="true" />
              {formatDuration(displayedElapsedSeconds)}
            </span>
          )}
        </span>
      </button>
    </div>
  )
}
