import * as React from "react"

import type { AssetCompletion } from "@/features/workbench/use-workbench-asset-completion"
import type { CurrentBatchPresentation } from "@/features/workbench/workbench-command-center-types"
import { cn } from "@/lib/utils"

type ChartLayout = "horizontal" | "vertical"

const VERTICAL_PILL_HEIGHT_SCALE = 125
const HORIZONTAL_PILL_WIDTH_SCALE = 110

function AssetPillChart({ completion, status }: {
  completion: AssetCompletion
  status: "idle" | "loading" | "ready" | "error"
}) {
  const [layout, setLayout] = React.useState<ChartLayout>("horizontal")
  const maximum = Math.max(1, ...completion.categories.map((item) => item.total))

  return (
    <section className="command-asset-card" aria-labelledby="asset-production-title">
      <div className="command-section-head command-pill-card-head">
        <div>
          <div className="command-pill-title-row">
            <h1 id="asset-production-title" className="command-pill-card-title">Asset production</h1>
            <span className="command-micro-badge">Full Radius</span>
          </div>
          <p className="command-production-total"><strong>{completion.total}</strong><span>个资产</span></p>
        </div>
        <div className="command-pill-card-actions">
          {status === "loading" && <span className="command-asset-status" role="status">同步正式资产与图库</span>}
          {status === "error" && <span className="command-asset-status is-error" role="alert">正式资产或完成度暂不可用 · 显示上次数据</span>}
          <div className="command-segmented" role="group" aria-label="资产图表排列方向">
            {(["vertical", "horizontal"] as const).map((value) => (
              <button key={value} type="button" aria-pressed={layout === value} onClick={() => setLayout(value)} className="command-segmented-button">
                {value === "vertical" ? "竖向" : "横向"}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="command-pill-chart-head" aria-hidden="true">
        <span className="command-pill-legend-row">
          <span className="command-pill-legend"><i className="command-pill-swatch" />总量</span>
          <span className="command-pill-legend"><i className="command-pill-swatch is-muted" />已完成</span>
        </span>
      </div>

      <div className="command-pill-chart" data-layout={layout} role="img" aria-label={`五类资产总量与已完成数量${layout === "vertical" ? "竖向" : "横向"}对比`}>
        <div className="command-pill-gridlines" aria-hidden="true"><span /><span /><span /><span /></div>
        {completion.categories.map((item) => {
          const totalScale = item.total / maximum
          const completedScale = item.completed / maximum
          const style = {
            "--asset-total-height": `${totalScale * VERTICAL_PILL_HEIGHT_SCALE}%`,
            "--asset-done-height": `${completedScale * VERTICAL_PILL_HEIGHT_SCALE}%`,
            "--asset-total-width": `${totalScale * HORIZONTAL_PILL_WIDTH_SCALE}%`,
            "--asset-done-width": `${completedScale * HORIZONTAL_PILL_WIDTH_SCALE}%`,
          } as React.CSSProperties
          return (
            <button key={item.key} type="button" className="command-pill-group" style={style} aria-label={`${item.label}，总量 ${item.total}，已完成 ${item.completed}`}>
              <span className="command-pill-tooltip" aria-hidden="true">
                <span className="command-pill-tooltip-title">{item.label}</span>
                <span className="command-pill-tooltip-rule" />
                <span className="command-pill-tooltip-row"><i className="command-pill-tooltip-dot" /><span>总量</span><strong>{item.total}</strong></span>
                <span className="command-pill-tooltip-row"><i className="command-pill-tooltip-dot is-muted" /><span>已完成</span><strong>{item.completed}</strong></span>
              </span>
              <span className="command-pill-bars" aria-hidden="true"><span className="command-pill-bar is-total" /><span className="command-pill-bar is-complete" /></span>
              <span className="command-pill-label">{item.label}<strong>{item.total}</strong></span>
            </button>
          )
        })}
      </div>
    </section>
  )
}

const gaugePolarPoint = (angle: number, radius = 63, centerX = 114, centerY = 98) => {
  const radians = (angle * Math.PI) / 180
  return [centerX + radius * Math.cos(radians), centerY - radius * Math.sin(radians)] as const
}

const gaugeArcPath = (startAngle: number, endAngle: number) => {
  const [startX, startY] = gaugePolarPoint(startAngle)
  const [endX, endY] = gaugePolarPoint(endAngle)
  const largeArc = Math.abs(startAngle - endAngle) > 180 ? 1 : 0
  return `M ${startX.toFixed(2)} ${startY.toFixed(2)} A 63 63 0 ${largeArc} 1 ${endX.toFixed(2)} ${endY.toFixed(2)}`
}

const clampGaugePercent = (value: number) => Math.max(0, Math.min(100, value))

function AssetGauge({ completion, projectId, reducedMotion, status }: {
  completion: AssetCompletion
  projectId: string | null
  reducedMotion: boolean
  status: "idle" | "loading" | "ready" | "error"
}) {
  const ready = status === "ready" || status === "idle"
  const targetPercent = clampGaugePercent(completion.percent)
  const [animatedPercent, setAnimatedPercent] = React.useState(() => ready ? targetPercent : 0)
  const [hasDisplayedValue, setHasDisplayedValue] = React.useState(ready)
  const animatedPercentRef = React.useRef(animatedPercent)
  const previousProjectIdRef = React.useRef(projectId)

  React.useEffect(() => {
    const projectChanged = previousProjectIdRef.current !== projectId
    previousProjectIdRef.current = projectId

    if (projectChanged) {
      animatedPercentRef.current = 0
      setAnimatedPercent(0)
      setHasDisplayedValue(false)
    }
    if (!ready) return

    setHasDisplayedValue(true)

    const from = projectChanged ? 0 : animatedPercentRef.current
    const to = targetPercent
    if (reducedMotion || from === to || document.hidden) {
      animatedPercentRef.current = to
      setAnimatedPercent(to)
      return
    }

    const duration = 720
    const startedAt = performance.now()
    let frame = 0

    const finish = () => {
      cancelAnimationFrame(frame)
      animatedPercentRef.current = to
      setAnimatedPercent(to)
    }
    const handleVisibilityChange = () => {
      if (document.hidden) finish()
    }
    const tick = (now: number) => {
      const elapsed = Math.max(0, Math.min(1, (now - startedAt) / duration))
      const next = from + (to - from) * elapsed
      animatedPercentRef.current = next
      setAnimatedPercent(next)
      if (elapsed < 1) frame = requestAnimationFrame(tick)
    }

    document.addEventListener("visibilitychange", handleVisibilityChange)
    frame = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(frame)
      document.removeEventListener("visibilitychange", handleVisibilityChange)
    }
  }, [projectId, ready, reducedMotion, targetPercent])

  const displayedPercent = animatedPercent
  const progress = displayedPercent / 100
  const startAngle = 210
  const endAngle = -30
  const sweep = 240
  const padding = 4
  const activeSweep = Math.max(0, sweep * progress - padding / 2)
  const activeEnd = startAngle - activeSweep
  const trackStart = startAngle - sweep * progress - padding / 2
  const progressPath = activeSweep > 0 ? gaugeArcPath(startAngle, activeEnd) : ""
  const trackPath = trackStart > endAngle ? gaugeArcPath(trackStart, endAngle) : ""
  const description = status === "loading"
    ? hasDisplayedValue ? "正在计算 · 显示上次进度" : "正在计算"
    : status === "error"
      ? hasDisplayedValue ? "完成度暂不可用 · 显示上次进度" : "完成度暂不可用"
      : completion.total === 0 ? "暂无资产" : "进度达成"
  const percentLabel = `${displayedPercent.toFixed(1)}%`

  return (
    <section className="command-gauge-card" aria-labelledby="asset-gauge-title">
      <div className="command-gauge-header"><div>
        <div className="command-gauge-title-row"><h2 id="asset-gauge-title" className="command-gauge-title">资产进度</h2><span className="command-micro-badge">Gauge</span></div>
        <p className="command-gauge-header-total"><strong>{hasDisplayedValue ? percentLabel : "—"}</strong><span>当前总进度</span></p>
      </div></div>
      <div className="command-gauge-figure" role="img" aria-label={hasDisplayedValue ? `总资产完成度 ${percentLabel}，已完成 ${completion.completed} / ${completion.total}。${description}` : description}>
        <svg viewBox="0 0 228 140" aria-hidden="true"><path d={progressPath} className="command-gauge-progress" /><path d={trackPath} className="command-gauge-track" /></svg>
        <div className="command-gauge-copy"><strong>{hasDisplayedValue ? percentLabel : "—"}</strong><span>{description}</span></div>
      </div>
    </section>
  )
}

export function CurrentBatch({ batch }: { batch: CurrentBatchPresentation }) {
  const determinateProgress = batch.progress.mode === "determinate" ? batch.progress : null
  const percent = determinateProgress?.percent ?? null
  const stateLabel = batch.statusLabel ?? (batch.state === "complete" ? "已完成" : batch.state === "paused" ? "已暂停" : batch.state === "failed" ? "需处理" : batch.state === "cancelled" ? "已取消" : batch.state === "idle" ? "等待配置" : "运行中")
  return (
    <section className="command-panel command-batch" data-source={batch.source} aria-labelledby="current-batch-title">
      <div className="command-section-head">
        <div><p className="command-kicker">Current batch</p><h2 id="current-batch-title" className="command-shimmer-text">{batch.label}</h2></div>
        <div className="command-batch-actions">
          <span className="command-batch-state"><i className={cn("command-dot", batch.state === "failed" && "is-danger")} aria-hidden="true" /><strong>{stateLabel}</strong></span>
        </div>
      </div>
      <div className="command-progress-row">
        <div className={cn("command-progress", batch.progress.mode === "indeterminate" && "is-indeterminate")} role="progressbar" aria-label="当前批次进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? undefined} aria-valuetext={determinateProgress ? `${determinateProgress.done} / ${determinateProgress.total}，${percent}%` : batch.message}>
          <div className="command-progress-fill" style={batch.progress.mode === "indeterminate" ? undefined : { width: `${percent ?? 0}%` }} />
        </div>
        <strong>{determinateProgress ? `${percent}%` : batch.progress.mode === "indeterminate" ? "处理中" : "—"}</strong>
      </div>
      <div className="command-batch-detail" aria-live="polite">
        <span>{batch.message}</span>
        {determinateProgress && <strong>{batch.source === "screenplay-analysis" ? "本阶段" : "已处理"} {determinateProgress.done} / {determinateProgress.total}</strong>}
        {batch.completed > 0 && <strong>成功 {batch.completed}</strong>}
        {batch.failed > 0 && <strong className="is-danger">{batch.failed} 项失败</strong>}
      </div>
    </section>
  )
}

export function WorkbenchAssetDashboard({ assetCompletion, assetStatus, batch, projectId, reducedMotion, actions }: {
  assetCompletion: AssetCompletion
  assetStatus: "idle" | "loading" | "ready" | "error"
  batch: CurrentBatchPresentation
  projectId: string | null
  reducedMotion: boolean
  actions?: React.ReactNode
}) {
  return <><div className="command-asset-grid"><AssetPillChart completion={assetCompletion} status={assetStatus} /><AssetGauge completion={assetCompletion} projectId={projectId} reducedMotion={reducedMotion} status={assetStatus} />{actions && <nav className="command-asset-workspace-card" aria-label="资产工作区">{actions}</nav>}</div><CurrentBatch batch={batch} /></>
}
