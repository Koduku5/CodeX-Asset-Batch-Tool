import * as React from "react"
import { Check, Pencil, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Badge } from "@/components/ui/badge"
import type { OpenEvidenceReader } from "./production-evidence-reader"
import { categories, levels, type ProductionWorkbenchAsset, type ReviewMutation } from "./production-workbench-types"

export function ProductionQueueAssetHeader({ asset, canEdit, busy, mutate, onRead }: {
  asset: ProductionWorkbenchAsset; canEdit: boolean; busy: boolean; mutate: ReviewMutation; onRead?: OpenEvidenceReader
}) {
  const [editing, setEditing] = React.useState(false)
  const [name, setName] = React.useState(asset.assetName)
  const [localError, setLocalError] = React.useState("")
  const [pending, setPending] = React.useState(false)
  const editable = canEdit && !!asset.draftAssetId
  const editableDefinition = editable && !asset.isReuse
  const blocked = busy || pending
  const importanceLabel = asset.importance.level ? levels[asset.importance.level] ?? asset.importance.level : "未评估"
  const aliases = asset.aliases ?? []
  const saveName = async () => {
    if (blocked || !editableDefinition) return
    if (!name.trim()) { setLocalError("名称不能为空。"); return }
    if (name.trim() === asset.assetName) { setEditing(false); return }
    setPending(true); setLocalError("")
    try { if (await mutate({ type: "rename", draftAssetId: asset.draftAssetId, assetName: name.trim() })) setEditing(false) }
    finally { setPending(false) }
  }
  return <header className="space-y-3">
    <div className="flex flex-wrap items-start gap-3">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-3">
        {editing && editableDefinition ? <form className="flex min-w-0 flex-1 items-center gap-1" onSubmit={(event) => { event.preventDefault(); void saveName() }}>
          <Input autoFocus data-queue-inline-edit aria-label="资产名称" className="text-lg font-semibold" value={name} disabled={blocked} onChange={(event) => setName(event.target.value)} onKeyDown={(event) => { if (event.key === "Escape" && !blocked) { event.preventDefault(); event.stopPropagation(); setEditing(false); setLocalError("") } }} />
          <Button type="submit" size="icon" variant="ghost" disabled={blocked} aria-label="保存资产名称"><Check /></Button>
          <Button type="button" size="icon" variant="ghost" disabled={blocked} aria-label="取消改名" onClick={() => { setEditing(false); setLocalError("") }}><X /></Button>
        </form> : <h2 className="text-xl font-semibold">{editableDefinition ? <button type="button" className="group inline-flex max-w-full items-center gap-2 rounded-md text-left transition-colors hover:text-primary focus-visible:outline-2 focus-visible:outline-ring" disabled={blocked} aria-label={`修改资产名称：${asset.assetName}`} onClick={() => { setName(asset.assetName); setEditing(true) }}><span className="break-words">{asset.assetName}</span><Pencil className="size-3.5 shrink-0 text-muted-foreground" /></button> : asset.assetName}</h2>}
        <button type="button" className="production-evidence-link shrink-0 rounded-full border px-3 py-1 text-xs font-medium" aria-label={`重要性：${importanceLabel}${asset.importance.stale ? "，待核对" : ""}，查看依据`} disabled={!onRead} onClick={() => onRead?.("importance")}>{importanceLabel}{asset.importance.stale ? " · 待核对" : ""}</button>
        </div>
        <p className="mt-2 text-xs text-muted-foreground">{asset.assetId ?? "待锁定编号"} · 主体：{asset.entityName}</p>
      </div>
      {editableDefinition ? <select aria-label="资产类别" className="min-h-8 rounded-lg border bg-muted px-2 py-1 text-sm focus-visible:outline-2 focus-visible:outline-ring" disabled={blocked} value={asset.category} onChange={async (event) => {
        const category = event.target.value
        setPending(true)
        try { await mutate({ type: "change_category", draftAssetId: asset.draftAssetId, category }) } finally { setPending(false) }
      }}>{Object.entries(categories).filter(([key]) => key !== "external").map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select> : <Badge variant="secondary">{categories[asset.category] ?? "未分类"}</Badge>}
    </div>
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
      <button type="button" className="production-evidence-link rounded-md px-2 py-1" disabled={!onRead} aria-label="查看本造型出场事实" onClick={() => onRead?.("occurrences")}>{asset.occurrences.length ? `本造型出场 ${asset.occurrences.length} 次` : "出场记录未提供"}</button>
      <span className="flex flex-wrap items-center gap-2 text-muted-foreground">别称：{aliases.length ? aliases.map((alias) => <button key={alias.name} type="button" className="production-evidence-link rounded-md px-2 py-1" disabled={!onRead} aria-label={`查看别称 ${alias.name} 的原文依据`} onClick={() => onRead?.("identity", { aliasName: alias.name })}>{alias.name}</button>) : "未提供"}</span>
    </div>
    {['characters', 'extras'].includes(asset.category) && <div className="flex flex-wrap items-start gap-3 text-xs">
      <button type="button" className="production-evidence-link rounded-md px-2 py-1 text-left" disabled={!onRead} onClick={() => onRead?.("identity")} aria-label="查看人物身份事实及原文依据">身份：{asset.identityFacts?.length ? asset.identityFacts.map(fact => `${fact.statement}${fact.qualification ? `（${fact.qualification}）` : ""}`).join("；") : "未提供"}</button>
      <button type="button" className="production-evidence-link rounded-md px-2 py-1 text-left" disabled={!onRead} onClick={() => onRead?.("identity")} aria-label="查看人物关系事实及原文依据">关系：{asset.relationships?.length ? asset.relationships.map(fact => `是${fact.targetName}的${fact.relation}${fact.qualification ? `（${fact.qualification}）` : ""}`).join("；") : "未提供"}</button>
    </div>}
    {asset.isReuse && <Badge variant="outline">复用 · 生产资料只读</Badge>}
    {localError && <p role="alert" className="text-sm text-destructive">{localError}</p>}

  </header>
}
