import * as React from "react"
import "./production-review-panel.css"
import { GitCompareArrows, GitMerge, Split, Trash2, UserRoundCheck } from "lucide-react"
import { Button } from "@/components/ui/button"
import { AlertDialog, AlertDialogContent, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, AlertDialogCancel } from "@/components/ui/alert-dialog"
import { IdentityReviewSide } from "./identity-review-side"
import { ProductionReviewCaseList } from "./production-review-case-list"
import { ProductionEvidenceSide } from "./production-evidence-reader"
import { categories, type ProductionWorkbenchAsset, type ProductionReview, type ReviewMutation, type ReviewCase } from "./production-workbench-types"

export function reviewCaseActions(review: ProductionReview, current: ReviewCase, assets: ProductionWorkbenchAsset[]) {
  const editable = current.draftAssetIds.map((id) => assets.find((asset) => asset.draftAssetId === id)).filter((asset): asset is ProductionWorkbenchAsset => Boolean(asset))
  const anchor = editable[0]
  const other = editable[1]
  const pair = current.sides.length === 2
  const historical = current.sides.find((side) => !side.draftAssetId && side.entityId
    && review.entityTargets.some((entity) => entity.entityId === side.entityId && entity.category === anchor?.category))
  const compatible = Boolean(anchor && (other ? other.category === anchor.category : historical?.category === anchor.category))
  const assign = pair && compatible && anchor ? { type: "assign_entity", draftAssetId: anchor.draftAssetId,
    ...(other ? { targetDraftAssetId: other.draftAssetId } : { entityId: historical!.entityId }) } : null
  const pairEditable = pair && editable.length === 2 && compatible
  return { anchor, editable, assign, pairEditable, independent: anchor ? { type: "keep_independent", draftAssetIds: [anchor.draftAssetId] } : null, otherName: other?.assetName ?? historical?.assetName ?? "",
    targetName: other?.entityName ?? historical?.assetName ?? "",
    disabledReason: !pair ? "归入或合并前，请先保存明确的两方对照。" : !compatible ? "双方类别或实体归属尚不明确，暂不能直接归并。" : !pairEditable ? "对照对象来自历史来源；当前操作只修改正在处理的本季条目，不能合并来源造型。" : null }
}

