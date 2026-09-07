import * as React from 'react'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { controlAdapter } from '@/services/application-adapters'
import { GalleryMissingImage, missingImageLabel } from '@/features/gallery/gallery-missing-image'

type Form = { internalAssetId: string; internalEntityId: string; assetId?: string; assetName: string; category: string; isDefault?: boolean }
type Decision = { internalAssetId: string; decision: 'reuse' | 'new' | 'pending'; historicalEntityId: string;
  visualId: string; referenceVisualId: string; isDefault: boolean; reason: string }
type Review = { bootstrap?: boolean; revision: string; assets: Form[]; decisions: Record<string, Decision>;
  review?: { forms: Form[]; snapshot: { entities: { entityId: string; name: string; category: string }[];
    visuals: { visualId: string; entityId: string; name: string; sourceAssetId: string | null;
      sourceSeasonNumber?: number; galleryStyle?: { firstFormalBinding: { seasonNumber: number } | null } }[] } } }
type Production = { assetId: string; assetName: string; status: string; sourceAssetId?: string; sourceUpdated?: boolean; missingImage?: 'source' | 'local' | null }
const labels: Record<string, string> = { waiting_source: '等待前季主图', reused: '已复用', needs_revision: '换装返修 · 临时主图',
  revising: '造型返修中', awaiting_adoption: '返修完成 · 等待设为主图', final: '已定稿', unpictured: '待出图', revision_failed: '返修失败' }
const selectClass = 'h-9 w-full rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'

