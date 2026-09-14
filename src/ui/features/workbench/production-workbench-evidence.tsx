import type { ReactNode } from "react"
import { Badge } from "@/components/ui/badge"
import { categories, levels, type Evidence, type ProductionWorkbenchAsset } from "./production-workbench-types"

export function EvidenceList({ title, items, empty }: { title: string; items: Evidence[]; empty: string }) {
  return <details className="group rounded-lg border" aria-label={title}>
    <summary className="cursor-pointer rounded-lg px-3 py-3 font-semibold focus-visible:outline-2 focus-visible:outline-ring">{title} <span className="ml-2 text-sm font-normal text-muted-foreground">{items.length} 条</span></summary>
    {!items.length ? <p className="px-3 pb-3 text-sm text-muted-foreground">{empty}</p> : <div className="max-h-[min(28rem,50dvh)] space-y-3 overflow-y-auto border-t p-3">
      {items.map((item, index) => <blockquote key={`${index}:${item.location ?? item.episodeIndex}`} className="rounded-lg border bg-muted/30 p-3">
        <p className="mb-2 text-xs text-muted-foreground">{item.location || [item.episodeIndex && `第 ${item.episodeIndex} 集`, item.sceneIndex && `第 ${item.sceneIndex} 场`].filter(Boolean).join(" · ") || "已保存原文"}</p>
        <p className="whitespace-pre-wrap break-words text-sm leading-7">{item.text}</p>
      </blockquote>)}
    </div>}
  </details>
}

export function AssetDetails({ asset, productionNotesSlot, headerSlot }: { asset: ProductionWorkbenchAsset; productionNotesSlot?: ReactNode; headerSlot?: ReactNode }) {
  return <article className="min-w-0 space-y-6 p-4 sm:p-5" aria-label={`${asset.assetName} 资料详情`}>
    {headerSlot ?? <header><div className="flex flex-wrap items-center gap-2"><h2 className="text-xl font-semibold">{asset.assetName}</h2>
      <Badge variant="secondary">{categories[asset.category] ?? "未分类"}</Badge>{asset.isReuse && <Badge variant="outline">复用 · 生产资料只读</Badge>}</div>
      <p className="mt-2 text-sm text-muted-foreground">{asset.assetId ?? "待锁定编号"} · 主体：{asset.entityName}</p>
    </header>}
    {asset.referenceUnresolved && <p role="status" className="rounded-lg border p-3 text-sm text-muted-foreground">这个新造型尚未确认制作参考。请通过“制作参考”选择同一实体的参考造型；缺参考时不会直接出图。</p>}
    {asset.evidenceUnavailableReason && <p className="rounded-lg border p-3 text-sm text-muted-foreground">{asset.evidenceUnavailableReason}</p>}
    <section className="space-y-2"><h3 className="font-semibold">剧本设定</h3><p className="whitespace-pre-wrap break-words text-sm leading-7">{(asset.visualDescription ?? asset.scriptSetting) || "剧本未明示"}</p></section>
    {!!asset.scriptEvidence.length && <EvidenceList title="主体与设定原文" items={asset.scriptEvidence} empty="尚无已保存的设定原文。" />}
    <EvidenceList title="出场事实" items={asset.occurrences} empty="尚无已保存的逐次出场事实。" />
    <section className="space-y-3" aria-label="重要性与制作关注点">
      <div className="flex flex-wrap items-center gap-2"><h3 className="font-semibold">为什么重要</h3><Badge variant="secondary">{asset.importance.level ? levels[asset.importance.level] ?? asset.importance.level : "未评估"}</Badge>
        {asset.importance.stale && <Badge variant="outline">依据已变化，待重新核对</Badge>}</div>
      <p className="whitespace-pre-wrap text-sm leading-7">{asset.importance.reason || "尚无已保存的重要性结论。"}</p>
      <h4 className="text-sm font-semibold">制作关注点</h4><p className="whitespace-pre-wrap text-sm leading-7">{asset.importance.focus || "尚无已保存的制作关注点。"}</p>
      <EvidenceList title="重要性支撑原文" items={asset.importanceEvidence} empty="尚无可核对的重要性原文片段。" />
    </section>
    {productionNotesSlot ?? <section className="space-y-2"><h3 className="font-semibold">制作说明</h3><p className="whitespace-pre-wrap break-words rounded-lg border p-3 text-sm leading-7">{asset.productionNotes || "尚未生成制作说明。"}</p></section>}
  </article>
}
