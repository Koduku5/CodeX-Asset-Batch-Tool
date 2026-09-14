import * as React from "react"
import { Activity, ChevronDown, ChevronUp, Clock3, Copy, Gauge, X } from "lucide-react"

import type { JsonRecord } from "@/lib/app-types"
import { cn } from "@/lib/utils"

type TurnStatus = "prepared" | "dispatched" | "running" | "completed" | "failed" | "outcome_unknown"

type TurnRow = {
  key: string
  episode: number
  category: string
  status: TurnStatus | string
  threadId: string | null
  turnId: string | null
  startedAt: string | null
  completedAt: string | null
  queueMs: number | null
  inputBytes: number | null
  directoryInputBytes: number | null
  outputChars: number
  inputTokens: number | null
  outputTokens: number | null
  reasoningTokens: number | null
  cachedInputTokens: number | null
}

const CATEGORY_LABELS: Record<string, string> = {
  people: "人物与群演",
  characters: "角色",
  extras: "群演",
  scenes: "场景",
  props: "道具",
  scene_props: "场景与道具",
  creatures: "生物",
  narrative: "剧情事件",
  review: "交叉查漏",
}

const asRecord = (value: unknown): JsonRecord | null => (
  value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : null
)

const integer = (value: unknown): number | null => Number.isFinite(Number(value)) ? Number(value) : null

const usageValue = (usage: JsonRecord | null, names: string[]): number | null => {
  if (!usage) return null
  // App Server publishes the current turn under `last` and the aggregate
  // under `total`; accept both so live and settled rows use the same display.
  const sources = [asRecord(usage.last), asRecord(usage.total), usage].filter(Boolean) as JsonRecord[]
  for (const source of sources) for (const name of names) {
    const value = integer(source[name])
    if (value !== null) return value
  }
  return null
}

const asIso = (value: unknown): string | null => {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return null
  return value
}

const rowsFromStatus = (status: JsonRecord | null): TurnRow[] => {
  const episodes = Array.isArray(status?.episodeExtractions) ? status.episodeExtractions : []
  const rows: TurnRow[] = []
  for (const episodeValue of episodes) {
    const episode = asRecord(episodeValue)
    const episodeIndex = integer(episode?.episodeIndex)
    if (episodeIndex === null) continue
    const session = asRecord(episode?.session)
    const requests = asRecord(session?.requests)
    if (!requests) continue
    for (const [key, value] of Object.entries(requests)) {
      const request = asRecord(value)
      if (!request) continue
      const progress = asRecord(request.progress)
      const usage = asRecord(request.usage) ?? asRecord(progress?.observedUsage)
      const category = key.includes(":") ? key.slice(0, key.indexOf(":")) : key
      rows.push({
        key: `${episodeIndex}:${key}:${String(request.attempt ?? "")}`,
        episode: episodeIndex,
        category,
        status: String(request.status ?? "prepared"),
        threadId: typeof request.threadId === "string" ? request.threadId : null,
        turnId: typeof request.turnId === "string" ? request.turnId : null,
        startedAt: asIso(request.dispatchedAt) ?? asIso(request.preparedAt),
        completedAt: asIso(request.completedAt) ?? asIso(request.progress?.observedAt),
        queueMs: integer(request.queueMs),
        inputBytes: integer(request.inputBytes),
        directoryInputBytes: integer(request.directoryInputBytes),
        outputChars: integer(progress?.observedOutputChars) ?? 0,
        inputTokens: usageValue(usage, ["inputTokens", "input_tokens"]),
        outputTokens: usageValue(usage, ["outputTokens", "output_tokens"]),
        reasoningTokens: usageValue(usage, ["reasoningOutputTokens", "reasoningTokens", "reasoning_output_tokens"]),
        cachedInputTokens: usageValue(usage, ["cachedInputTokens", "cached_input_tokens"]),
      })
    }
  }
  return rows.sort((left, right) => {
    const leftTime = Date.parse(left.startedAt ?? "") || 0
    const rightTime = Date.parse(right.startedAt ?? "") || 0
    return rightTime - leftTime || right.episode - left.episode || right.key.localeCompare(left.key)
  })
}

const formatInteger = (value: number | null): string => value === null ? "—" : value.toLocaleString("zh-CN")
const formatBytes = (value: number | null): string => value === null ? "—" : value < 1024 ? `${value} B` : `${(value / 1024).toFixed(1)} KB`
const formatDuration = (value: number): string => {
  const seconds = Math.max(0, value) / 1000
  return seconds < 60 ? `${seconds.toFixed(1)} 秒` : `${Math.floor(seconds / 60)}分 ${(seconds % 60).toFixed(1)} 秒`
}

const statusLabel = (value: string): string => ({
  prepared: "已准备",
  dispatched: "已派发",
  running: "运行中",
  completed: "完成",
  failed: "失败",
  outcome_unknown: "待核对",
}[value] ?? value)

