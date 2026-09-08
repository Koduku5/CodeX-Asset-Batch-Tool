import * as React from "react"
import { GitCompareArrows } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { AssetDetails } from "./production-workbench-evidence"
import type { ProductionWorkbenchAsset, ProductionReview, ReviewMutation, ReviewSide, ReviewCase } from "./production-workbench-types"

const conflictNames: Record<string, string> = { identity: "身份待确认", visual: "造型待确认", visual_form: "造型待确认", name: "名称待确认", category: "类别待确认", entity: "实体归属待确认", alias: "别名待确认", duplicate: "可能重复", cross_season: "复用匹配待确认" }
export function reviewSideAsset(side: ReviewSide, assets: ProductionWorkbenchAsset[]): ProductionWorkbenchAsset {
  const current = side.draftAssetId ? assets.find((asset) => asset.draftAssetId === side.draftAssetId) : null
  return { key: side.key, assetId: current?.assetId ?? null, draftAssetId: side.draftAssetId,
    entityId: side.entityId ?? current?.entityId ?? side.key, entityName: current?.entityName ?? "待确认归属",
    assetName: side.assetName, category: side.category, sourceOrder: current?.sourceOrder ?? 0,
    isReuse: current?.isReuse ?? false, productionNotes: current?.productionNotes ?? "",
    scriptSetting: side.scriptSetting, occurrences: side.occurrences, scriptEvidence: side.scriptEvidence,
    importance: side.importance, importanceEvidence: side.importanceEvidence,
    evidenceUnavailableReason: side.evidenceUnavailableReason ?? current?.evidenceUnavailableReason ?? null, candidateIds: side.candidateIds,
    identity: current?.identity, candidates: current?.candidates,
    referenceVisualId: current?.referenceVisualId, referenceVisualVersion: current?.referenceVisualVersion, referenceUnresolved: current?.referenceUnresolved,
  }
}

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
  return { anchor, editable, assign, pairEditable,
    targetName: other?.entityName ?? historical?.assetName ?? "",
    disabledReason: !pair ? "请先保存明确的两方对照。" : !compatible ? "双方类别或实体归属尚不明确，暂不能直接归并。" : !pairEditable ? "对照包含历史来源；不能拆改来源实体或合并来源造型。" : null }
}

export function ProductionReviewPanel({ review, assets, busy, mutate, onEdit, onQueue }: {
  review: ProductionReview; assets: ProductionWorkbenchAsset[]; busy: boolean; mutate: ReviewMutation
  onEdit: (asset: ProductionWorkbenchAsset, draftAssetIds: string[], initialAction?: "merge") => void; onQueue: () => void
}) {
  const [caseId, setCaseId] = React.useState(review.cases[0]?.caseId ?? "")
  const [counterpart, setCounterpart] = React.useState("")
  const current = review.cases.find((item) => item.caseId === caseId) ?? review.cases[0]
  React.useEffect(() => setCounterpart(""), [current?.caseId])
  if (!current) return <div className="space-y-4 p-8 text-center"><p className="text-muted-foreground">疑点已处理，可以核对完整队列。</p><Button variant="outline" onClick={onQueue}>查看完整队列</Button></div>
  const actions = reviewCaseActions(review, current, assets)
  const anchor = actions.anchor
  const genuineComparison = current.sides.length >= 2
  return <div className="flex min-h-0 flex-1 flex-col">
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b p-4">
      <label className="min-w-0 flex-1 space-y-2 text-sm font-medium">当前疑点<select aria-label="选择审核疑点" className="block min-h-10 w-full rounded-lg border bg-background px-3 text-sm" value={current.caseId} onChange={(event) => setCaseId(event.target.value)} disabled={busy}>{review.cases.map((item, index) => <option key={item.caseId} value={item.caseId}>{index + 1}. {item.sides.map((side) => side.assetName).join(" / ") || "待确认条目"}</option>)}</select></label>
      <div className="flex flex-wrap gap-2 pt-5">{current.conflictTypes.map((kind) => <Badge variant="outline" key={kind}>{conflictNames[kind] ?? "关系待核对"}</Badge>)}</div>
    </div>
    {!genuineComparison && <section className="space-y-3 border-b bg-muted/20 p-4" aria-label="补充明确对照对象">
      <p className="text-sm leading-6">{current.comparisonUnavailableReason || "这条疑点尚未保存另一方的真实对照资料。请选择需要比较的条目后再判断。"}</p>
      {review.canEdit && anchor && <div className="flex flex-wrap gap-2"><select aria-label="选择对照条目" className="min-h-10 min-w-0 flex-1 rounded-lg border bg-background px-3 text-sm" value={counterpart} onChange={(event) => setCounterpart(event.target.value)} disabled={busy}><option value="">从完整清单选择对照对象</option>{assets.filter((asset) => asset.draftAssetId && !current.draftAssetIds.includes(asset.draftAssetId)).map((asset) => <option key={asset.key} value={asset.draftAssetId!}>{asset.assetName} · {asset.entityName}</option>)}</select><Button variant="outline" disabled={busy || !counterpart} onClick={() => void mutate({ type: "compare", draftAssetId: anchor.draftAssetId, otherDraftAssetId: counterpart })}><GitCompareArrows />保存对照</Button></div>}
    </section>}
    <div className={`grid min-h-0 flex-1 overflow-y-auto ${genuineComparison ? "md:grid-cols-2" : "grid-cols-1"}`} aria-label="疑点双方资料对照">
      {current.sides.map((side, index) => <div key={side.key} className="min-h-0 min-w-0 border-b md:overflow-y-auto md:border-r md:last:border-r-0"><header className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b bg-background px-4 py-3"><span className="text-sm font-semibold">{genuineComparison ? `对照 ${index + 1}` : "待核对条目"}</span></header><AssetDetails asset={reviewSideAsset(side, assets)} /></div>)}
    </div>
    {review.canEdit && <footer className="shrink-0 space-y-2 border-t bg-background p-3">
      {actions.assign && anchor && <p className="text-xs text-muted-foreground">认定同一实体后，“{anchor.assetName}”归入“{actions.targetName}”，各自造型保留。</p>}
      {actions.disabledReason && <p className="text-xs text-muted-foreground">{actions.disabledReason}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" disabled={busy || !actions.pairEditable} onClick={() => void mutate({ type: "keep_independent", draftAssetIds: actions.editable.map((asset) => asset.draftAssetId) })}>不同实体</Button>
        <Button variant="outline" disabled={busy || !actions.assign} onClick={() => { if (actions.assign) void mutate(actions.assign) }}>同一实体、不同造型</Button>
        <Button disabled={busy || !actions.pairEditable} onClick={() => { if (anchor) onEdit(anchor, current.draftAssetIds, "merge") }}>合并为同一造型</Button>
      </div>
    </footer>}
  </div>
}
