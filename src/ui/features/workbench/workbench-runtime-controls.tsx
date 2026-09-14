import * as React from "react"
import { LoaderCircle } from "lucide-react"
import { AnimatePresence } from "motion/react"
import * as m from "motion/react-m"

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Label } from "@/components/ui/label"
import {
  CODEX_CONCURRENCY_OPTIONS,
  CODEX_MODEL_OPTIONS,
  CODEX_REASONING_OPTIONS,
} from "@/features/workbench/workbench-constants"
import type { JsonRecord } from "@/lib/app-types"
import { cn } from "@/lib/utils"

const MIN_CONCURRENCY = CODEX_CONCURRENCY_OPTIONS[0]
const MAX_CONCURRENCY = CODEX_CONCURRENCY_OPTIONS.at(-1) ?? 12

const clampConcurrency = (value: number) => Math.max(MIN_CONCURRENCY, Math.min(MAX_CONCURRENCY, Math.round(value)))

function ConcurrencyDial({
  disabled,
  onCommit,
  saving,
  value,
}: {
  disabled: boolean
  onCommit: (value: number) => void
  saving: boolean
  value: number
}) {
  const [displayValue, setDisplayValue] = React.useState(() => clampConcurrency(value))
  const drag = React.useRef<{ pointerId: number; startY: number; startValue: number } | null>(null)
  const wheelCommitTimer = React.useRef<number | null>(null)
  const latestValue = React.useRef(displayValue)
  latestValue.current = displayValue

  React.useEffect(() => setDisplayValue(clampConcurrency(value)), [value])
  React.useEffect(() => () => {
    if (wheelCommitTimer.current !== null) window.clearTimeout(wheelCommitTimer.current)
  }, [])

  const change = React.useCallback((next: number, commit = false) => {
    const normalized = clampConcurrency(next)
    latestValue.current = normalized
    setDisplayValue(normalized)
    if (commit && normalized !== value) onCommit(normalized)
  }, [onCommit, value])

  return (
    <span className="command-wheel-combo">
      <button
        type="button"
        className={cn("command-concurrency", drag.current && "is-dragging")}
        disabled={disabled}
        aria-label={`处理速度 ${displayValue} 路；可滚轮、方向键或按住上下拖动调整`}
        aria-valuemin={MIN_CONCURRENCY}
        aria-valuemax={MAX_CONCURRENCY}
        aria-valuenow={displayValue}
        role="spinbutton"
      onWheel={(event) => {
        if (disabled || event.deltaY === 0) return
        event.preventDefault()
        change(latestValue.current + (event.deltaY < 0 ? 1 : -1))
        if (wheelCommitTimer.current !== null) window.clearTimeout(wheelCommitTimer.current)
        wheelCommitTimer.current = window.setTimeout(() => {
          if (latestValue.current !== value) onCommit(latestValue.current)
        }, 160)
      }}
      onKeyDown={(event) => {
        const next = event.key === "ArrowUp" || event.key === "ArrowRight"
          ? displayValue + 1
          : event.key === "ArrowDown" || event.key === "ArrowLeft"
            ? displayValue - 1
            : event.key === "Home" ? MIN_CONCURRENCY
              : event.key === "End" ? MAX_CONCURRENCY : null
        if (next === null) return
        event.preventDefault()
        change(next, true)
      }}
      onPointerDown={(event) => {
        if (disabled || event.button !== 0) return
        event.preventDefault()
        drag.current = { pointerId: event.pointerId, startY: event.clientY, startValue: displayValue }
        event.currentTarget.setPointerCapture(event.pointerId)
      }}
      onPointerMove={(event) => {
        if (!drag.current || drag.current.pointerId !== event.pointerId) return
        const steps = Math.trunc((drag.current.startY - event.clientY) / 18)
        change(drag.current.startValue + steps)
      }}
      onPointerUp={(event) => {
        if (!drag.current || drag.current.pointerId !== event.pointerId) return
        if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
        drag.current = null
        if (latestValue.current !== value) onCommit(latestValue.current)
      }}
      onPointerCancel={(event) => {
        if (!drag.current || drag.current.pointerId !== event.pointerId) return
        drag.current = null
        setDisplayValue(clampConcurrency(value))
      }}
      onLostPointerCapture={() => { drag.current = null }}
      onBlur={(event) => {
        if (drag.current && event.currentTarget.hasPointerCapture(drag.current.pointerId)) {
          event.currentTarget.releasePointerCapture(drag.current.pointerId)
        }
        drag.current = null
        if (latestValue.current !== value) onCommit(latestValue.current)
      }}
      >
      <span className="command-wheel-digit">
        <AnimatePresence initial={false} mode="wait">
          <m.strong
            key={displayValue}
            initial={{ opacity: 0, y: displayValue > value ? 10 : -10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: displayValue > value ? -10 : 10 }}
            transition={{ duration: 0.15, ease: "easeOut" }}
            className="absolute tabular-nums"
          >
            {displayValue}
          </m.strong>
        </AnimatePresence>
      </span>
      {saving && <LoaderCircle className="size-3 animate-spin" />}
      <span className="command-wheel-label">路</span>
      </button>
    </span>
  )
}

