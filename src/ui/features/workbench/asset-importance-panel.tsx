import * as React from "react"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog"

type Level = "core" | "important" | "general" | "minor"
type Importance = {
  level: Level | null; status: "unassessed" | "assessed" | "needs_review" | "failed"
  reason: string; tags: string[]; focus: string; source: string; stale: boolean
}
type Asset = {
  assetId: string; assetName: string; category: string; appearanceCount: number | null
  sourceOrder: number; importance: Importance
  appearanceCountLabel: string
  evidence: { evidenceId: string; text: string; location: string }[]
}
type Listing = { sourceFingerprint: string | null; revision: string | null; coveredEpisodes: number[]; assets: Asset[]; excelNeedsRefresh: boolean; failures: { message: string }[] }
const levels: Record<Level, string> = { core: "核心", important: "重要", general: "一般", minor: "次要" }
const statuses = { unassessed: "未评估", assessed: "已评估", needs_review: "待复核", failed: "评估失败" }
const levelOf = (asset: Asset) => asset.importance.level
type Context = { data: Listing | null; show: (assetId?: string) => void }
const ImportanceContext = React.createContext<Context>({ data: null, show: () => {} })

async function requestImportance(url: string, body?: unknown): Promise<Listing> {
  const response = await fetch(url, body === undefined ? undefined : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  })
  const value = await response.json()
  if (!response.ok) throw new Error(value.error?.message ?? value.message ?? "剧情重要性操作失败")
  return value
}

