import * as React from "react"
import { ArrowLeft, RefreshCw, Search } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Badge } from "@/components/ui/badge"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"

type Evidence = { text: string; location?: string; episodeIndex?: number; sceneIndex?: number; sourceSpan?: { startByte: number; endByte: number } }
export type ProductionWorkbenchAsset = {
  key: string; entityId: string; entityName: string; assetId: string | null; draftAssetId: string | null
  assetName: string; category: string; sourceOrder: number; isReuse: boolean
  scriptSetting: string; productionNotes: string; occurrences: Evidence[]; scriptEvidence: Evidence[]
  importance: { level: string | null; status: string; reason: string; focus: string; stale: boolean }
  importanceEvidence: Evidence[]; evidenceUnavailableReason: string | null
}
export type ProductionWorkbenchData = {
  schemaVersion: 1; projectId: string; sourceKind: string; revision: string | null
  assets: ProductionWorkbenchAsset[]; worldOverview: { text: string; revision: unknown } | null
}
const categories: Record<string, string> = { characters: "角色", creatures: "生物", extras: "群演", scenes: "场景", props: "道具", external: "未分类" }
const levels: Record<string, string> = { core: "核心", important: "重要", general: "一般", minor: "次要" }

function EvidenceList({ title, items, empty }: { title: string; items: Evidence[]; empty: string }) {
  return <section className="space-y-3" aria-label={title}>
    <h3 className="font-semibold">{title} <span className="text-sm font-normal text-muted-foreground">{items.length} 条</span></h3>
    {!items.length ? <p className="text-sm text-muted-foreground">{empty}</p> : <div className="max-h-[28rem] space-y-3 overflow-y-auto pr-1">
      {items.map((item, index) => <blockquote key={`${index}:${item.location ?? item.episodeIndex}`} className="rounded-lg border bg-muted/30 p-3">
        <p className="mb-2 text-xs text-muted-foreground">{item.location || [item.episodeIndex && `第 ${item.episodeIndex} 集`, item.sceneIndex && `第 ${item.sceneIndex} 场`].filter(Boolean).join(" · ") || "已保存原文"}</p>
        <p className="whitespace-pre-wrap break-words text-sm leading-7">{item.text}</p>
      </blockquote>)}
    </div>}
  </section>
}

function AssetDetails({ asset }: { asset: ProductionWorkbenchAsset }) {
  return <article className="min-w-0 space-y-6 p-4 sm:p-5" aria-label={`${asset.assetName} 资料详情`}>
    <header><div className="flex flex-wrap items-center gap-2"><h2 className="text-xl font-semibold">{asset.assetName}</h2>
      <Badge variant="secondary">{categories[asset.category] ?? "未分类"}</Badge>{asset.isReuse && <Badge variant="outline">复用 · 生产资料只读</Badge>}</div>
      <p className="mt-2 text-sm text-muted-foreground">{asset.assetId ?? "待锁定编号"} · 主体：{asset.entityName}</p>
    </header>
    {asset.evidenceUnavailableReason && <p className="rounded-lg border p-3 text-sm text-muted-foreground">{asset.evidenceUnavailableReason}</p>}
    <section className="space-y-2"><h3 className="font-semibold">剧本设定</h3><p className="whitespace-pre-wrap break-words text-sm leading-7">{asset.scriptSetting || "尚无已保存的剧本设定。"}</p></section>
    {!!asset.scriptEvidence.length && <EvidenceList title="主体与设定原文" items={asset.scriptEvidence} empty="尚无已保存的设定原文。" />}
    <EvidenceList title="出场事实" items={asset.occurrences} empty="尚无已保存的逐次出场事实。" />
    <section className="space-y-3" aria-label="重要性与制作关注点">
      <div className="flex flex-wrap items-center gap-2"><h3 className="font-semibold">为什么重要</h3><Badge variant="secondary">{asset.importance.level ? levels[asset.importance.level] ?? asset.importance.level : "未评估"}</Badge>
        {asset.importance.stale && <Badge variant="outline">依据已变化，待重新核对</Badge>}</div>
      <p className="whitespace-pre-wrap text-sm leading-7">{asset.importance.reason || "尚无已保存的重要性结论。"}</p>
      <h4 className="text-sm font-semibold">制作关注点</h4><p className="whitespace-pre-wrap text-sm leading-7">{asset.importance.focus || "尚无已保存的制作关注点。"}</p>
      <EvidenceList title="重要性支撑原文" items={asset.importanceEvidence} empty="尚无可核对的重要性原文片段。" />
    </section>
    <section className="space-y-2"><h3 className="font-semibold">制作说明</h3><p className="whitespace-pre-wrap break-words rounded-lg border p-3 text-sm leading-7">{asset.productionNotes || "尚未生成制作说明。"}</p></section>
  </article>
}

