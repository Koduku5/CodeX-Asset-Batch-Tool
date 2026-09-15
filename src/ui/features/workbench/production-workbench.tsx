import * as React from "react"
import { ArrowLeft, RefreshCw, Search, Undo2, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"

import { AlertDialog, AlertDialogContent, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, AlertDialogCancel } from "@/components/ui/alert-dialog"
import { ProductionContentEditor, ProductionStageControl, useProductionDrafts } from "./production-content-editors"
import { categories, type ProductionReview, type ProductionWorkbenchAsset, type ProductionWorkbenchIndexItem } from "./production-workbench-types"
import { useProductionReview } from "./use-production-review"
import { QueuePairRelationDialog, ReviewActionDialog, type QueuePairAsset, type ReviewEditorAction } from "./production-review-actions"
import { ProductionWorkbenchIndexList } from "./production-workbench-index-list"
import { useProductionWorkspace } from "./use-production-workspace"
import { ProductionWorkspaceCard } from "./production-workspace-card"
import { ProductionIndexReviewPanel } from "./production-index-review-panel"
import { ProductionWorkspaceEvidenceSide } from "./production-workspace-evidence-reader"
export type { ProductionWorkbenchAsset, ProductionWorkbenchData } from "./production-workbench-types"

export function ProductionWorkbench({ projectId, projectName, open, onOpenChange, returnFocusRef, onPublished }: {
  projectId: string | null; projectName: string | null; open: boolean; onOpenChange: (open: boolean) => void
  returnFocusRef?: React.RefObject<HTMLButtonElement | null>
  onPublished?: () => void
}) {
  const { data, index, error, loading, busy, notice, refresh, mutate, undo, writeProduction, lockProduction, canConfirmLock, workspaceChangeSet, loadReviewEditor } = useProductionReview(projectId, open)
  const contentDrafts = useProductionDrafts(projectId)
  const [confirmDiscard, setConfirmDiscard] = React.useState(false)
  const [mode, setMode] = React.useState<"review" | "queue">("queue")
  const [edit, setEdit] = React.useState<{ asset: ProductionWorkbenchAsset; assets: ProductionWorkbenchAsset[]; review: ProductionReview; initialIds: string[]; initialAction?: ReviewEditorAction; selectable?: boolean } | null>(null)
  const [editLoading, setEditLoading] = React.useState(false)
  const [pairIds, setPairIds] = React.useState<string[]>([])
  const [pairOpen, setPairOpen] = React.useState(false)
  const [compareSelection, setCompareSelection] = React.useState(false)
  const initialView = React.useRef(true)
  const [selected, setSelected] = React.useState<string | null>(null)
  const [selectionRequiresChoice, setSelectionRequiresChoice] = React.useState(false)
  const [query, setQuery] = React.useState("")
  const [category, setCategory] = React.useState("all")
  const detailPane = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => { setSelected(null); setSelectionRequiresChoice(false); setQuery(""); setCategory("all"); setEdit(null); setEditLoading(false); initialView.current = true }, [projectId, open])
  React.useEffect(() => {
    if (!index) return
    if (initialView.current) { setMode(index.review.cases.length ? "review" : "queue"); initialView.current = false }
    else if (!index.review.cases.length) setMode("queue")
  }, [index])
  const assets = data?.assets ?? []
  const queueItems: ProductionWorkbenchIndexItem[] = index?.items ?? assets.map((asset) => ({
    key: asset.key, assetId: asset.assetId, draftAssetId: asset.draftAssetId,
    assetName: asset.assetName, entityId: asset.entityId, entityName: asset.entityName,
    category: asset.category, sourceOrder: asset.sourceOrder, isReuse: asset.isReuse,
    reviewState: asset.identity?.decision === "pending" ? "pending" : "ready",
    productionState: data?.production?.assetsByKey[asset.key]?.state ?? null,
  }))
  const pairItems = pairIds.map((key) => queueItems.find((asset) => asset.key === key)).filter((asset): asset is ProductionWorkbenchIndexItem => !!asset)
  React.useEffect(() => { setPairIds([]); setPairOpen(false); setCompareSelection(false) }, [projectId, open])
  const visible = queueItems.filter((asset) => (category === "all" || asset.category === category)
    && (!query.trim() || `${asset.assetName} ${asset.entityName} ${asset.assetId ?? ""}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())))
  const currentItem = visible.find((asset) => asset.key === selected) ?? (selectionRequiresChoice ? undefined : visible[0])
  const current = assets.find((asset) => asset.key === currentItem?.key)
  const showPair = compareSelection && pairIds.length === 2
  const indexRevision = index?.projectId === projectId ? index.revision : null
  const selectedWorkspace = useProductionWorkspace(projectId, indexRevision, currentItem?.key ?? null, open, true, workspaceChangeSet)
  const pairWorkspaceA = useProductionWorkspace(projectId, indexRevision, pairIds[0] ?? null, open, false, workspaceChangeSet)
  const pairWorkspaceB = useProductionWorkspace(projectId, indexRevision, pairIds[1] ?? null, open, false, workspaceChangeSet)
  const pairWorkspaceValues = [pairWorkspaceA.workspace, pairWorkspaceB.workspace]
  const pairAssets = pairItems.map((item, position): QueuePairAsset => ({
    key: item.key, draftAssetId: item.draftAssetId, assetName: item.assetName, entityName: item.entityName,
    category: item.category, isReuse: item.isReuse,
    identity: pairWorkspaceValues[position]?.key === item.key ? pairWorkspaceValues[position]?.identity ?? null : null,
    productionNotes: pairWorkspaceValues[position]?.key === item.key ? pairWorkspaceValues[position]?.productionNotes ?? "" : "",
  }))
  const pairReady = pairIds.length === 2 && pairAssets.length === 2
    && pairWorkspaceValues.every((workspace, position) => workspace?.key === pairIds[position])
  const appliedMapping = React.useRef<string | null>(null)
  React.useEffect(() => {
    if (!workspaceChangeSet || appliedMapping.current === workspaceChangeSet.operationId) return
    appliedMapping.current = workspaceChangeSet.operationId
    const mappings = new Map(workspaceChangeSet.keyMappings.map(mapping => [mapping.fromKey, mapping]))
    const migrate = (key: string) => {
      const mapping = mappings.get(key)
      return mapping ? !mapping.ambiguous ? mapping.toKey : null : key
    }
    setSelected(currentKey => {
      if (!currentKey) return currentKey
      const next = migrate(currentKey)
      if (!next) setSelectionRequiresChoice(true)
      return next
    })
    setPairIds(current => current.flatMap(key => migrate(key) ?? []).filter((key, index, all) => all.indexOf(key) === index))
    for (const mapping of workspaceChangeSet.keyMappings) {
      if (!mapping.ambiguous && mapping.toKey && mapping.toKey !== mapping.fromKey) {
        contentDrafts.migrateAssetKey(mapping.fromKey, mapping.toKey)
      }
    }
  }, [contentDrafts, workspaceChangeSet])
  React.useEffect(() => { if (detailPane.current) detailPane.current.scrollTop = 0 }, [current?.key])
  const review = data?.review
  const reviewCount = index?.review.cases.length ?? review?.cases.length ?? 0
  const controlsDisabled = loading || busy || editLoading
  const openEditor = async (assetKey: string, options: { initialIds?: string[]; initialAction?: ReviewEditorAction; selectable?: boolean } = {}) => {
    setEditLoading(true)
    try {
      const editor = await loadReviewEditor(assetKey)
      if (editor) setEdit({ asset: editor.asset, assets: [editor.asset], review: editor.review,
        initialIds: options.initialIds ?? [editor.asset.draftAssetId!], initialAction: options.initialAction,
        selectable: options.selectable ?? true })
    } finally { setEditLoading(false) }
  }
  const selectQueueAsset = (asset: ProductionWorkbenchIndexItem, select = false) => {
    setSelected(asset.key)
    setSelectionRequiresChoice(false)
    setCompareSelection(select)
    if (!select || controlsDisabled) return
    setPairIds((previous) => {
      const existing = previous.filter((key) => queueItems.some((item) => item.key === key))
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
  const assetEditor = (workspace: NonNullable<typeof selectedWorkspace.workspace>, reload: () => Promise<void>) => data?.production ? <ProductionContentEditor
    key={workspace.key} title="制作说明" text={workspace.productionNotes}
    status={{ ...(workspace.production?.status ?? { state: "missing", canEdit: false, error: null }), ...(workspace.isReuse ? { canEdit: false } : {}) }}
    readOnlyReason={workspace.isReuse ? "复用资产沿用来源制作说明，当前季不能改写。" : undefined}
    draft={contentDrafts.drafts[`asset:${workspace.key}`]} busy={busy}
    onChange={(change) => contentDrafts.update(`asset:${workspace.key}`, { text: workspace.productionNotes }, change)}
    onDiscard={() => contentDrafts.discard(`asset:${workspace.key}`)}
    onSave={async () => {
      const key = `asset:${workspace.key}`
      const draft = contentDrafts.drafts[key]
      if (!draft) return false
      const saved = await writeProduction("asset", { assetKey: workspace.key, text: draft.text })
      if (saved) { contentDrafts.discard(key); await reload() }
      return saved
    }} /> : undefined
  return <Dialog open={open} onOpenChange={changeOpen}>
    <DialogContent className="studio-control-theme studio-workspace-theme studio-workspace-backdrop production-review-workspace dark flex h-dvh max-h-dvh w-screen max-w-none flex-col gap-0 overflow-hidden rounded-none border-0 p-0 sm:p-0" showCloseButton={false}
      onEscapeKeyDown={(event) => { if (event.target instanceof HTMLElement && (event.target.hasAttribute("data-queue-inline-edit") || event.target.closest(".evidence-reading-pane"))) event.preventDefault() }}
      onCloseAutoFocus={(event) => { if (returnFocusRef?.current) { event.preventDefault(); returnFocusRef.current.focus() } }}>
      <header className="studio-glass-panel flex shrink-0 flex-wrap items-center gap-x-6 gap-y-3 border-b bg-card/60 px-4 py-3 sm:px-6">
        <div className="min-w-0"><DialogTitle className="text-base">出图队列检查编辑</DialogTitle><DialogDescription className="mt-1 text-xs">{projectName || "当前项目"} · {index?.assetCount ?? assets.length} 个资产</DialogDescription></div>
        {(index || review) && <nav className="flex items-center gap-1 rounded-xl bg-muted/50 p-1" aria-label="队列核对视图">{!!reviewCount && <Button variant={mode === "review" ? "secondary" : "ghost"} size="sm" className="rounded-lg" aria-pressed={mode === "review"} onClick={() => setMode("review")}>待核对 <span className="ml-1 text-xs tabular-nums text-muted-foreground">{reviewCount}</span></Button>}<Button variant={mode === "queue" ? "secondary" : "ghost"} size="sm" className="rounded-lg" aria-pressed={mode === "queue"} onClick={() => setMode("queue")}>完整队列 <span className="ml-1 text-xs tabular-nums text-muted-foreground">{index?.assetCount ?? assets.length}</span></Button></nav>}
        <div className="ml-auto flex flex-wrap items-center gap-1">{review?.canEdit && <Button variant="ghost" size="sm" disabled={controlsDisabled || !review.canUndo} onClick={() => void undo()}><Undo2 />撤销</Button>}<Button variant="ghost" size="sm" disabled={controlsDisabled} onClick={() => void refresh()}><RefreshCw />刷新</Button>
          <Button variant="outline" size="sm" className="ml-2 rounded-lg" disabled={busy} onClick={() => changeOpen(false)}><ArrowLeft />返回监听</Button></div>
      </header>
      {notice && <p role="status" className="shrink-0 border-b px-4 py-2 text-sm text-muted-foreground">{notice}</p>}
      {error && <p role="alert" className="shrink-0 border-b px-4 py-3 text-sm text-destructive">{error}</p>}
      {loading && <p role="status" className="shrink-0 px-4 py-2 text-sm text-muted-foreground">正在读取完整制作资料…</p>}
      {mode === "review" && index?.review.cases.length ? <ProductionIndexReviewPanel review={index.review} canEdit={!!review?.canEdit}
        onOpenSides={(keys) => { setPairIds(keys.slice(0, 2)); setSelected(keys[0] ?? null); setCompareSelection(keys.length > 1); setMode("queue") }}
        onEdit={() => { const keys = index.review.cases[0]?.sideKeys ?? []; setPairIds(keys.slice(0, 2)); setSelected(keys[0] ?? null); setCompareSelection(keys.length > 1); setMode("queue") }} /> :
      <div className="production-queue-layout grid min-h-0 flex-1 grid-rows-[13rem_minmax(0,1fr)] overflow-hidden md:grid-cols-[15.5rem_minmax(0,1fr)] md:grid-rows-1">
        <aside className="studio-glass-panel flex min-h-0 min-w-0 flex-col border-b bg-card/25 md:border-r md:border-b-0" aria-label="完整队列目录">
          <div className="shrink-0 space-y-2 border-b p-3">
            <div className="flex items-center justify-between text-xs"><h2 className="font-semibold">资产清单</h2><span className="text-muted-foreground">{visible.length} / {index?.assetCount ?? assets.length}</span></div>
            <label className="relative block"><Search className="pointer-events-none absolute left-2.5 top-2.5 size-3.5 text-muted-foreground" /><Input aria-label="搜索制作队列" className="h-8 pl-8 text-xs" placeholder="名称或资产编号" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
            <select aria-label="制作队列类别" className="h-8 w-full rounded-md border bg-background px-2 text-xs" value={category} onChange={(event) => setCategory(event.target.value)}><option value="all">全部类别</option>{Object.entries(categories).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select>
          </div>
          <ProductionWorkbenchIndexList items={visible} currentKey={currentItem?.key ?? null} canEdit={!!review?.canEdit}
            selectedKeys={pairIds} loading={loading && !index} onSelect={selectQueueAsset} />
        </aside>
        <section className="studio-glass-panel production-queue-main flex min-h-0 min-w-0 flex-col overflow-hidden" aria-label="完整队列工作区">
          {data?.sourceKind === "external" && <p className="shrink-0 border-b bg-muted/15 px-4 py-3 text-sm text-muted-foreground">外部资产表未提供剧本原文。本页核对表内资料与制作说明，保存并锁定后再配置出图。</p>}
        {data?.production && (data.sourceKind !== "external" || data.production.world.text) && <details className="shrink-0 border-b px-4 py-3 sm:px-6"><summary className="cursor-pointer text-sm font-semibold">世界观总览{contentDrafts.drafts.world && <span className="ml-2 text-xs font-normal text-amber-300">未保存修改</span>}</summary><div className="max-h-[40dvh] overflow-y-auto py-4"><ProductionContentEditor title="世界观" text={data.production.world.text} genre={data.production.world.genre} status={data.production.world} draft={contentDrafts.drafts.world} busy={busy}
          onChange={(change) => contentDrafts.update("world", data.production!.world, change)} onSave={saveWorld} onDiscard={() => contentDrafts.discard("world")} /></div></details>}
        {!data?.production && data?.worldOverview?.text && <details className="border-b px-4 py-3"><summary className="cursor-pointer font-semibold">世界观总览</summary><p className="mt-3 max-h-80 overflow-auto whitespace-pre-wrap break-words text-sm leading-7">{data.worldOverview.text}</p></details>}

          <div data-evidence-workspace className="relative flex min-h-0 flex-1 overflow-hidden">
            <div ref={detailPane} className="min-h-0 min-w-0 flex-1 overflow-y-auto p-4">
              {currentItem && <div className={showPair ? "grid items-start gap-4 md:grid-cols-2" : "grid gap-4"} aria-label="完整队列资料卡">
                {(showPair ? [pairWorkspaceA, pairWorkspaceB] : [selectedWorkspace]).map((entry, position) => {
                  const workspace = entry.workspace
                  if (!workspace) return <div key={`${currentItem?.key ?? "empty"}-${position}`} role="status" className="rounded-xl border p-8 text-center text-sm text-muted-foreground">
                    {entry.error ? <><p role="alert" className="text-destructive">{entry.error}</p><Button className="mt-3" variant="outline" size="sm" onClick={() => void entry.refresh()}>重试所选资料</Button></>
                      : "正在准备所选资产资料…"}
                  </div>
                  const evidenceInvalidation = workspaceChangeSet?.evidence.invalidatedAssetKeys.includes(workspace.key)
                    ? workspaceChangeSet.operationId : "stable"
                  return <ProductionWorkspaceEvidenceSide key={`${workspace.key}:${evidenceInvalidation}`} projectId={projectId!} workspace={workspace}
                    placement={position === 0 && showPair ? "left" : "right"} paired={showPair}>{onRead => <div><ProductionWorkspaceCard workspace={{ ...workspace,
                      productionNotes: contentDrafts.drafts[`asset:${workspace.key}`]?.text ?? workspace.productionNotes }}
                      productionNotes={assetEditor(workspace, entry.refresh)} onRead={onRead} />
                      {review?.canEdit && assets.find(item => item.key === workspace.key) && <Button className="mt-3" variant="outline" size="sm" disabled={controlsDisabled}
                        onClick={() => void openEditor(workspace.key)}>修改身份与关系</Button>}
                    </div>}</ProductionWorkspaceEvidenceSide>
                })}
              </div>}
              {!loading && !currentItem && <p className="p-8 text-center text-sm text-muted-foreground">{queueItems.length ? "选择或筛选一个资产查看资料。" : "完成资产分析或导入外部资产表后，可在这里核对。"}</p>}
            </div>
          </div>
        {review?.canEdit && <div className="flex shrink-0 flex-wrap items-center gap-2 border-t bg-muted/15 px-3 py-2" aria-label="已选关系对象">
          <span className="text-xs text-muted-foreground">{pairItems.length ? `已选 ${pairItems.length} / 2` : "按住 Shift 单击选择"}</span>
          {pairItems.map((asset) => <span key={asset.key} className="inline-flex max-w-full items-center gap-1 rounded-lg border bg-background py-1 pl-2 text-xs"><button type="button" className="min-w-0 break-words text-left" onClick={() => { setQuery(""); setCategory("all"); setSelected(asset.key); setCompareSelection(false) }}>{asset.assetName}</button><Button type="button" variant="ghost" size="icon" className="size-6 shrink-0" aria-label={`取消选择：${asset.assetName}`} disabled={controlsDisabled} onClick={() => setPairIds((old) => old.filter((key) => key !== asset.key))}><X className="size-3" /></Button></span>)}
          <Button type="button" className="ml-auto" variant="outline" size="sm" disabled={controlsDisabled || !pairItems.length || pairItems.length === 2 && !pairReady} onClick={() => pairItems.length === 1 ? void openEditor(pairItems[0].key) : setPairOpen(true)}>{editLoading || pairItems.length === 2 && !pairReady ? "正在读取审核资料…" : "修正关系"}</Button>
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
      {edit && edit.review.canEdit && <ReviewActionDialog asset={edit.asset} assets={edit.assets} review={edit.review} initialIds={edit.initialIds} initialAction={edit.initialAction} selectable={edit.selectable} busy={controlsDisabled} mutationError={error} mutate={mutate} onClose={() => setEdit(null)} />}
      {pairOpen && review?.canEdit && pairReady && <QueuePairRelationDialog assets={[pairAssets[0], pairAssets[1]]} busy={controlsDisabled} mutationError={error} mutate={mutate} onClose={() => setPairOpen(false)} onEditAsset={(asset) => { setPairOpen(false); void openEditor(asset.key) }} />}
    </DialogContent>
  </Dialog>
}