function elapsedMs(row: TurnRow, now: number): number {
  const started = Date.parse(row.startedAt ?? "")
  if (!Number.isFinite(started)) return 0
  const completed = Date.parse(row.completedAt ?? "")
  return Math.max(0, (Number.isFinite(completed) && row.status === "completed" ? completed : now) - started)
}

export function ScreenplayTurnMonitor({ status }: { status: JsonRecord | null }) {
  const rows = React.useMemo(() => rowsFromStatus(status), [status])
  const [open, setOpen] = React.useState(true)
  const [now, setNow] = React.useState(() => Date.now())

  const active = rows.some(row => ["prepared", "dispatched", "running", "outcome_unknown"].includes(row.status))
  React.useEffect(() => {
    if (!open && !active) return
    const timer = window.setInterval(() => setNow(Date.now()), 500)
    return () => window.clearInterval(timer)
  }, [active, open])

  const visibleRows = rows.slice(0, 48)
  const runningCount = rows.filter(row => ["prepared", "dispatched", "running", "outcome_unknown"].includes(row.status)).length
  const outputTokens = rows.reduce((sum, row) => sum + (row.outputTokens ?? 0), 0)
  const completedRows = rows.filter(row => row.status === "completed")
  const totalElapsed = completedRows.reduce((sum, row) => sum + elapsedMs(row, now), 0)

  return <>
    <button
      type="button"
      className="screenplay-turn-monitor-trigger"
      onClick={() => setOpen(value => !value)}
      aria-expanded={open}
      aria-controls="screenplay-turn-monitor"
      title="查看每个剧本 turn 的耗时与 token"
    >
      <Activity aria-hidden="true" />
      <span>调试监控</span>
      <strong>{runningCount > 0 ? `${runningCount} 运行中` : `${rows.length} turns`}</strong>
      {open ? <ChevronDown aria-hidden="true" /> : <ChevronUp aria-hidden="true" />}
    </button>

    {open && <aside id="screenplay-turn-monitor" className="screenplay-turn-monitor" aria-label="剧本 turn 性能监控">
      <header className="screenplay-turn-monitor-head">
        <div>
          <p className="command-kicker">TURN DEBUG MONITOR</p>
          <h3>提取调用监控</h3>
          <p className="screenplay-turn-monitor-subtitle">真实请求状态 · 每 0.5 秒刷新计时</p>
        </div>
        <button type="button" className="screenplay-turn-monitor-close" onClick={() => setOpen(false)} aria-label="收起调试监控"><X aria-hidden="true" /></button>
      </header>
      <div className="screenplay-turn-monitor-summary" aria-live="polite">
        <span><Gauge aria-hidden="true" />活动 <b>{runningCount}</b></span>
        <span><Clock3 aria-hidden="true" />已完成耗时 <b>{formatDuration(totalElapsed)}</b></span>
        <span><Copy aria-hidden="true" />输出 token <b>{formatInteger(outputTokens)}</b></span>
      </div>
      <div className="screenplay-turn-monitor-table-wrap">
        {visibleRows.length === 0 ? <p className="screenplay-turn-monitor-empty">暂无 turn 记录；开始剧本分析后，这里会显示每轮耗时、输入/输出 token 和实时状态。</p> : <table className="screenplay-turn-monitor-table">
          <thead><tr><th>轮次</th><th>状态</th><th>耗时</th><th>输入 token</th><th>输出 token</th><th>推理</th><th>上下文</th></tr></thead>
          <tbody>{visibleRows.map(row => <tr key={row.key} className={cn(row.status === "running" && "is-running", row.status === "failed" && "is-failed")}>
            <td>
              <strong>第 {row.episode} 集</strong><span>{CATEGORY_LABELS[row.category] ?? row.category}</span>
              <small title={row.turnId ?? undefined}>{row.turnId ? `turn ${row.turnId.slice(-8)}` : "尚未分配 turn"}</small>
            </td>
            <td><span className={cn("screenplay-turn-status", `is-${row.status}`)}>{statusLabel(row.status)}</span></td>
            <td><strong>{formatDuration(elapsedMs(row, now))}</strong>{row.queueMs !== null && <small>排队 {formatDuration(row.queueMs)}</small>}</td>
            <td>{formatInteger(row.inputTokens)}<small>{formatBytes(row.inputBytes)}</small></td>
            <td><strong>{formatInteger(row.outputTokens)}</strong><small>{row.outputChars > 0 ? `${row.outputChars.toLocaleString("zh-CN")} 字符` : "暂无文本"}</small></td>
            <td>{formatInteger(row.reasoningTokens)}</td>
            <td>{formatInteger(row.cachedInputTokens)}<small>目录 {formatBytes(row.directoryInputBytes)}</small></td>
          </tr>)}</tbody>
        </table>}
      </div>
      {rows.length > visibleRows.length && <p className="screenplay-turn-monitor-footnote">仅显示最近 {visibleRows.length} 轮；完整数据仍保存在当前项目的执行状态中。</p>}
    </aside>}
  </>
}
