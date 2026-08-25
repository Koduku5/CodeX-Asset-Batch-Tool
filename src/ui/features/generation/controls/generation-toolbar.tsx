import { Pause } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { StatusDot } from "@/components/ui/feature-primitives"
import { STYLES } from "@/lib/asset-catalog"
import type { JsonRecord } from "@/lib/app-types"
import { GenerationBackendSelector } from "@/features/generation/backends/generation-backend-selector"

const formatCount = (value: unknown) => Number.isInteger(value) ? Number(value).toLocaleString("zh-CN") : "—"
const formatRetryTime = (value: unknown) => {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return ""
  return new Date(value).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" })
}

type CommandState = {
  pauseDisabled: boolean
  showPause: boolean
}

export function GenerationToolbar({ backend, builtinConcurrency, commandState, generationLimit, onBackendChange, onBuiltinConcurrencyChange, onGenerationLimitChange, onPauseTask, onStyleChange, runStatus, style }: {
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
  style: string
}) {
  const customLimit = !["0", "5", "10"].includes(generationLimit)
  const phase = String(runStatus?.phase ?? "idle")
  const dotState = phase === "completed"
    ? "complete"
    : ["classifying", "queue-ready", "dispatching", "generating", "recovering", "recovering-output", "pausing", "cancelling"].includes(phase)
      ? "active" : "waiting"
  const nextRetryTime = formatRetryTime(runStatus?.retry?.nextRetryAt)
  const lastError = typeof runStatus?.retry?.lastError === "string" ? runStatus.retry.lastError : ""
  const cancellationDeadline = typeof runStatus?.cancellation?.deadlineAt === "string"
    ? Date.parse(runStatus.cancellation.deadlineAt) : Number.NaN
  const cancellationSeconds = phase === "cancelling" && Number.isFinite(cancellationDeadline)
    ? Math.max(0, Math.ceil((cancellationDeadline - Date.now()) / 1000)) : null
  const cancellationCountdown = cancellationSeconds === null ? null
    : `${String(Math.floor(cancellationSeconds / 60)).padStart(2, "0")}:${String(cancellationSeconds % 60).padStart(2, "0")}`
  return <Card>
    <CardContent className="space-y-3 p-3">
      <div className="flex min-w-0 flex-wrap items-center gap-x-8 gap-y-2">
        <div className="flex items-center gap-2"><Label className="shrink-0 whitespace-nowrap">制作风格</Label><Select value={style} onValueChange={onStyleChange}><SelectTrigger className="w-28" aria-label="制作风格"><SelectValue /></SelectTrigger><SelectContent>{STYLES.map((item) => <SelectItem key={item.id} value={item.id}>{item.label}</SelectItem>)}</SelectContent></Select></div>
        {backend === "builtin" && <div className="flex items-center gap-2"><Label className="shrink-0 whitespace-nowrap">出图限制数量</Label><Select value={customLimit ? "custom" : generationLimit} onValueChange={(value) => onGenerationLimitChange(value === "custom" ? "1" : value)}><SelectTrigger className="w-32" aria-label="出图限制数量"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="5">最多 5 张</SelectItem><SelectItem value="10">最多 10 张</SelectItem><SelectItem value="0">全部资产</SelectItem><SelectItem value="custom">自定义数量</SelectItem></SelectContent></Select>{customLimit && <Input type="number" inputMode="numeric" min="1" max="100000" step="1" value={generationLimit} onChange={(event) => onGenerationLimitChange(event.target.value)} className="w-24" aria-label="自定义出图数量" placeholder="1–100000" />}</div>}
        {backend === "builtin" && <div className="flex items-center gap-2"><Label className="shrink-0 whitespace-nowrap">并发会话</Label><Select value={builtinConcurrency} onValueChange={onBuiltinConcurrencyChange}><SelectTrigger className="w-24" aria-label="内置 ImageGen 并发会话"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="1">1 路</SelectItem><SelectItem value="2">2 路</SelectItem><SelectItem value="3">3 路</SelectItem><SelectItem value="4">4 路</SelectItem></SelectContent></Select></div>}
        <GenerationBackendSelector backend={backend} onBackendChange={onBackendChange} />
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2 rounded-md border bg-muted/20 px-3 py-2 text-xs">
        <span className="font-medium">任务状态</span>
        <StatusDot state={dotState} />
        <span className="min-w-0 flex-1 whitespace-normal text-muted-foreground">{runStatus?.message ?? "等待保存配置并开始任务"}</span>
        <Badge variant="outline" className="shrink-0">{formatCount(runStatus?.counts?.pending)} 待处理</Badge>
        {Number(runStatus?.retry?.attempt ?? 0) > 0 && <Badge variant="secondary">自动恢复 {formatCount(runStatus?.retry?.attempt)} 次</Badge>}
        {cancellationCountdown !== null && <Badge variant="secondary">安全收尾 {cancellationCountdown}</Badge>}
        {phase === "cancelling" && Number(runStatus?.cancellation?.recovered ?? 0) > 0 && <Badge variant="outline">已保存 {formatCount(runStatus?.cancellation?.recovered)} 张</Badge>}
        {nextRetryTime && <Badge variant="outline">下次重试 {nextRetryTime}</Badge>}
        {lastError && <span className="max-w-80 truncate text-destructive" title={lastError}>{lastError}</span>}
        {commandState.showPause && <Button variant="outline" size="sm" onClick={onPauseTask} disabled={commandState.pauseDisabled}><Pause />暂停任务</Button>}
      </div>
    </CardContent>
  </Card>
}
