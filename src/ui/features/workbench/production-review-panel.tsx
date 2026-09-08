import * as React from "react"
import { GitCompareArrows } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { IdentityReviewSide } from "./identity-review-side"
import type { ProductionWorkbenchAsset, ProductionReview, ReviewMutation, ReviewCase } from "./production-workbench-types"

const conflictNames: Record<string, string> = { identity: "身份待确认", visual: "造型待确认", visual_form: "造型待确认", name: "名称待确认", category: "类别待确认", entity: "实体归属待确认", alias: "别名待确认", duplicate: "可能重复", cross_season: "复用匹配待确认" }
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
  return { anchor, editable, assign, pairEditable, independent: pair && anchor ? { type: "keep_independent", draftAssetIds: [anchor.draftAssetId] } : null, otherName: other?.assetName ?? historical?.assetName ?? "",
    targetName: other?.entityName ?? historical?.assetName ?? "",
    disabledReason: !pair ? "请先保存明确的两方对照。" : !compatible ? "双方类别或实体归属尚不明确，暂不能直接归并。" : !pairEditable ? "对照对象来自历史来源；当前操作只修改正在处理的本季条目，不能合并来源造型。" : null }
}

export function ProductionReviewPanel({ review, assets, busy, mutate, onEdit, onQueue }: {
  review: ProductionReview; assets: ProductionWorkbenchAsset[]; busy: boolean; mutate: ReviewMutation
  onEdit: (asset: ProductionWorkbenchAsset, draftAssetIds: string[], initialAction?: "merge") => void; onQueue: () => void
}) {
  const [caseId, setCaseId] = React.useState(review.cases[0]?.caseId ?? "")
  const [counterpart, setCounterpart] = React.useState("")
  const previousIndex = React.useRef(0)
  const matchedIndex = review.cases.findIndex((item) => item.caseId === caseId)
  const currentIndex = matchedIndex >= 0 ? matchedIndex : Math.min(previousIndex.current, Math.max(0, review.cases.length - 1))
  const current = review.cases[currentIndex]
  React.useEffect(() => {
    previousIndex.current = currentIndex
    if (current && current.caseId !== caseId) setCaseId(current.caseId)
  }, [caseId, current, currentIndex])
  React.useEffect(() => setCounterpart(""), [current?.caseId])
  if (!current) return <div className="space-y-4 p-8 text-center"><p className="text-muted-foreground">疑点已处理，可以核对完整队列。</p><Button variant="outline" onClick={onQueue}>查看完整队列</Button></div>
  const actions = reviewCaseActions(review, current, assets)
  const anchor = actions.anchor
  const genuineComparison = current.sides.length >= 2
  return <div className="flex min-h-0 flex-1 flex-col">
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b p-4">
      <div className="flex flex-wrap items-center gap-3"><p className="text-sm font-medium" aria-live="polite">{review.cases.length === 1 ? "剩余 1 组" : `第 ${currentIndex + 1} 组 / 共 ${review.cases.length} 组`}</p>
        {review.cases.length > 1 && <nav className="flex gap-2" aria-label="逐组核对疑点"><Button variant="outline" size="sm" disabled={busy || currentIndex === 0} onClick={() => setCaseId(review.cases[currentIndex - 1].caseId)}>上一组</Button><Button variant="outline" size="sm" disabled={busy || currentIndex === review.cases.length - 1} onClick={() => setCaseId(review.cases[currentIndex + 1].caseId)}>下一组</Button></nav>}
      </div>
      <div className="flex flex-wrap gap-2">{current.conflictTypes.map((kind) => <Badge variant="outline" key={kind}>{conflictNames[kind] ?? "关系待核对"}</Badge>)}</div>
    </div>
    <p className="shrink-0 border-b px-4 py-2 text-sm text-muted-foreground">{current.reviewRationale || "原记录未保存具体疑点说明，可展开双方原文核对。"}</p>
    {!genuineComparison && <section className="space-y-3 border-b bg-muted/20 p-4" aria-label="补充明确对照对象">
      <p className="text-sm leading-6">{current.comparisonUnavailableReason || "这条疑点尚未保存另一方的真实对照资料。请选择需要比较的条目后再判断。"}</p>
      {review.canEdit && anchor && <div className="flex flex-wrap gap-2"><select aria-label="选择对照条目" className="min-h-10 min-w-0 flex-1 rounded-lg border bg-background px-3 text-sm" value={counterpart} onChange={(event) => setCounterpart(event.target.value)} disabled={busy}><option value="">从完整清单选择对照对象</option>{assets.filter((asset) => asset.draftAssetId && !current.draftAssetIds.includes(asset.draftAssetId)).map((asset) => <option key={asset.key} value={asset.draftAssetId!}>{asset.assetName} · {asset.entityName}</option>)}</select><Button variant="outline" disabled={busy || !counterpart} onClick={() => void mutate({ type: "compare", draftAssetId: anchor.draftAssetId, otherDraftAssetId: counterpart })}><GitCompareArrows />保存对照</Button></div>}
    </section>}
    <div className={`grid min-h-0 flex-1 overflow-y-auto ${genuineComparison ? "md:grid-cols-2" : "grid-cols-1"}`} aria-label="疑点双方资料对照">
      {current.sides.map((side) => {
        const isSubject = Boolean(anchor && side.draftAssetId === anchor.draftAssetId)
        return <div key={side.key} className={`min-h-0 min-w-0 border-b md:overflow-y-auto md:border-r md:last:border-r-0 ${isSubject ? "ring-2 ring-inset ring-primary/60" : ""}`}>
          <header className={`sticky top-0 z-10 border-b px-4 py-3 ${isSubject ? "bg-accent" : "bg-background"}`}><p className="whitespace-normal break-words text-sm font-semibold">{isSubject ? `正在处理：${anchor!.assetName}` : `对照对象：${side.assetName}`}</p>{!isSubject && !side.draftAssetId && <p className="mt-1 text-xs text-muted-foreground">历史来源 · 不修改来源资料</p>}</header>
          <IdentityReviewSide side={side} />
        </div>
      })}
    </div>
    {review.canEdit && <footer className="shrink-0 space-y-2 border-t bg-background p-3">
      {actions.assign && anchor && <p className="text-xs text-muted-foreground">认定同一实体后，“{anchor.assetName}”归入“{actions.targetName}”，各自造型保留。</p>}
      {actions.disabledReason && <p className="text-xs text-muted-foreground">{actions.disabledReason}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" className="h-auto min-h-9 max-w-full whitespace-normal break-words text-left" disabled={busy || !actions.independent} onClick={() => { if (actions.independent) void mutate(actions.independent) }}>将{anchor?.assetName ?? "当前条目"}保留为独立实体</Button>
        <Button variant="outline" className="h-auto min-h-9 max-w-full whitespace-normal break-words text-left" disabled={busy || !actions.assign} onClick={() => { if (actions.assign) void mutate(actions.assign) }}>将{anchor?.assetName ?? "当前条目"}归入{actions.targetName || "对照实体"}</Button>
        <Button className="h-auto min-h-9 max-w-full whitespace-normal break-words text-left" disabled={busy || !actions.pairEditable} onClick={() => { if (anchor) onEdit(anchor, current.draftAssetIds, "merge") }}>将{anchor?.assetName ?? "当前条目"}与{actions.otherName || "对照条目"}合并</Button>
      </div>
    </footer>}
  </div>
}
