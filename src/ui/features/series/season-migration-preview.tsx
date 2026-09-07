import * as React from 'react'
import { Button } from '@/components/ui/button'
import { multiSeasonRequest } from '@/services/multi-season-projects-adapter'

export type MigrationPreview = { projectId: string; seasonNumber: number; planHash: string;
  assets: { from: string; to: string; assetName: string; subject: string; form: string }[];
  images: { from: string; to: string }[] }

export function SeasonMigrationPreview({ projectId, seasonNumber, disabled, onPlan }: {
  projectId: string; seasonNumber: number; disabled: boolean; onPlan: (plan: MigrationPreview | null) => void
}) {
  const [plan, setPlan] = React.useState<MigrationPreview | null>(null)
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const generation = React.useRef(0)
  React.useEffect(() => { generation.current++; setBusy(false); setPlan(null); setError(''); onPlan(null)
    return () => { generation.current++ }
  }, [projectId, seasonNumber])
  const inspect = async () => {
    const revision = ++generation.current
    setBusy(true); setError(''); setPlan(null); onPlan(null)
    try {
      const result = await multiSeasonRequest('/preflight', 'POST', { projectId, seasonNumber })
      if (generation.current === revision) { setPlan(result); onPlan(result) }
    } catch (cause) { if (generation.current === revision) setError(cause instanceof Error ? cause.message : '预检失败') }
    finally { if (generation.current === revision) setBusy(false) }
  }
  return <section className="space-y-2 rounded-md border p-3 text-sm" aria-label="转换预检">
    <p>转换前先检查批次是否结束，并核对编号和图片目录。</p>
    <Button variant="outline" disabled={disabled || busy || !Number.isInteger(seasonNumber) || seasonNumber < 1}
      onClick={() => void inspect()}>{busy ? '正在预检…' : '查看转换计划'}</Button>
    {error && <p role="alert" className="text-destructive">{error}</p>}
    {plan && <>
      <p role="status">预检通过：{plan.assets.length} 个正式资产，{plan.images.length} 个图片路径需要转换。</p>
      <div className="max-h-48 space-y-2 overflow-auto">
        {plan.assets.map((asset) => <p key={asset.from}>{asset.subject} · {asset.form}<br />
          <span className="font-mono text-xs">{asset.from} → {asset.to}</span></p>)}
        {plan.images.map((image) => <p className="break-all text-xs text-muted-foreground" key={image.from}>{image.from}<br />→ {image.to}</p>)}
      </div>
      <p className="text-xs text-muted-foreground">预检只读取资料。转换后保留原表、图片版本与人工设定，出图任务按当前资料重新准备。</p>
    </>}
  </section>
}