export function SeriesProductionPanel({ projectId, disabled, onChanged }: {
  projectId: string; disabled: boolean; onChanged: () => Promise<void>
}) {
  const [review, setReview] = React.useState<Review | null>(null)
  const [assets, setAssets] = React.useState<Production[]>([])
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const generation = React.useRef(0)
  const pendingSave = React.useRef<{ key: string; body: object } | null>(null)
  React.useEffect(() => { generation.current++; return () => { generation.current++ } }, [projectId])
  const load = async () => {
    const revision = generation.current
    setBusy(true); setError('')
    try {
      const production = await controlAdapter.seriesRequest(projectId, '/production')
      const choices = await controlAdapter.seriesRequest(projectId, '/review')
      if (generation.current === revision) { setAssets(production.assets); setReview(choices) }
    } catch (cause) { if (generation.current === revision) setError(cause instanceof Error ? cause.message : '读取失败') }
    finally { if (generation.current === revision) setBusy(false) }
  }
  const mutate = async (resource: string, body: object) => {
    const revision = generation.current;
    const key = JSON.stringify([projectId, resource, body])
    const submission = pendingSave.current?.key === key ? pendingSave.current
      : { key, body: { ...body, requestId: crypto.randomUUID() } }
    pendingSave.current = submission
    setBusy(true); setError('')
    try {
      await controlAdapter.seriesRequest(projectId, resource, 'PUT', submission.body)
      if (pendingSave.current === submission) pendingSave.current = null
      await onChanged()
      if (generation.current === revision) await load()
    }
    catch (cause) { if (generation.current === revision) setError(cause instanceof Error ? cause.message : '保存失败') }
    finally { if (generation.current === revision) setBusy(false) }
  }
  React.useEffect(() => { if (!disabled) void load() }, [projectId, disabled])
  const forms = review?.bootstrap ? review.assets : review?.review?.forms ?? []
  const entities = [...new Set(forms.map((f) => f.internalEntityId))]
  return <section className="space-y-3">
    <p className="text-sm text-muted-foreground">复用保留来源编号和定稿主图。新造型的临时图需完成返修并设为主图后才可供后续季使用。</p>
    <p className="text-xs text-muted-foreground">修改复用归属后需重新制表。受影响的旧图库条目会保留在回收站，旧表格会归档；仅修改默认形态不会影响现有成图。</p>
    <Button variant="outline" onClick={() => void load()} disabled={busy || disabled}>刷新跨季资产与审核</Button>
    {review && !review.bootstrap && <Button variant="outline" disabled={busy || disabled}
      onClick={() => void mutate('/review', { action: 'refresh', expectedRevision: review.revision })}>更新历史匹配资料</Button>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    <div className="max-h-[65vh] space-y-3 overflow-y-auto">
      {assets.map((asset) => <div key={asset.assetId} className="rounded-md border p-3 text-sm">
        {asset.missingImage && <GalleryMissingImage source={asset.missingImage} />}
        <p className="font-medium">{asset.assetName}</p><p className="font-mono text-xs">{asset.assetId}</p>
        <p role="status">{asset.missingImage ? missingImageLabel(asset.missingImage) : labels[asset.status] ?? asset.status}{asset.sourceAssetId ? ` · 来源 ${asset.sourceAssetId}` : ''}</p>
        {asset.sourceUpdated && !asset.missingImage && <Button variant="outline" size="sm" disabled={busy || disabled}
          onClick={() => void mutate('/production', { assetId: asset.assetId })}>接收来源新主图</Button>}
      </div>)}
      {review && entities.map((entity) => <EntityReview key={`${entity}:${review.revision}`} review={review}
        forms={forms.filter((f) => f.internalEntityId === entity)} disabled={busy || disabled}
        save={(body) => mutate('/review', { ...body, expectedRevision: review.revision, entityId: entity })} />)}
      {!assets.length && !review && <p className="text-sm text-muted-foreground">完成资产分析后，可在这里确认跨季归属与默认形态。</p>}
    </div>
  </section>
}

function EntityReview({ review, forms, disabled, save }: { review: Review; forms: Form[]; disabled: boolean;
  save: (body: object) => Promise<void> }) {
  const id = React.useId()
  const [entity, setEntity] = React.useState(review.decisions?.[forms[0].internalAssetId]?.historicalEntityId ?? '')
  const [defaultId, setDefaultId] = React.useState(forms.find((f) => review.bootstrap ? f.isDefault
    : review.decisions[f.internalAssetId]?.isDefault)?.internalAssetId ?? '')
  const [decisions, setDecisions] = React.useState<Record<string, Decision>>(() => Object.fromEntries(forms.map((f) =>
    [f.internalAssetId, review.decisions?.[f.internalAssetId] ?? { internalAssetId: f.internalAssetId,
      decision: 'new', visualId: '', referenceVisualId: '', historicalEntityId: '', isDefault: false, reason: '人工确认' }])))
  const snapshot = review.review?.snapshot
  const visuals = snapshot?.visuals.filter((v) => v.entityId === entity) ?? []
  const update = (key: string, patch: Partial<Decision>) => setDecisions((old) => ({ ...old, [key]: { ...old[key], ...patch } }))
  return <fieldset className="space-y-2 rounded-md border p-3" disabled={disabled}>
    <legend className="px-1 text-sm font-medium">{forms[0].assetName} · 归属与默认形态</legend>
    {!review.bootstrap && <><Label htmlFor={`${id}-entity`}>所属历史对象</Label>
      <select id={`${id}-entity`} className={selectClass} value={entity} onChange={(event) => {
        setEntity(event.target.value)
        setDecisions((old) => Object.fromEntries(Object.entries(old).map(([key, d]) => [key,
          { ...d, decision: event.target.value ? 'pending' : 'new', visualId: '', referenceVisualId: '' }])))
      }}><option value="">新对象</option>{snapshot?.entities.filter((e) => e.category === forms[0].category).map((e) => <option key={e.entityId} value={e.entityId}>{e.name}</option>)}</select>
      {forms.map((form) => <div className="space-y-1" key={form.internalAssetId}>
        <Label htmlFor={`${id}-${form.internalAssetId}`}>{form.assetName}</Label>
        {decisions[form.internalAssetId].reason && <p className="text-xs text-muted-foreground">判断依据：{decisions[form.internalAssetId].reason}</p>}
        <select className={selectClass} id={`${id}-${form.internalAssetId}`} value={decisions[form.internalAssetId].decision}
          onChange={(e) => update(form.internalAssetId, { decision: e.target.value as Decision['decision'], visualId: '', referenceVisualId: '' })}>
          <option value="new">新造型</option><option value="reuse" disabled={!entity}>复用历史造型</option><option value="pending">待确认</option>
        </select>
        {entity && decisions[form.internalAssetId].decision !== 'pending' && <select className={selectClass}
          aria-label={`${form.assetName}的${decisions[form.internalAssetId].decision === 'reuse' ? '复用造型' : '返修底图'}`}
          value={decisions[form.internalAssetId].visualId || decisions[form.internalAssetId].referenceVisualId}
          onChange={(e) => update(form.internalAssetId, decisions[form.internalAssetId].decision === 'reuse'
            ? { visualId: e.target.value } : { referenceVisualId: e.target.value })}>
          <option value="">请选择造型</option>{visuals.map((v) => <option key={v.visualId} value={v.visualId}>
            {v.name} · 创作于第 {v.sourceSeasonNumber} 季 · {v.sourceAssetId
              ? `${v.sourceAssetId}${v.galleryStyle?.firstFormalBinding ? `（首次编号：第 ${v.galleryStyle.firstFormalBinding.seasonNumber} 季）` : ''}`
              : '自由造型 · 首次正式使用时编号'}</option>)}
        </select>}
      </div>)}
    </>}
    <Label htmlFor={`${id}-default`}>日常／基础默认形态</Label>
    <select id={`${id}-default`} className={selectClass} value={defaultId} onChange={(e) => setDefaultId(e.target.value)}>
      <option value="">暂未确定</option>{forms.map((f) => <option key={f.internalAssetId} value={f.internalAssetId}>{f.assetName}</option>)}
    </select>
    <Button size="sm" onClick={() => void save(review.bootstrap
      ? { defaultAssetId: forms.find((f) => f.internalAssetId === defaultId)?.assetId ?? '' }
      : { historicalEntityId: entity, forms: Object.values(decisions).map((d) =>
        ({ internalAssetId: d.internalAssetId, decision: d.decision, visualId: d.visualId,
          referenceVisualId: d.referenceVisualId, isDefault: d.internalAssetId === defaultId,
          reason: '人工确认跨季归属与默认形态' })) })}>保存审核</Button>
  </fieldset>
}