export function ProductionReviewPanel({ review, assets, busy, mutate, onEdit, onQueue }: {
  review: ProductionReview; assets: ProductionWorkbenchAsset[]; busy: boolean; mutate: ReviewMutation
  onEdit: (asset: ProductionWorkbenchAsset, draftAssetIds: string[], initialAction?: "merge") => void; onQueue: () => void
}) {
  const [caseId, setCaseId] = React.useState(review.cases[0]?.caseId ?? "")
  const [deleteTarget, setDeleteTarget] = React.useState<{ id: string; name: string } | null>(null)
  const [deleting, setDeleting] = React.useState(false)
  const deletingRef = React.useRef(false)
  const [deleteError, setDeleteError] = React.useState("")
  const [counterpart, setCounterpart] = React.useState("")
  const previousIndex = React.useRef(0)
  const detailRef = React.useRef<HTMLDivElement>(null)
  const matchedIndex = review.cases.findIndex((item) => item.caseId === caseId)
  const currentIndex = matchedIndex >= 0 ? matchedIndex : Math.min(previousIndex.current, Math.max(0, review.cases.length - 1))
  const current = review.cases[currentIndex]
  React.useEffect(() => {
    previousIndex.current = currentIndex
    if (current && current.caseId !== caseId) setCaseId(current.caseId)
  }, [caseId, current, currentIndex])
  React.useEffect(() => setCounterpart(""), [current?.caseId])
  React.useEffect(() => { if (detailRef.current) detailRef.current.scrollTop = 0 }, [current?.caseId])
  if (!current) return <div className="space-y-4 p-8 text-center"><p className="text-muted-foreground">疑点已处理，可以核对完整队列。</p><Button variant="outline" onClick={onQueue}>查看完整队列</Button></div>
  const actions = reviewCaseActions(review, current, assets)
  const anchor = actions.anchor
  const genuineComparison = current.sides.length >= 2
  const deleteCurrent = async () => {
    if (!deleteTarget || busy || deletingRef.current) return
    deletingRef.current = true; setDeleting(true); setDeleteError("")
    try {
      if (await mutate({ type: "delete", draftAssetId: deleteTarget.id })) setDeleteTarget(null)
      else setDeleteError("删除未完成，请重试。当前确认窗口保持打开。")
    } catch { setDeleteError("删除未完成，请重试。当前确认窗口保持打开。") }
    finally { deletingRef.current = false; setDeleting(false) }
  }
  return <div className="production-review-layout flex min-h-0 flex-1 flex-col overflow-hidden bg-transparent md:flex-row">
    {review.cases.length > 1 && <ProductionReviewCaseList cases={review.cases} currentId={current.caseId} busy={busy || deleting} onSelect={setCaseId} />}
    <div ref={detailRef} className="min-h-0 min-w-0 flex-1 overflow-y-auto px-4 py-5 sm:p-6">
    <div className="w-full min-w-0 space-y-5">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap items-center gap-3"><p className="text-xs font-medium text-muted-foreground" aria-live="polite">{review.cases.length === 1 ? "剩余 1 组" : `第 ${currentIndex + 1} 组 / 共 ${review.cases.length} 组`}</p>
      </div>
    </div>
    <p className="-mt-2 text-xs leading-5 text-muted-foreground">{current.reviewRationale || "原记录未保存具体疑点说明，可查看双方原文核对。"}</p>
    {!genuineComparison && <section className="space-y-3 rounded-xl border bg-muted/20 p-4" aria-label="补充明确对照对象">
      <p className="text-sm leading-6">{current.comparisonUnavailableReason || "这条疑点尚未保存另一方的真实对照资料。请选择需要比较的条目后再判断。"}</p>
      {review.canEdit && anchor && <div className="flex flex-wrap gap-2"><select aria-label="选择对照条目" className="min-h-10 min-w-0 flex-1 rounded-lg border bg-background px-3 text-sm" value={counterpart} onChange={(event) => setCounterpart(event.target.value)} disabled={busy}><option value="">从完整清单选择对照对象</option>{assets.filter((asset) => asset.draftAssetId && !current.draftAssetIds.includes(asset.draftAssetId)).map((asset) => <option key={asset.key} value={asset.draftAssetId!}>{asset.assetName} · {asset.entityName}</option>)}</select><Button variant="outline" disabled={busy || !counterpart} onClick={() => void mutate({ type: "compare", draftAssetId: anchor.draftAssetId, otherDraftAssetId: counterpart })}><GitCompareArrows />保存对照</Button></div>}
    </section>}
    <div className={`grid items-start gap-4 lg:gap-5 ${genuineComparison ? "md:grid-cols-2" : "grid-cols-1"}`} aria-label="疑点双方资料对照">
      {current.sides.map((side, sideIndex) => {
        const isSubject = Boolean(anchor && side.draftAssetId === anchor.draftAssetId)
        return <ProductionEvidenceSide key={`${current.caseId}:${side.key}`} side={side} placement={sideIndex === 0 ? "left" : "right"}>{(onRead) => <section className={`production-comparison-card studio-glass-panel min-w-0 overflow-hidden rounded-2xl border bg-card shadow-sm ${isSubject ? "border-primary/30" : "border-border"}`}>
          <div className={`h-0.5 ${isSubject ? "bg-primary/70" : "bg-transparent"}`} />
          <IdentityReviewSide side={side} role={isSubject ? "subject" : "comparison"} onRead={onRead} />
        </section>}</ProductionEvidenceSide>
      })}
    </div>
    {review.canEdit && <footer className="space-y-3 pb-4" aria-label="审核处置">
      <div className="min-w-0 space-y-1"><h3 className="text-sm font-medium">确认这组关系</h3>{actions.disabledReason && <p className="text-xs text-muted-foreground">{actions.disabledReason}</p>}</div>
      {anchor && current.conflictTypes.includes("category") && <div className="flex flex-wrap items-center gap-3 rounded-lg border p-3 text-sm"><span>核对原文后，单独确认当前条目的类别；其他身份与造型疑点继续保留。</span><Button variant="outline" disabled={busy} onClick={() => void mutate({ type: "change_category", draftAssetId: anchor.draftAssetId, category: anchor.category })}>确认类别为{categories[anchor.category] ?? anchor.category}</Button></div>}
      <div className={`identity-review-decisions grid gap-3 sm:grid-cols-2 ${review.cases.length > 1 ? "2xl:grid-cols-4" : "xl:grid-cols-4"}`}>
        <Button variant="outline" className="h-auto min-h-24 w-full items-start justify-start gap-3 rounded-xl bg-card p-4 text-left whitespace-normal" disabled={busy || !actions.independent} onClick={() => { if (actions.independent) void mutate(actions.independent) }}><Split className="mt-0.5 size-4 shrink-0 text-muted-foreground" /><span className="min-w-0 space-y-1.5"><strong className="block text-sm font-semibold">{genuineComparison ? "不同实体" : "保持独立实体"}</strong><span className="block break-words text-xs font-normal leading-5 text-muted-foreground">将{anchor?.assetName ?? "当前条目"}保留为独立实体</span></span></Button>
        <Button variant="outline" className="h-auto min-h-24 w-full items-start justify-start gap-3 rounded-xl bg-card p-4 text-left whitespace-normal" disabled={busy || !actions.assign} onClick={() => { if (actions.assign) void mutate(actions.assign) }}><UserRoundCheck className="mt-0.5 size-4 shrink-0 text-muted-foreground" /><span className="min-w-0 space-y-1.5"><strong className="block text-sm font-semibold">同一实体，不同造型</strong><span className="block break-words text-xs font-normal leading-5 text-muted-foreground">将{anchor?.assetName ?? "当前条目"}归入{actions.targetName || "对照实体"}，各自造型保留</span></span></Button>
        <Button variant="outline" className="h-auto min-h-24 w-full items-start justify-start gap-3 rounded-xl bg-card p-4 text-left whitespace-normal" disabled={busy || !actions.pairEditable} onClick={() => { if (anchor) onEdit(anchor, current.draftAssetIds, "merge") }}><GitMerge className="mt-0.5 size-4 shrink-0 text-muted-foreground" /><span className="min-w-0 space-y-1.5"><strong className="block text-sm font-semibold">同一造型，合并</strong><span className="block break-words text-xs font-normal leading-5 text-muted-foreground">将{anchor?.assetName ?? "当前条目"}与{actions.otherName || "对照条目"}合并，选择保留项</span></span></Button>
        <Button variant="outline" className="h-auto min-h-24 w-full items-start justify-start gap-3 rounded-xl bg-card p-4 text-left whitespace-normal" aria-label={`删除「${anchor?.assetName ?? "当前条目"}」`} disabled={busy || deleting || !anchor?.draftAssetId} onClick={() => { if (anchor?.draftAssetId) { setDeleteError(""); setDeleteTarget({ id: anchor.draftAssetId, name: anchor.assetName }) } }}><Trash2 className="mt-0.5 size-4 shrink-0 text-destructive" /><span className="min-w-0 space-y-1.5"><strong className="block text-sm font-semibold">删除当前项</strong><span className="block break-words text-xs font-normal leading-5 text-muted-foreground">从队列删除「{anchor?.assetName ?? "当前条目"}」</span></span></Button>
      </div>
    </footer>}
    </div>
    </div>
    <AlertDialog open={Boolean(deleteTarget)} onOpenChange={(next) => { if (!next && !busy && !deleting) setDeleteTarget(null) }}>
      <AlertDialogContent className="studio-control-theme studio-workspace-theme dark">
        <AlertDialogTitle className="break-words">删除{deleteTarget?.name}？</AlertDialogTitle>
        <AlertDialogDescription>仅从当前出图队列移除此项。对照对象和剧本证据保留，删除后可以撤销。</AlertDialogDescription>
        {deleteError && <p role="alert" className="text-sm text-destructive">{deleteError}</p>}
        <AlertDialogFooter><AlertDialogCancel disabled={busy || deleting}>取消</AlertDialogCancel><Button variant="destructive" disabled={busy || deleting} onClick={() => void deleteCurrent()}>{deleting ? "正在删除…" : "确认删除"}</Button></AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </div>
}
