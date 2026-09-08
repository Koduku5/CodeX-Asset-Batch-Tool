import * as React from "react"
import { ArrowLeft, RefreshCw, Search, Undo2, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"

import { AlertDialog, AlertDialogContent, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, AlertDialogCancel } from "@/components/ui/alert-dialog"
import { ProductionContentEditor, ProductionStageControl, productionContentStates, useProductionDrafts } from "./production-content-editors"
import { AssetDetails } from "./production-workbench-evidence"
import { categories, type ProductionWorkbenchAsset } from "./production-workbench-types"
import { useProductionReview } from "./use-production-review"
import { ProductionReviewPanel } from "./production-review-panel"
import { QueuePairRelationDialog, ReviewActionDialog, type ReviewEditorAction } from "./production-review-actions"
import { ProductionQueueAssetHeader } from "./production-queue-asset-header"
export type { ProductionWorkbenchAsset, ProductionWorkbenchData } from "./production-workbench-types"

export function ProductionWorkbench({ projectId, projectName, open, onOpenChange, returnFocusRef, onPublished }: {
  projectId: string | null; projectName: string | null; open: boolean; onOpenChange: (open: boolean) => void
  returnFocusRef?: React.RefObject<HTMLButtonElement | null>
  onPublished?: () => void
}) {
  const { data, error, loading, busy, notice, refresh, mutate, undo, writeProduction, lockProduction, canConfirmLock } = useProductionReview(projectId, open)
  const contentDrafts = useProductionDrafts(projectId)
  const [confirmDiscard, setConfirmDiscard] = React.useState(false)
  const [mode, setMode] = React.useState<"review" | "queue">("queue")
  const [edit, setEdit] = React.useState<{ asset: ProductionWorkbenchAsset; initialIds: string[]; initialAction?: ReviewEditorAction; selectable?: boolean } | null>(null)
  const [pairIds, setPairIds] = React.useState<string[]>([])
  const [pairOpen, setPairOpen] = React.useState(false)
  const [deleteAsset, setDeleteAsset] = React.useState<ProductionWorkbenchAsset | null>(null)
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
  const pairAssets = pairIds.map((key) => assets.find((asset) => asset.key === key)).filter((asset): asset is ProductionWorkbenchAsset => !!asset)
  React.useEffect(() => { setPairIds([]); setPairOpen(false) }, [projectId, open])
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
  const selectQueueAsset = (asset: ProductionWorkbenchAsset, select = false) => {
    setSelected(asset.key)
    if (!select || !review?.canEdit || !asset.draftAssetId || controlsDisabled) return
    setPairIds((previous) => {
      const existing = previous.filter((key) => assets.some((item) => item.key === key))
      if (existing.includes(asset.key)) return existing.filter((key) => key !== asset.key)
      return existing.length < 2 ? [...existing, asset.key] : existing
    })
  }
  const changeOpen = (next: boolean) => {
    if (busy) return
    if (!next && contentDrafts.hasUnsaved) { setConfirmDiscard(true); return }
    onOpenChange(next)
  }
  const saveWorld = async () => {
    const draft = contentDrafts.drafts.world
    if (!draft) return false
    const saved = await writeProduction("world", { text: draft.text, genre: draft.genre })
    if (saved) contentDrafts.discard("world")
    return saved
  }
  const assetEditor = current && data?.production ? <ProductionContentEditor
    key={current.key} title="制作说明" text={current.productionNotes}
    status={{ ...(data.production.assetsByKey[current.key] ?? { state: "missing", canEdit: false, error: null }), ...(current.isReuse ? { canEdit: false } : {}) }}
    readOnlyReason={current.isReuse ? "复用资产沿用来源制作说明，当前季不能改写。" : undefined}
    draft={contentDrafts.drafts[`asset:${current.key}`]} busy={busy}
    onChange={(change) => contentDrafts.update(`asset:${current.key}`, { text: current.productionNotes }, change)}
    onDiscard={() => contentDrafts.discard(`asset:${current.key}`)}
    onSave={async () => {
      const key = `asset:${current.key}`
      const draft = contentDrafts.drafts[key]
      if (!draft) return false
      const saved = await writeProduction("asset", { assetKey: current.key, text: draft.text })
      if (saved) contentDrafts.discard(key)
      return saved
    }} /> : undefined
  return <Dialog open={open} onOpenChange={changeOpen}>
    <DialogContent className="studio-control-theme dark flex h-dvh max-h-dvh w-screen max-w-none flex-col gap-0 overflow-hidden rounded-none border-0 p-0 sm:p-0" showCloseButton={false}
      onEscapeKeyDown={(event) => { if (event.target instanceof HTMLElement && event.target.hasAttribute("data-queue-inline-edit")) event.preventDefault() }}
      onCloseAutoFocus={(event) => { if (returnFocusRef?.current) { event.preventDefault(); returnFocusRef.current.focus() } }}>
      <header className="flex shrink-0 flex-wrap items-center gap-x-6 gap-y-3 border-b bg-card/60 px-4 py-3 sm:px-6">
        <div className="min-w-0"><DialogTitle className="text-base">出图队列检查编辑</DialogTitle><DialogDescription className="mt-1 text-xs">{projectName || "当前项目"} · {assets.length} 个资产</DialogDescription></div>
        {review && <nav className="flex items-center gap-1 rounded-xl bg-muted/50 p-1" aria-label="队列核对视图">{!!review.cases.length && <Button variant={mode === "review" ? "secondary" : "ghost"} size="sm" className="rounded-lg" aria-pressed={mode === "review"} onClick={() => setMode("review")}>待核对 <span className="ml-1 text-xs tabular-nums text-muted-foreground">{review.cases.length}</span></Button>}<Button variant={mode === "queue" ? "secondary" : "ghost"} size="sm" className="rounded-lg" aria-pressed={mode === "queue"} onClick={() => setMode("queue")}>完整队列 <span className="ml-1 text-xs tabular-nums text-muted-foreground">{assets.length}</span></Button></nav>}
        <div className="ml-auto flex flex-wrap items-center gap-1">{review?.canEdit && <Button variant="ghost" size="sm" disabled={controlsDisabled || !review.canUndo} onClick={() => void undo()}><Undo2 />撤销</Button>}<Button variant="ghost" size="sm" disabled={controlsDisabled} onClick={() => void refresh()}><RefreshCw />刷新</Button>
          <Button variant="outline" size="sm" className="ml-2 rounded-lg" disabled={busy} onClick={() => changeOpen(false)}><ArrowLeft />返回监听</Button></div>
      </header>
      {notice && <p role="status" className="shrink-0 border-b px-4 py-2 text-sm text-muted-foreground">{notice}</p>}
      {error && <p role="alert" className="shrink-0 border-b px-4 py-3 text-sm text-destructive">{error}</p>}
      {loading && <p role="status" className="shrink-0 px-4 py-2 text-sm text-muted-foreground">正在读取完整制作资料…</p>}
      {mode === "review" && review?.cases.length ? <ProductionReviewPanel review={review} assets={assets} busy={controlsDisabled} mutate={mutate}
        onEdit={(asset, initialIds, initialAction) => setEdit({ asset, initialIds, initialAction })} onQueue={() => setMode("queue")} /> :
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        {data?.production && <details className="shrink-0 border-b px-4 py-3 sm:px-6"><summary className="cursor-pointer text-sm font-semibold">世界观总览{contentDrafts.drafts.world && <span className="ml-2 text-xs font-normal text-amber-300">未保存修改</span>}</summary><div className="py-4"><ProductionContentEditor title="世界观" text={data.production.world.text} genre={data.production.world.genre} status={data.production.world} draft={contentDrafts.drafts.world} busy={busy}
          onChange={(change) => contentDrafts.update("world", data.production!.world, change)} onSave={saveWorld} onDiscard={() => contentDrafts.discard("world")} /></div></details>}
        {!data?.production && data?.worldOverview?.text && <details className="border-b px-4 py-3"><summary className="cursor-pointer font-semibold">世界观总览</summary><p className="mt-3 max-h-80 overflow-auto whitespace-pre-wrap break-words text-sm leading-7">{data.worldOverview.text}</p></details>}
        <div className="flex shrink-0 flex-wrap items-center gap-3 border-b p-3">
          <label className="flex min-w-0 flex-1 items-center gap-2"><Search className="size-4 shrink-0 text-muted-foreground" /><Input aria-label="搜索制作队列" placeholder="搜索主体、造型或资产编号" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
          <select aria-label="制作队列类别" className="h-9 rounded-md border bg-background px-2 text-sm" value={category} onChange={(event) => setCategory(event.target.value)}><option value="all">全部类别</option>{Object.entries(categories).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select>
        </div>
        {review?.canEdit && <div className="flex shrink-0 flex-wrap items-center gap-2 border-b bg-muted/15 px-3 py-2" aria-label="已选关系对象">
          <span className="text-xs text-muted-foreground">{pairAssets.length ? `已选 ${pairAssets.length} / 2` : "按住 Shift 单击选择"}</span>
          {pairAssets.map((asset) => <span key={asset.key} className="inline-flex max-w-full items-center gap-1 rounded-lg border bg-background py-1 pl-2 text-xs"><button type="button" className="min-w-0 break-words text-left" onClick={() => { setQuery(""); setCategory("all"); setSelected(asset.key) }}>{asset.assetName}</button><Button type="button" variant="ghost" size="icon" className="size-6 shrink-0" aria-label={`取消选择：${asset.assetName}`} disabled={controlsDisabled} onClick={() => setPairIds((old) => old.filter((key) => key !== asset.key))}><X className="size-3" /></Button></span>)}
          <Button type="button" className="ml-auto" variant="outline" size="sm" disabled={controlsDisabled || !pairAssets.length} onClick={() => pairAssets.length === 1 ? setEdit({ asset: pairAssets[0], initialIds: [pairAssets[0].draftAssetId!], selectable: true }) : setPairOpen(true)}>修正关系</Button>
        </div>}
        {!loading && !error && !visible.length && <p className="p-10 text-center text-muted-foreground">{assets.length ? "当前筛选下没有资产。" : "还没有制作条目。完成资产分析或导入外部资产表后，可在这里核对。"}</p>}
        {!!visible.length && <div className="grid min-h-0 flex-1 md:grid-cols-[17rem_minmax(0,1fr)]">
          <nav className="max-h-64 space-y-4 overflow-y-auto border-b p-3 md:max-h-none md:border-r md:border-b-0" aria-label="主体与造型制作清单">
            {[...groups].map(([id, group]) => <section key={id}><h2 className="mb-2 px-2 text-sm font-semibold">{group.name} <span className="font-normal text-muted-foreground">{group.total} 种造型</span></h2>
              <div className="space-y-1">{group.assets.map((asset) => <div key={asset.key} className="flex items-start rounded-lg">
                <button type="button" aria-pressed={review?.canEdit ? pairIds.includes(asset.key) : current?.key === asset.key} onClick={(event) => selectQueueAsset(asset, event.shiftKey)} onKeyDown={(event) => {
                  if (event.shiftKey && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); selectQueueAsset(asset, true) }
                }} className="min-w-0 flex-1 rounded-lg border border-transparent p-3 text-left transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring aria-pressed:border-primary/50 aria-pressed:bg-primary/10">
                <span className="flex items-start justify-between gap-2"><strong className="min-w-0 break-words text-sm">{asset.assetName}</strong>{asset.isReuse && <span className="shrink-0 text-xs text-muted-foreground">复用</span>}</span>
                <span className="mt-1 block break-all text-xs text-muted-foreground">{asset.assetId ?? "待锁定编号"}</span>
                {data?.production?.assetsByKey[asset.key] && data.production.assetsByKey[asset.key].state !== "ready" && <span className="mt-1 block text-xs text-muted-foreground">制作说明 · {productionContentStates[data.production.assetsByKey[asset.key].state]}</span>}
              </button></div>)}</div>
            </section>)}
          </nav>
          <div ref={detailPane} className="min-w-0 overflow-y-auto">{current && <AssetDetails asset={current} productionNotesSlot={assetEditor} headerSlot={<ProductionQueueAssetHeader key={current.key} asset={current} canEdit={!!review?.canEdit} busy={controlsDisabled} mutate={mutate} onDelete={() => setDeleteAsset(current)} onRelation={(action) => setEdit({ asset: current, initialIds: [current.draftAssetId!], initialAction: action })} />} />}</div>
        </div>}
      </div>}
      {mode === "queue" && data?.production && <ProductionStageControl production={data.production} busy={controlsDisabled} hasUnsaved={contentDrafts.hasUnsaved} canConfirmLock={canConfirmLock} onGenerate={() => void writeProduction("generate")}
        onLock={async () => {
          if (contentDrafts.hasUnsaved || !await lockProduction()) return
          onOpenChange(false)
          onPublished?.()
        }} />}
      <AlertDialog open={confirmDiscard} onOpenChange={setConfirmDiscard}><AlertDialogContent className="studio-control-theme dark"><AlertDialogTitle>还有未保存的制作内容</AlertDialogTitle><AlertDialogDescription>返回后，这些未保存的世界观或制作说明修改会丢弃。可以先继续编辑并保存。</AlertDialogDescription><AlertDialogFooter><AlertDialogCancel>继续编辑</AlertDialogCancel><Button variant="destructive" onClick={() => { contentDrafts.discard(); setConfirmDiscard(false); onOpenChange(false) }}>放弃未保存修改并返回</Button></AlertDialogFooter></AlertDialogContent></AlertDialog>
      {edit && review?.canEdit && <ReviewActionDialog asset={edit.asset} assets={assets} review={review} initialIds={edit.initialIds} initialAction={edit.initialAction} selectable={edit.selectable} busy={controlsDisabled} mutationError={error} mutate={mutate} onClose={() => setEdit(null)} />}
      {pairOpen && review?.canEdit && pairAssets.length === 2 && <QueuePairRelationDialog assets={[pairAssets[0], pairAssets[1]]} busy={controlsDisabled} mutationError={error} mutate={mutate} onClose={() => setPairOpen(false)} onEditAsset={(asset) => { setPairOpen(false); setEdit({ asset, initialIds: [asset.draftAssetId!], selectable: true }) }} />}
      <AlertDialog open={!!deleteAsset} onOpenChange={(open) => { if (!open && !busy) setDeleteAsset(null) }}><AlertDialogContent className="studio-control-theme dark"><AlertDialogTitle>删除{deleteAsset?.assetName}？</AlertDialogTitle><AlertDialogDescription>仅从当前出图队列移除此项，保留剧本证据和系列历史。可以通过工作台的撤销恢复。</AlertDialogDescription>{error && <p role="alert" className="text-sm text-destructive">{error}</p>}<AlertDialogFooter><AlertDialogCancel disabled={busy}>取消</AlertDialogCancel><Button variant="destructive" disabled={busy || !review?.canEdit} onClick={async () => {
        if (deleteAsset?.draftAssetId && await mutate({ type: "delete", draftAssetId: deleteAsset.draftAssetId })) setDeleteAsset(null)
      }}>{busy ? "正在删除…" : "确认删除此项"}</Button></AlertDialogFooter></AlertDialogContent></AlertDialog>
    </DialogContent>
  </Dialog>
}
