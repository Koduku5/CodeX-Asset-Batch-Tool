import * as React from "react"
import { Check, LoaderCircle, Timer } from "lucide-react"

import { STATE_LABELS } from "@/features/workbench/workbench-constants"
import { StatusDot } from "@/features/workbench/workbench-primitives"
import { WorkbenchStageContextMenu } from "@/features/workbench/workbench-stage-context-menu"
import { formatDuration } from "@/features/workbench/workbench-utils"
import { type JsonRecord } from "@/features/workbench/workbench-types"
import { cn } from "@/lib/utils"

type WorkbenchStageCardProps = {
  activeProjectAvailable: boolean
  activePipelineStageId: string | null | undefined
  activeStageElapsedSeconds: number | null
  completedElapsedSeconds: number | null
  interactionDisabled: boolean
  onActivate: (stage: JsonRecord) => void
  onRegisterExternalWorkbook: () => void
  pipelineActuallyRunning: boolean
  stage: JsonRecord
}

/** A semantic button card with the Excel-only context action kept keyboard reachable. */
export function WorkbenchStageCard({
  activeProjectAvailable,
  activePipelineStageId,
  activeStageElapsedSeconds,
  completedElapsedSeconds,
  interactionDisabled,
  onActivate,
  onRegisterExternalWorkbook,
  pipelineActuallyRunning,
  stage,
}: WorkbenchStageCardProps) {
  const buttonRef = React.useRef<HTMLButtonElement>(null)
  const [contextPoint, setContextPoint] = React.useState<Readonly<{ x: number; y: number }> | null>(null)
  const isExcel = stage.id === "excel"
  const isRunning = stage.id === activePipelineStageId
    && stage.state === "active"
    && pipelineActuallyRunning
  const displayedElapsedSeconds = isRunning
    ? activeStageElapsedSeconds ?? 0
    : stage.state === "complete" ? completedElapsedSeconds : null
  const openContext = (x: number, y: number) => {
    if (isExcel && activeProjectAvailable && !interactionDisabled) setContextPoint({ x, y })
  }

  return (
    <div className="relative min-w-0">
      <button
        ref={buttonRef}
        type="button"
        disabled={!activeProjectAvailable}
        aria-disabled={interactionDisabled || undefined}
        onClick={() => {
          setContextPoint(null)
          if (interactionDisabled) return
          onActivate(stage)
        }}
        onContextMenu={(event) => {
          if (!isExcel) return
          event.preventDefault()
          openContext(event.clientX, event.clientY)
        }}
        onKeyDown={(event) => {
          if (!isExcel) return
          if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
            event.preventDefault()
            const bounds = event.currentTarget.getBoundingClientRect()
            openContext(bounds.left, bounds.bottom + 4)
          }
          if (event.key === "Escape") setContextPoint(null)
        }}
        aria-haspopup={isExcel ? "menu" : undefined}
        aria-expanded={isExcel ? Boolean(contextPoint) : undefined}
        className={cn(
          "flex min-h-[84px] w-full min-w-0 flex-col rounded-xl border bg-muted/20 px-3 py-3 text-left transition-[border-color,background-color,box-shadow] duration-300 hover:border-primary/55 hover:bg-primary/5 focus-visible:ring-[3px] focus-visible:ring-ring/25 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-55",
          interactionDisabled && "cursor-wait",
          stage.state === "active" && "border-info/55 bg-info/8 shadow-sm",
          stage.state === "complete" && "border-success/60 bg-success/8",
          stage.state === "registered" && "border-primary/55 bg-primary/8",
          stage.state === "skipped" && "border-border/70 bg-muted/40",
        )}
      >
        <span className="flex min-w-0 items-center gap-2 text-xs font-semibold leading-5 text-foreground">
          {isRunning
            ? <LoaderCircle className="stage-running-spinner size-4 shrink-0 text-info" aria-label="运行中" />
            : <StatusDot state={String(stage.state ?? "")} />}
          <span className="min-w-0 truncate">{String(stage.label ?? "阶段")}</span>
        </span>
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
          {stage.state === "complete" && (
            <span className="grid size-4.5 shrink-0 place-items-center rounded-full border border-success/70 text-success" aria-label="此阶段已完成">
              <Check className="size-2.5" strokeWidth={2} aria-hidden="true" />
            </span>
          )}
        </span>
      </button>
      {isExcel && (
        <WorkbenchStageContextMenu
          anchorRef={buttonRef}
          point={contextPoint}
          onClose={() => setContextPoint(null)}
          onRegisterExternalWorkbook={onRegisterExternalWorkbook}
        />
      )}
    </div>
  )
}