export function WorkbenchRuntimeControls({
  className,
  connected,
  locked,
  runtimeConfig,
  saving,
  updateRuntimeConfig,
}: {
  className?: string
  connected: boolean
  locked: boolean
  runtimeConfig: JsonRecord | null
  saving: boolean
  updateRuntimeConfig: (next: { model: string; reasoningEffort: string; analysisConcurrency: number }) => void
}) {
  const selectedModel = String(runtimeConfig?.model ?? CODEX_MODEL_OPTIONS[0].value)
  const selectedReasoning = String(runtimeConfig?.reasoningEffort ?? "medium")
  const selectedConcurrency = clampConcurrency(Number(runtimeConfig?.analysisConcurrency ?? 3))
  const modelOptions = CODEX_MODEL_OPTIONS.some((option) => option.value === selectedModel)
    ? CODEX_MODEL_OPTIONS
    : [{ value: selectedModel, label: selectedModel }, ...CODEX_MODEL_OPTIONS]
  const disabled = !runtimeConfig || locked || saving

  return (
    <section className={cn("command-runtime", className)} aria-label="思考等级与处理速度">
      <span className="sr-only">{connected ? "Codex App Server 已连接" : "Codex App Server 未连接"}</span>
      <div className="generation-config-field generation-thinking-field">
        <Label>思考等级</Label>
        <div className="generation-thinking-controls">
        <Select
          value={selectedModel}
          onValueChange={(model) => updateRuntimeConfig({ model, reasoningEffort: selectedReasoning, analysisConcurrency: selectedConcurrency })}
          disabled={disabled}
        >
          <SelectTrigger className="w-full" aria-label="选择 Codex 模型"><SelectValue /></SelectTrigger>
          <SelectContent className="command-runtime-menu" side="top" sideOffset={8} align="start">
            {modelOptions.map((option) => <SelectItem className="command-runtime-menu-item" key={option.value} value={option.value}>{option.label}</SelectItem>)}
          </SelectContent>
        </Select>
        <Select
          value={selectedReasoning}
          onValueChange={(reasoningEffort) => updateRuntimeConfig({ model: selectedModel, reasoningEffort, analysisConcurrency: selectedConcurrency })}
          disabled={disabled}
        >
          <SelectTrigger className="w-full" aria-label="选择 Codex 思考等级"><span className="min-w-0 truncate">{selectedReasoning}</span></SelectTrigger>
          <SelectContent className="command-runtime-menu" side="top" sideOffset={8} align="start">
            {CODEX_REASONING_OPTIONS.map((option) => <SelectItem className="command-runtime-menu-item" key={option.value} value={option.value}
              disabled={selectedModel === "gpt-6-astra" && option.value === "minimal"}>{option.label}</SelectItem>)}
          </SelectContent>
        </Select>
        </div>
      </div>
      <div className="generation-config-field generation-speed-field">
        <Label title="逐集推进；每集最多四组分类任务，受资源上限约束">处理速度</Label>
        <ConcurrencyDial
            disabled={disabled}
            saving={saving}
            value={selectedConcurrency}
            onCommit={(analysisConcurrency) => updateRuntimeConfig({ model: selectedModel, reasoningEffort: selectedReasoning, analysisConcurrency })}
          />
      </div>
      {saving && <span className="sr-only" aria-live="polite">正在保存运行配置</span>}
    </section>
  )
}