export function ProductionWorkbench({ projectId, projectName, open, onOpenChange, returnFocusRef }: {
  projectId: string | null; projectName: string | null; open: boolean; onOpenChange: (open: boolean) => void
  returnFocusRef?: React.RefObject<HTMLButtonElement | null>
}) {
  const [data, setData] = React.useState<ProductionWorkbenchData | null>(null)
  const [error, setError] = React.useState("")
  const [loading, setLoading] = React.useState(false)
  const [refresh, setRefresh] = React.useState(0)
  const [selected, setSelected] = React.useState<string | null>(null)
  const [query, setQuery] = React.useState("")
  const [category, setCategory] = React.useState("all")
  const detailPane = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => { setSelected(null); setQuery(""); setCategory("all"); setData(null) }, [projectId])
  React.useEffect(() => {
    if (!open || !projectId) return
    const request = new AbortController()
    setLoading(true); setError(""); setData(null)
    void fetch(`/api/projects/${encodeURIComponent(projectId)}/production-workbench`, { signal: request.signal })
      .then(async (response) => { const body = await response.json(); if (!response.ok) throw new Error(body.error?.message ?? body.message ?? "读取制作队列失败"); return body.data as ProductionWorkbenchData })
      .then((next) => { if (!request.signal.aborted) { setData(next); setSelected((old) => next.assets.some((asset) => asset.key === old) ? old : next.assets[0]?.key ?? null) } })
      .catch((cause) => { if (!request.signal.aborted) setError(cause instanceof Error ? cause.message : "读取制作队列失败") })
      .finally(() => { if (!request.signal.aborted) setLoading(false) })
    return () => request.abort()
  }, [projectId, open, refresh])
  const assets = data?.assets ?? []
  const visible = assets.filter((asset) => (category === "all" || asset.category === category)
    && (!query.trim() || `${asset.assetName} ${asset.entityName} ${asset.assetId ?? ""}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())))
  const totals = new Map<string, number>()
  for (const asset of assets) totals.set(asset.entityId, (totals.get(asset.entityId) ?? 0) + 1)
  const groups = new Map<string, { name: string; assets: ProductionWorkbenchAsset[]; total: number }>()
  for (const asset of visible) {
    const group = groups.get(asset.entityId) ?? { name: asset.entityName, assets: [], total: totals.get(asset.entityId) ?? 0 }
    group.assets.push(asset); groups.set(asset.entityId, group)
  }
  const current = visible.find((asset) => asset.key === selected) ?? visible[0]
  React.useEffect(() => { if (detailPane.current) detailPane.current.scrollTop = 0 }, [current?.key])
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="studio-control-theme dark flex h-[92dvh] max-w-6xl flex-col gap-0 overflow-hidden p-0 sm:p-0" showCloseButton={false}
      onCloseAutoFocus={(event) => { if (returnFocusRef?.current) { event.preventDefault(); returnFocusRef.current.focus() } }}>
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b p-4">
        <div><DialogTitle>出图队列检查编辑</DialogTitle><DialogDescription className="mt-2">{projectName || "当前项目"} · {assets.length} 个资产</DialogDescription></div>
        <div className="flex gap-2"><Button variant="outline" size="sm" disabled={loading} onClick={() => setRefresh((value) => value + 1)}><RefreshCw />刷新资料</Button>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}><ArrowLeft />返回监听</Button></div>
      </header>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        {data?.worldOverview?.text && <details className="border-b px-4 py-3"><summary className="cursor-pointer font-semibold">世界观总览</summary><p className="mt-3 max-h-80 overflow-auto whitespace-pre-wrap break-words text-sm leading-7">{data.worldOverview.text}</p></details>}
        <div className="flex shrink-0 flex-wrap items-center gap-3 border-b p-3">
          <label className="flex min-w-0 flex-1 items-center gap-2"><Search className="size-4 shrink-0 text-muted-foreground" /><Input aria-label="搜索制作队列" placeholder="搜索主体、造型或资产编号" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
          <select aria-label="制作队列类别" className="h-9 rounded-md border bg-background px-2 text-sm" value={category} onChange={(event) => setCategory(event.target.value)}><option value="all">全部类别</option>{Object.entries(categories).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select>
        </div>
        {loading && <p role="status" className="p-4 text-sm text-muted-foreground">正在读取完整制作资料…</p>}
        {error && <p role="alert" className="p-4 text-sm text-destructive">{error}</p>}
        {!loading && !error && !visible.length && <p className="p-10 text-center text-muted-foreground">{assets.length ? "当前筛选下没有资产。" : "还没有制作条目。完成资产分析或导入外部资产表后，可在这里核对。"}</p>}
        {!!visible.length && <div className="grid min-h-0 flex-1 md:grid-cols-[17rem_minmax(0,1fr)]">
          <nav className="max-h-64 space-y-4 overflow-y-auto border-b p-3 md:max-h-none md:border-r md:border-b-0" aria-label="主体与造型制作清单">
            {[...groups].map(([id, group]) => <section key={id}><h2 className="mb-2 px-2 text-sm font-semibold">{group.name} <span className="font-normal text-muted-foreground">{group.total} 种造型</span></h2>
              <div className="space-y-1">{group.assets.map((asset) => <button key={asset.key} type="button" aria-pressed={current?.key === asset.key} onClick={() => setSelected(asset.key)} className="w-full rounded-lg border border-transparent p-3 text-left transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring aria-pressed:border-border aria-pressed:bg-accent">
                <span className="flex items-start justify-between gap-2"><strong className="min-w-0 break-words text-sm">{asset.assetName}</strong>{asset.isReuse && <span className="shrink-0 text-xs text-muted-foreground">复用</span>}</span>
                <span className="mt-1 block break-all text-xs text-muted-foreground">{asset.assetId ?? "待锁定编号"}</span>
              </button>)}</div>
            </section>)}
          </nav>
          <div ref={detailPane} className="min-w-0 overflow-y-auto">{current && <AssetDetails asset={current} />}</div>
        </div>}
      </div>
    </DialogContent>
  </Dialog>
}
