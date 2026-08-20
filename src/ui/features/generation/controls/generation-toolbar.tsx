import { Pause, RefreshCw, Square } from "lucide-react"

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

type CommandState = {
  cancelDisabled: boolean
  handoffPending: boolean
  pauseDisabled: boolean
  recoverOrphaned: boolean
  showQueueControls: boolean
}

export function GenerationToolbar({ backend, builtinConcurrency, commandState, generationLimit, handoff, onBackendChange, onBuiltinConcurrencyChange, onCancelImagegen, onGenerationLimitChange, onPauseImagegen, onRetryImagegen, onStyleChange, style }: {
  backend: string
  builtinConcurrency: string
  commandState: CommandState
  generationLimit: string
  handoff: JsonRecord | null
  onBackendChange: (value: string) => void
  onBuiltinConcurrencyChange: (value: string) => void
  onCancelImagegen: () => void
  onGenerationLimitChange: (value: string) => void
  onPauseImagegen: () => void
  onRetryImagegen: () => void
  onStyleChange: (value: string) => void
  style: string
}) {
  const customLimit = !["0", "5", "10"].includes(generationLimit)
  return <Card>
    <CardContent className="space-y-3 p-3">
      <div className="flex min-w-0 flex-wrap items-center gap-x-8 gap-y-2">
        <div className="flex items-center gap-2"><Label className="shrink-0 whitespace-nowrap">制作风格</Label><Select value={style} onValueChange={onStyleChange}><SelectTrigger className="w-28" aria-label="制作风格"><SelectValue /></SelectTrigger><SelectContent>{STYLES.map((item) => <SelectItem key={item.id} value={item.id}>{item.label}</SelectItem>)}</SelectContent></Select></div>
        {backend === "builtin" && <div className="flex items-center gap-2"><Label className="shrink-0 whitespace-nowrap">出图限制数量</Label><Select value={customLimit ? "custom" : generationLimit} onValueChange={(value) => onGenerationLimitChange(value === "custom" ? "1" : value)}><SelectTrigger className="w-32" aria-label="出图限制数量"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="5">最多 5 张</SelectItem><SelectItem value="10">最多 10 张</SelectItem><SelectItem value="0">全部资产</SelectItem><SelectItem value="custom">自定义数量</SelectItem></SelectContent></Select>{customLimit && <Input type="number" inputMode="numeric" min="1" max="100000" step="1" value={generationLimit} onChange={(event) => onGenerationLimitChange(event.target.value)} className="w-24" aria-label="自定义出图数量" placeholder="1–100000" />}</div>}
        {backend === "builtin" && <div className="flex items-center gap-2"><Label className="shrink-0 whitespace-nowrap">并发会话</Label><Select value={builtinConcurrency} onValueChange={onBuiltinConcurrencyChange}><SelectTrigger className="w-24" aria-label="内置 ImageGen 并发会话"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="1">1 路</SelectItem><SelectItem value="2">2 路</SelectItem><SelectItem value="3">3 路</SelectItem><SelectItem value="4">4 路</SelectItem></SelectContent></Select></div>}
        <GenerationBackendSelector backend={backend} onBackendChange={onBackendChange} />
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2 rounded-md border bg-muted/20 px-3 py-2 text-xs">
        <span className="font-medium">队列状态</span>
        <StatusDot state={handoff?.status === "active" ? "active" : handoff?.status === "ready" ? "complete" : "waiting"} />
        <span className="min-w-0 flex-1 whitespace-normal text-muted-foreground">{handoff?.message ?? "等待批次配置与队列"}</span>
        <Badge variant="outline" className="shrink-0">{formatCount(handoff?.counts?.pending)} 待处理</Badge>
      </div>
      {commandState.showQueueControls && <div className="flex flex-wrap items-center justify-end gap-2" aria-label="内置出图队列控制">
        {commandState.handoffPending && <Button variant="default" size="sm" onClick={onRetryImagegen} disabled={commandState.cancelDisabled}><RefreshCw />重新尝试接管</Button>}
        {!commandState.recoverOrphaned && !commandState.handoffPending && <Button variant="outline" size="sm" onClick={onPauseImagegen} disabled={commandState.pauseDisabled}><Pause />暂停出图</Button>}
        <Button variant="destructive" size="sm" onClick={onCancelImagegen} disabled={commandState.cancelDisabled}><Square />{commandState.recoverOrphaned ? "回收卡住会话" : "取消本次派发"}</Button>
      </div>}
    </CardContent>
  </Card>
}