export function AssetImportanceProvider({ projectId, busy, children }: {
  projectId: string | null; busy: boolean; children: React.ReactNode
}) {
  const [data, setData] = React.useState<Listing | null>(null)
  const [open, setOpen] = React.useState(false)
  const [selected, setSelected] = React.useState<string | null>(null)
  const [filter, setFilter] = React.useState("all")
  const [sort, setSort] = React.useState("importance")
  const [error, setError] = React.useState("")
  const [loading, setLoading] = React.useState(false)
  const generation = React.useRef(0)
  const url = projectId ? `/api/projects/${encodeURIComponent(projectId)}/asset-importance` : null
  React.useEffect(() => {
    const token = ++generation.current
    setData(null); setSelected(null); setOpen(false); setError(""); setLoading(false)
    if (url) void requestImportance(url).then((value) => { if (generation.current === token) setData(value) })
      .catch((failure: Error) => { if (generation.current === token) setError(failure.message) })
    return () => { generation.current++ }
  }, [url])
  const refresh = React.useCallback(async () => {
    if (!url) return
    const token = generation.current
    setLoading(true); setError("")
    try { const value = await requestImportance(url); if (generation.current === token) setData(value) }
    catch (failure) { if (generation.current === token) setError((failure as Error).message) }
    finally { if (generation.current === token) setLoading(false) }
  }, [url])
  React.useEffect(() => { if (!busy) void refresh() }, [busy, refresh])
  const asset = data?.assets.find((item) => item.assetId === selected)
  const show = React.useCallback((assetId?: string) => {
    setSelected(assetId ?? null); setOpen(true); void refresh()
  }, [refresh])
  const mutate = async (operation: "retry", body: unknown) => {
    if (!url || busy || loading) return
    const token = generation.current
    setLoading(true); setError("")
    try { const value = await requestImportance(`${url}/${operation}`, body); if (generation.current === token) setData(value) }
    catch (failure) { if (generation.current === token) setError((failure as Error).message) }
    finally { if (generation.current === token) setLoading(false) }
  }
  const rows = (data?.assets ?? []).filter((item) => filter === "all" || levelOf(item) === filter || item.importance.status === filter)
  if (sort === "source") rows.sort((a, b) => a.sourceOrder - b.sourceOrder)
  return <ImportanceContext.Provider value={{ data, show }}>
    {children}
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-5xl">
        <DialogTitle>资产剧情重要性</DialogTitle>
        <DialogDescription>查看剧情依据并安排制作投入。等级不会自动改变出图数量或制作说明。</DialogDescription>
        <div className="flex flex-wrap items-end gap-3">
          <label className="grid gap-1 text-sm">筛选
            <select className="rounded-md border bg-background p-2" value={filter} onChange={(event) => setFilter(event.target.value)}>
              <option value="all">全部资产</option>
              {Object.entries(levels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              <option value="unassessed">未评估</option><option value="needs_review">待复核</option><option value="failed">评估失败</option>
              <option value="assessed">已评估</option>
            </select>
          </label>
          <label className="grid gap-1 text-sm">排序
            <select className="rounded-md border bg-background p-2" value={sort} onChange={(event) => setSort(event.target.value)}>
              <option value="importance">重要性优先</option><option value="source">原始顺序</option>
            </select>
          </label>
          <Button variant="outline" disabled={loading} onClick={() => void refresh()}>刷新</Button>
          <Button variant="outline" disabled={busy || loading || !data?.sourceFingerprint || (!data.failures.length && !data.assets.some((item) => item.importance.status === "failed"))}
            onClick={() => void mutate("retry", { operationId: crypto.randomUUID() })}>重试失败评估</Button>
        </div>
        {loading && <p role="status" className="text-sm text-muted-foreground">正在处理评估记录…</p>}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {data?.excelNeedsRefresh && <p role="status" className="text-sm">评估信息已更新，现有 Excel 需要重新生成。</p>}
        <p className="text-xs text-muted-foreground">覆盖 {data?.coveredEpisodes.length ?? 0} 集 · {rows.length} 个资产</p>
        <div className="grid gap-4 md:grid-cols-2">
          <div className="max-h-[52dvh] space-y-2 overflow-y-auto rounded-md border p-2" aria-label="资产列表">
            {!rows.length && <p className="p-3 text-sm text-muted-foreground">当前筛选下没有资产。完成归并后可查看没有图片的资产。</p>}
            {rows.map((item) => <button key={item.assetId} type="button" onClick={() => setSelected(item.assetId)}
              aria-pressed={selected === item.assetId}
              className="block w-full rounded-md border p-3 text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring aria-pressed:bg-accent">
              <span className="flex flex-wrap items-center justify-between gap-2"><strong>{item.assetName}</strong>
                <Badge variant={levelOf(item) === "core" ? "default" : "secondary"}>{levelOf(item) ? levels[levelOf(item)!] : statuses[item.importance.status]}</Badge>
              </span>
              <span className="mt-1 block text-xs text-muted-foreground">{item.assetId} · {item.appearanceCountLabel} {item.appearanceCount ?? "未知"} · {statuses[item.importance.status]}</span>
              <span className="mt-2 block text-sm">{item.importance.reason}</span>
            </button>)}
          </div>
          <div className="min-w-0 space-y-3 rounded-md border p-3">
            {!asset ? <p className="text-sm text-muted-foreground">选择资产，查看判断理由和原文依据。</p> : <>
              <h3 className="font-semibold">{asset.assetName}</h3>
              <p className="text-xs text-muted-foreground">{asset.importance.source === "external" ? "外部来源" : "模型评估"} · {statuses[asset.importance.status]}</p>
              {asset.importance.stale && <p role="status" className="text-sm">依据已变化，请复核当前等级。</p>}
              <p className="whitespace-pre-wrap text-sm">{asset.importance.reason || "尚无模型判断理由"}</p>
              <div className="flex flex-wrap gap-1">{asset.importance.tags.map((tag) => <Badge key={tag} variant="outline">{tag}</Badge>)}</div>
              {asset.importance.focus && <p className="whitespace-pre-wrap text-sm"><strong>制作关注点：</strong>{asset.importance.focus}</p>}
              <div aria-label="剧本原文依据" className="max-h-48 space-y-2 overflow-y-auto">
                {asset.evidence.map((item) => <details key={item.evidenceId} className="rounded border p-2 text-sm">
                  <summary className="cursor-pointer focus-visible:outline-2">{item.location}</summary>
                  <blockquote className="mt-2 whitespace-pre-wrap break-words">{item.text}</blockquote>
                </details>)}
                {!asset.evidence.length && <p className="text-xs text-muted-foreground">没有可展开的本项目原文依据。</p>}
              </div>
            </>}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  </ImportanceContext.Provider>
}

export function AssetImportanceLauncher() {
  const { show } = React.useContext(ImportanceContext)
  return <Button variant="outline" onClick={() => show()}>资产重要性与制作关注点</Button>
}
export function AssetImportanceBadge({ assetId }: { assetId: string }) {
  const { data, show } = React.useContext(ImportanceContext)
  const asset = data?.assets.find((item) => item.assetId === assetId)
  if (!asset) return null
  const level = levelOf(asset)
  const label = [level ? levels[level] : statuses[asset.importance.status],
    level && asset.importance.status === "needs_review" ? "待复核" : null,
    asset.importance.stale ? "依据已变化" : null].filter(Boolean).join(" · ")
  return <button type="button" className="rounded text-xs focus-visible:outline-2 focus-visible:outline-ring"
    onClick={(event) => { event.stopPropagation(); show(assetId) }} aria-label={`查看${asset.assetName}的重要性依据`}>
    <Badge variant={level === "core" ? "default" : "secondary"}>{label}</Badge>
  </button>
}
