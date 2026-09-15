import { Badge } from "@/components/ui/badge"
import type { ReactNode } from "react"
import { categories, levels, type ProductionWorkbenchWorkspace } from "./production-workbench-types"
import type { OpenProductionEvidence } from "./production-workspace-evidence-reader"

const evidenceLabels: Record<string, string> = { occurrences: "逐次出场", scriptSetting: "剧本设定", script: "造型依据", identity: "身份依据", relationships: "关系依据", importance: "重要性依据" }
const evidenceKinds = { occurrences: "occurrences", scriptSetting: "setting", script: "visual", identity: "identity", relationships: "relationships", importance: "importance" } as const

export function ProductionWorkspaceCard({ workspace, productionNotes, onRead }: { workspace: ProductionWorkbenchWorkspace; productionNotes?: ReactNode; onRead?: OpenProductionEvidence }) {
  return <article className="space-y-4 rounded-xl border bg-card/35 p-4" aria-labelledby={`workspace-${workspace.key}`}>
    <header className="space-y-2">
      <div className="flex flex-wrap items-start justify-between gap-2"><div className="min-w-0">
        <h2 id={`workspace-${workspace.key}`} className="break-words text-base font-semibold">{workspace.assetName}</h2>
        <p className="mt-1 break-all text-xs text-muted-foreground">{workspace.assetId ?? "待锁定编号"} · 实体：{workspace.entityName}</p>
      </div><div className="flex flex-wrap gap-1"><Badge variant="outline">{categories[workspace.category] ?? workspace.category}</Badge>
        {workspace.isReuse && <Badge variant="secondary">跨季复用·只读</Badge>}
        <Badge variant="muted">{levels[workspace.importance.level ?? ""] ?? workspace.importance.level ?? "未评估"}</Badge></div></div>
      {workspace.roleIdentity && <p className="text-sm text-muted-foreground">{workspace.roleIdentity}</p>}
    </header>
    <section><h3 className="text-sm font-semibold">造型描述</h3><p className="mt-2 whitespace-pre-wrap break-words text-sm leading-7">{workspace.visualDescription || workspace.scriptSetting || "剧本未明示"}</p></section>
    <section className="grid gap-3 md:grid-cols-2">
      <div className="rounded-lg border p-3"><h3 className="text-sm font-semibold">身份与别称</h3>
        <p className="mt-2 text-xs text-muted-foreground">{workspace.identity ? `${workspace.identity.decision === "reuse" ? "复用" : workspace.identity.decision === "pending" ? "待核对" : "新资产"} · 实体 ${workspace.identity.entityId}` : "未绑定审核身份"}</p>
        {!!workspace.aliases.length && <p className="mt-2 flex flex-wrap items-center gap-1 text-sm"><span>别称：</span>{workspace.aliases.map(item => <button key={item.evidenceGroupKey} type="button" className="production-evidence-link rounded-md px-1 py-0.5" onClick={() => onRead?.("identity", { groupKey: item.evidenceGroupKey })}>{item.name}<span className="ml-1 text-xs text-muted-foreground">({item.evidenceCount})</span></button>)}</p>}
        {workspace.identityFacts.map((fact) => <button key={fact.evidenceGroupKey} type="button" className="production-evidence-link mt-2 block rounded-md px-1 py-0.5 text-left text-sm" onClick={() => onRead?.("identity", { groupKey: fact.evidenceGroupKey })}>{fact.statement}<span className="ml-1 text-xs text-muted-foreground">({fact.evidenceCount} 条依据)</span></button>)}</div>
      <div className="rounded-lg border p-3"><h3 className="text-sm font-semibold">实体与关系</h3>
        {workspace.relationships.length ? workspace.relationships.map((relation) => <button key={relation.evidenceGroupKey} type="button" className="production-evidence-link mt-2 block rounded-md px-1 py-0.5 text-left text-sm" onClick={() => onRead?.("relationships", { groupKey: relation.evidenceGroupKey })}>{relation.targetName}：{relation.relation}<span className="ml-1 text-xs text-muted-foreground">({relation.evidenceCount} 条依据)</span></button>)
          : <p className="mt-2 text-sm text-muted-foreground">当前没有已确认关系。</p>}</div>
    </section>
    <section><h3 className="text-sm font-semibold">核验摘要</h3><div className="mt-2 flex flex-wrap gap-2">
      <button type="button" className="production-evidence-link rounded-full" onClick={() => onRead?.("occurrences")}><Badge variant="outline">出场 {workspace.occurrenceCount} 次</Badge></button>
      {Object.entries(workspace.evidenceCounts).map(([key, count]) => <button key={key} type="button" className="production-evidence-link rounded-full" onClick={() => onRead?.(evidenceKinds[key as keyof typeof evidenceKinds])}><Badge variant="muted">{evidenceLabels[key] ?? key} {count}</Badge></button>)}
    </div>{workspace.importance.reason && <p className="mt-2 text-xs leading-6 text-muted-foreground">{workspace.importance.reason}</p>}
    {workspace.evidenceUnavailableReason && <p className="mt-2 text-xs text-warning">{workspace.evidenceUnavailableReason}</p>}</section>
    {productionNotes ?? <section><h3 className="text-sm font-semibold">制作说明</h3><p className="mt-2 whitespace-pre-wrap break-words text-sm leading-7">{workspace.productionNotes || "尚未填写"}</p></section>}
  </article>
}
