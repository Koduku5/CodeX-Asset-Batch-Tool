import * as React from "react"
import { ArrowLeft, RefreshCw, Search, Settings2, Undo2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"

import { AssetDetails } from "./production-workbench-evidence"
import { categories, type ProductionWorkbenchAsset } from "./production-workbench-types"
import { useProductionReview } from "./use-production-review"
import { ProductionReviewPanel } from "./production-review-panel"
import { ReviewActionDialog } from "./production-review-actions"
export type { ProductionWorkbenchAsset, ProductionWorkbenchData } from "./production-workbench-types"

export function ProductionWorkbench({ projectId, projectName, open, onOpenChange, returnFocusRef }: {
  projectId: string | null; projectName: string | null; open: boolean; onOpenChange: (open: boolean) => void
  returnFocusRef?: React.RefObject<HTMLButtonElement | null>
}) {
  const { data, error, loading, busy, notice, refresh, mutate, undo, initialize } = useProductionReview(projectId, open)
  const [mode, setMode] = React.useState<"review" | "queue">("queue")
  const [edit, setEdit] = React.useState<{ asset: ProductionWorkbenchAsset; initialIds: string[]; initialAction?: "merge" } | null>(null)
  const initialView = React.useRef(true)
  const [selected, setSelected] = React.useState<string | null>(null)
  const [query, setQuery] = React.useState("")
  const [category, setCategory] = React.useState("all")
  const detailPane = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => { setSelected(null); setQuery(""); setCategory("all"); setEdit(null); initialView.current = true }, [projectId, open])
  React.useEffect(() => {
    if (!data) return
    if (initialView.current) { setMode(data.review?.cases.length ? "review" : "queue"); initialView.current = false }
    else if (!data.review?.cases.length) setMode("queue")
  }, [data])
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
  const review = data?.review
  const controlsDisabled = loading || busy
  return <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next) }}>
    <DialogContent className="studio-control-theme dark flex h-dvh max-h-dvh w-screen max-w-none flex-col gap-0 overflow-hidden rounded-none border-0 p-0 sm:p-0" showCloseButton={false}
      onCloseAutoFocus={(event) => { if (returnFocusRef?.current) { event.preventDefault(); returnFocusRef.current.focus() } }}>
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b p-4">
        <div><DialogTitle>出图队列检查编辑</DialogTitle><DialogDescription className="mt-2">{projectName || "当前项目"} · {assets.length} 个资产</DialogDescription></div>
        <div className="flex flex-wrap gap-2">{review?.canEdit && <Button variant="outline" size="sm" disabled={controlsDisabled || !review.canUndo} onClick={() => void undo()}><Undo2 />撤销上一步</Button>}<Button variant="outline" size="sm" disabled={controlsDisabled} onClick={() => void refresh()}><RefreshCw />刷新资料</Button>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => onOpenChange(false)}><ArrowLeft />返回监听</Button></div>
      </header>
      {review?.canInitialize && <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b p-4"><p className="text-sm text-muted-foreground">先进入人工核对，可在完整资料中处理身份与造型关系。</p><Button disabled={controlsDisabled} onClick={() => { initialView.current = true; void initialize() }}>开始人工核对</Button></div>}
      {review && <nav className="flex shrink-0 gap-2 border-b px-4 py-3" aria-label="队列核对视图">{!!review.cases.length && <Button variant={mode === "review" ? "default" : "outline"} size="sm" aria-pressed={mode === "review"} onClick={() => setMode("review")}>待核对 · {review.cases.length}</Button>}<Button variant={mode === "queue" ? "default" : "outline"} size="sm" aria-pressed={mode === "queue"} onClick={() => setMode("queue")}>完整队列 · {assets.length}</Button></nav>}
      {notice && <p role="status" className="shrink-0 border-b px-4 py-2 text-sm text-muted-foreground">{notice}</p>}
      {error && <p role="alert" className="shrink-0 border-b px-4 py-3 text-sm text-destructive">{error}</p>}
      {loading && <p role="status" className="shrink-0 px-4 py-2 text-sm text-muted-foreground">正在读取完整制作资料…</p>}
      {mode === "review" && review?.cases.length ? <ProductionReviewPanel review={review} assets={assets} busy={controlsDisabled} mutate={mutate}
        onEdit={(asset, initialIds, initialAction) => setEdit({ asset, initialIds, initialAction })} onQueue={() => setMode("queue")} /> :
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        {data?.worldOverview?.text && <details className="border-b px-4 py-3"><summary className="cursor-pointer font-semibold">世界观总览</summary><p className="mt-3 max-h-80 overflow-auto whitespace-pre-wrap break-words text-sm leading-7">{data.worldOverview.text}</p></details>}
        <div className="flex shrink-0 flex-wrap items-center gap-3 border-b p-3">
          <label className="flex min-w-0 flex-1 items-center gap-2"><Search className="size-4 shrink-0 text-muted-foreground" /><Input aria-label="搜索制作队列" placeholder="搜索主体、造型或资产编号" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
          <select aria-label="制作队列类别" className="h-9 rounded-md border bg-background px-2 text-sm" value={category} onChange={(event) => setCategory(event.target.value)}><option value="all">全部类别</option>{Object.entries(categories).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select>
        </div>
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
          <div ref={detailPane} className="min-w-0 overflow-y-auto">{current && <>{review?.canEdit && current.draftAssetId && <div className="sticky top-0 z-10 flex justify-end border-b bg-background px-4 py-2"><Button variant="outline" size="sm" disabled={controlsDisabled} onClick={() => setEdit({ asset: current, initialIds: [] })}><Settings2 />修正关系</Button></div>}<AssetDetails asset={current} /></>}</div>
        </div>}
      </div>}
      {edit && review?.canEdit && <ReviewActionDialog asset={edit.asset} assets={assets} review={review} initialIds={edit.initialIds} initialAction={edit.initialAction} busy={controlsDisabled} mutationError={error} mutate={mutate} onClose={() => setEdit(null)} />}
    </DialogContent>
  </Dialog>
}
