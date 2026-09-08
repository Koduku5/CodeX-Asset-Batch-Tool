import type { ReactNode } from "react"
import { FileText, Target } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { IdentityReviewSide, EvidenceDisclosure, EvidenceRows, type EvidenceReadKind } from "./identity-review-side"
import { ProductionQueueAssetHeader } from "./production-queue-asset-header"
import { levels, type ProductionWorkbenchAsset, type ReviewMutation } from "./production-workbench-types"

export function ProductionQueueAssetCard({ asset, canEdit, busy, mutate, productionNotes, onRead }: {
  asset: ProductionWorkbenchAsset; canEdit: boolean; busy: boolean; mutate: ReviewMutation; productionNotes?: ReactNode; onRead?: (kind: EvidenceReadKind) => void
}) {
  return <div className="studio-glass-panel production-asset-card min-w-0 self-start overflow-hidden rounded-2xl border bg-card" aria-label={`${asset.assetName} 资料详情`}>
    <IdentityReviewSide side={{ ...asset, candidateIds: asset.candidateIds ?? [] }} onRead={onRead}
      headerSlot={<ProductionQueueAssetHeader asset={asset} canEdit={canEdit} busy={busy} mutate={mutate} />}
      primaryEvidence={{ title: "主体与设定原文", items: asset.scriptEvidence, empty: "尚无已保存的设定原文。" }}>
      {asset.evidenceUnavailableReason && <p className="py-3 text-xs leading-6 text-muted-foreground">{asset.evidenceUnavailableReason}</p>}
      <EvidenceDisclosure title="重要性与制作关注点" count={asset.importanceEvidence.length} icon={Target} onRead={onRead ? () => onRead("importance") : undefined}>
        <div className="flex flex-wrap gap-2"><Badge variant="secondary">{asset.importance.level ? levels[asset.importance.level] ?? asset.importance.level : "未评估"}</Badge>{asset.importance.stale && <Badge variant="outline">依据已变化，待重新核对</Badge>}</div>
        <p className="whitespace-pre-wrap break-words text-sm leading-7">{asset.importance.reason || "尚无已保存的重要性结论。"}</p>
        <h3 className="text-sm font-medium">制作关注点</h3><p className="whitespace-pre-wrap break-words text-sm leading-7">{asset.importance.focus || "尚无已保存的制作关注点。"}</p>
        <EvidenceRows items={asset.importanceEvidence} empty="尚无可核对的重要性原文片段。" />
      </EvidenceDisclosure>
      <EvidenceDisclosure title="制作说明" icon={FileText}>
        {asset.referenceUnresolved && <p className="text-xs leading-6 text-muted-foreground">尚未确认制作参考，可在修正关系中选择同一实体的参考造型。</p>}
        {productionNotes ?? <p className="whitespace-pre-wrap break-words text-sm leading-7">{asset.productionNotes || "尚未生成制作说明。"}</p>}
      </EvidenceDisclosure>
    </IdentityReviewSide>
  </div>
}
