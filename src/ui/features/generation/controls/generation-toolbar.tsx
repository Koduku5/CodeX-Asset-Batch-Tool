import * as React from "react"
import { AlertTriangle, Pause } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { StatusDot } from "@/components/ui/feature-primitives"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { STYLES } from "@/lib/asset-catalog"
import type { JsonRecord } from "@/lib/app-types"
import { GenerationBackendSelector } from "@/features/generation/backends/generation-backend-selector"
import { deriveGenerationSafeDrainPresentation } from "@/services/generation-safe-drain-presentation.mjs"

const formatCount = (value: unknown) => Number.isInteger(value) ? Number(value).toLocaleString("zh-CN") : "—"
const formatRetryTime = (value: unknown) => {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return ""
  return new Date(value).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" })
}

type CommandState = {
  pauseDisabled: boolean
  showPause: boolean
}

export function GenerationToolbar({ backend, builtinConcurrency, commandState, generationLimit, onBackendChange, onBuiltinConcurrencyChange, onGenerationLimitChange, onPauseTask, onStyleChange, runStatus, runtimeControls, style }: {
  backend: string
  builtinConcurrency: string
  commandState: CommandState
  generationLimit: string
  onBackendChange: (value: string) => void
  onBuiltinConcurrencyChange: (value: string) => void
  onGenerationLimitChange: (value: string) => void
  onPauseTask: () => void
  onStyleChange: (value: string) => void
  runStatus: JsonRecord | null
  runtimeControls?: React.ReactNode
  style: string
}) {
  const customLimit = !["0", "5", "10"].includes(generationLimit)
  const phase = String(runStatus?.phase ?? "idle")
  const draining = phase === "cancelling" || phase === "cancelling_rebuild"
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    if (!draining) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1_000)
    return () => window.clearInterval(timer)
  }, [draining])
  const safeDrain = deriveGenerationSafeDrainPresentation(runStatus, { now })
  const dotState = phase === "completed"
    ? "complete"
    : phase === "attention-required" || runStatus?.state === "failed"
      ? "error"
    : ["classifying", "queue-ready", "dispatching", "generating", "recovering", "recovering-output", "pausing", "cancelling", "cancelling_rebuild"].includes(phase)
      ? "active" : "waiting"
  const nextRetryTime = formatRetryTime(runStatus?.retry?.nextRetryAt)
  const lastError = typeof runStatus?.retry?.lastError === "string" ? runStatus.retry.lastError : ""
  const statusDetails = safeDrain
    ? [safeDrain.headline, ...safeDrain.details, lastError].filter(Boolean)
    : [
        String(runStatus?.message ?? "等待保存配置并开始任务"),
        Number(runStatus?.retry?.attempt ?? 0) > 0 ? `自动恢复 ${formatCount(runStatus?.retry?.attempt)} 次` : "",
        nextRetryTime ? `下次重试 ${nextRetryTime}` : "",
        lastError,
      ].filter(Boolean)
  const statusTitle = statusDetails.join(" · ")
  return <Card className="generation-dock-config-card">
    <CardContent className="generation-dock-config-content">
      <div className="flex min-w-0 items-center justify-between gap-3">
        <div>
          <p className="text-[10px] font-semibold tracking-[0.16em] text-muted-foreground">GENERATION</p>
          <h3 className="mt-1 text-sm font-semibold">生成配置</h3>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="sm" className="h-8 gap-2 px-2" aria-label={`任务状态：${statusTitle}`}>
                <StatusDot state={dotState} />
                <Badge variant="outline" className="text-white">{formatCount(runStatus?.counts?.pending)} 待处理</Badge>
                {lastError && <AlertTriangle className="size-3.5 text-destructive" aria-hidden="true" />}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top" className="grid max-w-80 gap-1.5 px-3 py-2">
              <strong className="text-[11px]">任务状态</strong>
              {statusDetails.map((detail, index) => <span key={`${index}-${detail}`} className={index === statusDetails.length - 1 && lastError === detail ? "text-destructive-foreground" : undefined}>{detail}</span>)}
            </TooltipContent>
          </Tooltip>
          {commandState.showPause && <Button variant="outline" size="icon-sm" onClick={onPauseTask} disabled={commandState.pauseDisabled} aria-label="暂停任务"><Pause /></Button>}
          <span className="sr-only" role="status" aria-live="polite">{statusTitle}</span>
        </div>
      </div>
      {safeDrain && <div role="status" aria-live="polite" className="mt-3 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-xs">
        <strong className="font-semibold">{safeDrain.headline}</strong>
        <div className="mt-1 grid gap-0.5 text-muted-foreground">
          {safeDrain.details.map((detail) => <span key={detail}>{detail}</span>)}
        </div>
      </div>}
      <div className="generation-config-list">
        <div className="generation-config-field"><Label>制作风格</Label><Select value={style} onValueChange={onStyleChange}><SelectTrigger className="w-full" aria-label="制作风格"><SelectValue /></SelectTrigger><SelectContent tone="command-dark">{STYLES.map((item) => <SelectItem key={item.id} value={item.id}>{item.label}</SelectItem>)}</SelectContent></Select></div>
        <GenerationBackendSelector backend={backend} onBackendChange={onBackendChange} stacked />
        {backend === "builtin" && <div className="generation-config-field"><Label>出图限制</Label><div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] gap-2"><Select value={customLimit ? "custom" : generationLimit} onValueChange={(value) => onGenerationLimitChange(value === "custom" ? "1" : value)}><SelectTrigger className="w-full" aria-label="出图限制数量"><SelectValue /></SelectTrigger><SelectContent tone="command-dark"><SelectItem value="5">最多 5 张</SelectItem><SelectItem value="10">最多 10 张</SelectItem><SelectItem value="0">全部资产</SelectItem><SelectItem value="custom">自定义数量</SelectItem></SelectContent></Select>{customLimit && <Input type="number" inputMode="numeric" min="1" max="100000" step="1" value={generationLimit} onChange={(event) => onGenerationLimitChange(event.target.value)} className="w-20" aria-label="自定义出图数量" placeholder="数量" />}</div></div>}
        {runtimeControls && <div className="generation-config-divider" aria-hidden="true" />}
        {runtimeControls}
        {backend === "builtin" && <div className="generation-config-field"><Label>出图窗口</Label><Select value={builtinConcurrency} onValueChange={onBuiltinConcurrencyChange}><SelectTrigger className="w-full" aria-label="内置 ImageGen 出图窗口"><SelectValue /></SelectTrigger><SelectContent tone="command-dark"><SelectItem value="1">1 个窗口</SelectItem><SelectItem value="2">2 个窗口</SelectItem><SelectItem value="3">3 个窗口</SelectItem><SelectItem value="4">4 个窗口</SelectItem></SelectContent></Select></div>}
      </div>
    </CardContent>
  </Card>
}
