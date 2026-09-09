import type { ReactNode } from "react"
import { Button } from "@/components/ui/button"
import type { OpenEvidenceReader } from "./production-evidence-reader"
import { ProductionQueueAssetHeader } from "./production-queue-asset-header"
import type { ProductionWorkbenchAsset, ReviewMutation } from "./production-workbench-types"

export function ProductionQueueAssetCard({ asset, canEdit, busy, mutate, productionNotes, onRead }: {
  asset: ProductionWorkbenchAsset; canEdit: boolean; busy: boolean; mutate: ReviewMutation; productionNotes?: ReactNode; onRead?: OpenEvidenceReader
}) {
  return <article className="production-asset-overview min-w-0 space-y-6 px-1 py-2 sm:px-2" aria-label={`${asset.assetName} 资料详情`}>
    <ProductionQueueAssetHeader asset={asset} canEdit={canEdit} busy={busy} mutate={mutate} onRead={onRead} />
    <section className="space-y-3" aria-label="造型描述">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-sm font-semibold">造型描述</h3>
        {onRead && <Button variant="outline" size="sm" aria-label="详情：查看造型原文证据" onClick={() => onRead("visual")}>详情</Button>}
      </div>
      <div className="studio-work-surface"><p className="whitespace-pre-wrap break-words text-sm leading-7">{(asset.visualDescription ?? asset.scriptSetting) || "剧本未提供明确的造型描述。"}</p></div>
      {asset.evidenceUnavailableReason && <p className="text-xs leading-6 text-muted-foreground">{asset.evidenceUnavailableReason}</p>}
    </section>
    <section className="space-y-3" aria-label="制作说明">
      {asset.referenceUnresolved && <p className="text-xs leading-6 text-muted-foreground">尚未确认制作参考，可在修正关系中选择同一实体的参考造型。</p>}
      {productionNotes ?? <><h3 className="text-sm font-semibold">制作说明</h3><div className="studio-work-surface"><p className="whitespace-pre-wrap break-words text-sm leading-7">{asset.productionNotes || "尚未生成制作说明。"}</p></div></>}
    </section>
  </article>
}
