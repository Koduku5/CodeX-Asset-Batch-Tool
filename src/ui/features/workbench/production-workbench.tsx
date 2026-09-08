import * as React from "react"
import { ArrowLeft, RefreshCw, Search, Undo2, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"

import { AlertDialog, AlertDialogContent, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, AlertDialogCancel } from "@/components/ui/alert-dialog"
import { ProductionContentEditor, ProductionStageControl, productionContentStates, useProductionDrafts } from "./production-content-editors"
import { categories, type ProductionWorkbenchAsset } from "./production-workbench-types"
import { useProductionReview } from "./use-production-review"
import { ProductionReviewPanel } from "./production-review-panel"
import { QueuePairRelationDialog, ReviewActionDialog, type ReviewEditorAction } from "./production-review-actions"
import { ProductionQueueAssetCard } from "./production-queue-asset-card"
import { ProductionEvidenceSide } from "./production-evidence-reader"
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
  const [compareSelection, setCompareSelection] = React.useState(false)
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
  React.useEffect(() => { setPairIds([]); setPairOpen(false); setCompareSelection(false) }, [projectId, open])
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
  const showPair = compareSelection && pairAssets.length === 2
  React.useEffect(() => { if (detailPane.current) detailPane.current.scrollTop = 0 }, [current?.key])
  const review = data?.review
  const controlsDisabled = loading || busy
  const selectQueueAsset = (asset: ProductionWorkbenchAsset, select = false) => {
    setSelected(asset.key)
    setCompareSelection(select)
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
  const assetEditor = (asset: ProductionWorkbenchAsset) => data?.production ? <ProductionContentEditor
    key={asset.key} title="制作说明" text={asset.productionNotes}
    status={{ ...(data.production.assetsByKey[asset.key] ?? { state: "missing", canEdit: false, error: null }), ...(asset.isReuse ? { canEdit: false } : {}) }}
    readOnlyReason={asset.isReuse ? "复用资产沿用来源制作说明，当前季不能改写。" : undefined}
    draft={contentDrafts.drafts[`asset:${asset.key}`]} busy={busy}
    onChange={(change) => contentDrafts.update(`asset:${asset.key}`, { text: asset.productionNotes }, change)}
    onDiscard={() => contentDrafts.discard(`asset:${asset.key}`)}
    onSave={async () => {
      const key = `asset:${asset.key}`
      const draft = contentDrafts.drafts[key]
      if (!draft) return false
      const saved = await writeProduction("asset", { assetKey: asset.key, text: draft.text })
      if (saved) contentDrafts.discard(key)
      return saved
    }} /> : undefined
  return <Dialog open={open} onOpenChange={changeOpen}>
    <DialogContent className="studio-control-theme studio-workspace-theme studio-workspace-backdrop dark flex h-dvh max-h-dvh w-screen max-w-none flex-col gap-0 overflow-hidden rounded-none border-0 p-0 sm:p-0" showCloseButton={false}
      onEscapeKeyDown={(event) => { if (event.target instanceof HTMLElement && (event.target.hasAttribute("data-queue-inline-edit") || event.target.closest(".evidence-reading-pane"))) event.preventDefault() }}
      onCloseAutoFocus={(event) => { if (returnFocusRef?.current) { event.preventDefault(); returnFocusRef.current.focus() } }}>
      <header className="studio-glass-panel flex shrink-0 flex-wrap items-center gap-x-6 gap-y-3 border-b bg-card/60 px-4 py-3 sm:px-6">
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
      <div className="grid min-h-0 flex-1 grid-rows-[13rem_minmax(0,1fr)] overflow-hidden md:grid-cols-[15.5rem_minmax(0,1fr)] md:grid-rows-1">
        <aside className="studio-glass-panel flex min-h-0 min-w-0 flex-col border-b bg-card/25 md:border-r md:border-b-0" aria-label="完整队列目录">
          <div className="shrink-0 space-y-2 border-b p-3">
            <div className="flex items-center justify-between text-xs"><h2 className="font-semibold">资产清单</h2><span className="text-muted-foreground">{visible.length} / {assets.length}</span></div>
            <label className="relative block"><Search className="pointer-events-none absolute left-2.5 top-2.5 size-3.5 text-muted-foreground" /><Input aria-label="搜索制作队列" className="h-8 pl-8 text-xs" placeholder="名称或资产编号" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
            <select aria-label="制作队列类别" className="h-8 w-full rounded-md border bg-background px-2 text-xs" value={category} onChange={(event) => setCategory(event.target.value)}><option value="all">全部类别</option>{Object.entries(categories).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select>
          </div>
          <nav className="min-h-0 flex-1 space-y-3 overflow-y-auto p-2" aria-label="主体与造型制作清单">
            {[...groups].map(([id, group]) => <section key={id}><h3 className="mb-1 flex items-center justify-between gap-2 px-2 text-xs font-semibold"><span className="min-w-0 break-words">{group.name}</span><span className="shrink-0 font-normal text-muted-foreground">{group.total} 种造型</span></h3>
              <div className="space-y-1">{group.assets.map((asset) => <button key={asset.key} type="button"
                aria-current={current?.key === asset.key ? "true" : undefined} aria-pressed={!!review?.canEdit && pairIds.includes(asset.key)}
                onClick={(event) => selectQueueAsset(asset, event.shiftKey)} onKeyDown={(event) => {
                  if (event.shiftKey && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); selectQueueAsset(asset, true) }
                }} className="block w-full min-w-0 rounded-lg border border-transparent px-2.5 py-2 text-left transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring aria-[current=true]:border-l-foreground/70 aria-[current=true]:bg-muted/40 aria-pressed:border-primary/50 aria-pressed:bg-primary/10">
                <span className="flex items-start justify-between gap-2"><strong className="min-w-0 break-words text-[13px] leading-5">{asset.assetName}</strong>{review?.canEdit && pairIds.includes(asset.key) && <span className="shrink-0 rounded bg-primary/10 px-1 text-[10px] leading-5 text-primary">已选</span>}</span>
                <span className="mt-0.5 block break-all text-[11px] leading-4 text-muted-foreground">{asset.assetId ?? "待锁定编号"}{asset.isReuse ? " · 复用" : ""}</span>
                {data?.production?.assetsByKey[asset.key] && data.production.assetsByKey[asset.key].state !== "ready" && <span className="mt-0.5 block text-[11px] text-muted-foreground">制作说明 · {productionContentStates[data.production.assetsByKey[asset.key].state]}</span>}
              </button>)}</div>
            </section>)}
            {!loading && !visible.length && <p className="px-2 py-4 text-xs leading-6 text-muted-foreground">{assets.length ? "当前筛选下没有资产。" : "暂无制作条目。"}</p>}
          </nav>
        </aside>
        <section className="flex min-h-0 min-w-0 flex-col overflow-hidden" aria-label="完整队列工作区">
          {data?.sourceKind === "external" && <p className="shrink-0 border-b bg-muted/15 px-4 py-3 text-sm text-muted-foreground">外部资产表未提供剧本原文。本页核对表内资料与制作说明，保存并锁定后再配置出图。</p>}
        {data?.production && (data.sourceKind !== "external" || data.production.world.text) && <details className="shrink-0 border-b px-4 py-3 sm:px-6"><summary className="cursor-pointer text-sm font-semibold">世界观总览{contentDrafts.drafts.world && <span className="ml-2 text-xs font-normal text-amber-300">未保存修改</span>}</summary><div className="max-h-[40dvh] overflow-y-auto py-4"><ProductionContentEditor title="世界观" text={data.production.world.text} genre={data.production.world.genre} status={data.production.world} draft={contentDrafts.drafts.world} busy={busy}
          onChange={(change) => contentDrafts.update("world", data.production!.world, change)} onSave={saveWorld} onDiscard={() => contentDrafts.discard("world")} /></div></details>}
        {!data?.production && data?.worldOverview?.text && <details className="border-b px-4 py-3"><summary className="cursor-pointer font-semibold">世界观总览</summary><p className="mt-3 max-h-80 overflow-auto whitespace-pre-wrap break-words text-sm leading-7">{data.worldOverview.text}</p></details>}

          <div data-evidence-workspace className="relative flex min-h-0 flex-1 overflow-hidden">
            <div ref={detailPane} className="min-h-0 min-w-0 flex-1 overflow-y-auto p-4">
              <div className={showPair ? "grid items-start gap-4 md:grid-cols-2" : "grid gap-4"} aria-label="完整队列资料卡">
                {(showPair ? pairAssets : current ? [current] : []).map((asset, sideIndex) => <ProductionEvidenceSide key={asset.key} scope="workspace" paired={showPair} placement={showPair && sideIndex === 0 ? "left" : "right"} includeProduction side={{ ...asset, identityEvidence: asset.scriptEvidence, productionNotes: contentDrafts.drafts[`asset:${asset.key}`]?.text ?? asset.productionNotes }}>{(onRead) =>
                  <ProductionQueueAssetCard asset={asset} canEdit={!!review?.canEdit} busy={controlsDisabled} mutate={mutate} productionNotes={assetEditor(asset)} onRead={onRead} />
                }</ProductionEvidenceSide>)}
              </div>
              {!loading && !current && <p className="p-8 text-center text-sm text-muted-foreground">{assets.length ? "选择或筛选一个资产查看资料。" : "完成资产分析或导入外部资产表后，可在这里核对。"}</p>}
            </div>
          </div>
        {review?.canEdit && <div className="flex shrink-0 flex-wrap items-center gap-2 border-t bg-muted/15 px-3 py-2" aria-label="已选关系对象">
          <span className="text-xs text-muted-foreground">{pairAssets.length ? `已选 ${pairAssets.length} / 2` : "按住 Shift 单击选择"}</span>
          {pairAssets.map((asset) => <span key={asset.key} className="inline-flex max-w-full items-center gap-1 rounded-lg border bg-background py-1 pl-2 text-xs"><button type="button" className="min-w-0 break-words text-left" onClick={() => { setQuery(""); setCategory("all"); setSelected(asset.key); setCompareSelection(false) }}>{asset.assetName}</button><Button type="button" variant="ghost" size="icon" className="size-6 shrink-0" aria-label={`取消选择：${asset.assetName}`} disabled={controlsDisabled} onClick={() => setPairIds((old) => old.filter((key) => key !== asset.key))}><X className="size-3" /></Button></span>)}
          <Button type="button" className="ml-auto" variant="outline" size="sm" disabled={controlsDisabled || !pairAssets.length} onClick={() => pairAssets.length === 1 ? setEdit({ asset: pairAssets[0], initialIds: [pairAssets[0].draftAssetId!], selectable: true }) : setPairOpen(true)}>修正关系</Button>
        </div>}
        </section>
      </div>}
      {mode === "queue" && data?.production && <ProductionStageControl production={data.production} busy={controlsDisabled} hasUnsaved={contentDrafts.hasUnsaved} canConfirmLock={canConfirmLock} onGenerate={() => void writeProduction("generate")}
        onLock={async () => {
          if (contentDrafts.hasUnsaved || !await lockProduction()) return
          onOpenChange(false)
          onPublished?.()
        }} />}
      <AlertDialog open={confirmDiscard} onOpenChange={setConfirmDiscard}><AlertDialogContent className="studio-control-theme studio-workspace-theme dark"><AlertDialogTitle>还有未保存的制作内容</AlertDialogTitle><AlertDialogDescription>返回后，这些未保存的世界观或制作说明修改会丢弃。可以先继续编辑并保存。</AlertDialogDescription><AlertDialogFooter><AlertDialogCancel>继续编辑</AlertDialogCancel><Button variant="destructive" onClick={() => { contentDrafts.discard(); setConfirmDiscard(false); onOpenChange(false) }}>放弃未保存修改并返回</Button></AlertDialogFooter></AlertDialogContent></AlertDialog>
      {edit && review?.canEdit && <ReviewActionDialog asset={edit.asset} assets={assets} review={review} initialIds={edit.initialIds} initialAction={edit.initialAction} selectable={edit.selectable} busy={controlsDisabled} mutationError={error} mutate={mutate} onClose={() => setEdit(null)} />}
      {pairOpen && review?.canEdit && pairAssets.length === 2 && <QueuePairRelationDialog assets={[pairAssets[0], pairAssets[1]]} busy={controlsDisabled} mutationError={error} mutate={mutate} onClose={() => setPairOpen(false)} onEditAsset={(asset) => { setPairOpen(false); setEdit({ asset, initialIds: [asset.draftAssetId!], selectable: true }) }} />}
    </DialogContent>
  </Dialog>
}
