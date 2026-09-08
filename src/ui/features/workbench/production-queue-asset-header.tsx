import * as React from "react"
import { Check, Pencil, Trash2, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Badge } from "@/components/ui/badge"
import { AlertDialog, AlertDialogContent, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, AlertDialogCancel } from "@/components/ui/alert-dialog"
import { categories, type ProductionWorkbenchAsset, type ReviewMutation } from "./production-workbench-types"
import type { ReviewEditorAction } from "./production-review-actions"

export function ProductionQueueAssetHeader({ asset, canEdit, busy, error, mutate, onRelation }: {
  asset: ProductionWorkbenchAsset; canEdit: boolean; busy: boolean; error: string; mutate: ReviewMutation; onRelation: (action?: ReviewEditorAction) => void
}) {
  const [editing, setEditing] = React.useState(false)
  const [name, setName] = React.useState(asset.assetName)
  const [deleting, setDeleting] = React.useState(false)
  const [localError, setLocalError] = React.useState("")
  const [pending, setPending] = React.useState(false)
  const editable = canEdit && !!asset.draftAssetId
  const editableDefinition = editable && !asset.isReuse
  const blocked = busy || pending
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
        {editing && editableDefinition ? <form className="flex items-center gap-1" onSubmit={(event) => { event.preventDefault(); void saveName() }}>
          <Input autoFocus aria-label="资产名称" className="text-lg font-semibold" value={name} disabled={blocked} onChange={(event) => setName(event.target.value)} onKeyDown={(event) => { if (event.key === "Escape" && !blocked) { event.preventDefault(); event.stopPropagation(); setEditing(false); setLocalError("") } }} />
          <Button type="submit" size="icon" variant="ghost" disabled={blocked} aria-label="保存资产名称"><Check /></Button>
          <Button type="button" size="icon" variant="ghost" disabled={blocked} aria-label="取消改名" onClick={() => { setEditing(false); setLocalError("") }}><X /></Button>
        </form> : <h2 className="text-xl font-semibold">{editableDefinition ? <button type="button" className="group inline-flex max-w-full items-center gap-2 rounded-md text-left transition-colors hover:text-primary focus-visible:outline-2 focus-visible:outline-ring" disabled={blocked} aria-label={`修改资产名称：${asset.assetName}`} onClick={() => { setName(asset.assetName); setEditing(true) }}><span className="break-words">{asset.assetName}</span><Pencil className="size-3.5 shrink-0 text-muted-foreground" /></button> : asset.assetName}</h2>}
        <p className="mt-2 text-xs text-muted-foreground">{asset.assetId ?? "待锁定编号"} · 主体：{asset.entityName}</p>
      </div>
      {editableDefinition ? <select aria-label="资产类别" className="min-h-8 rounded-lg border bg-muted px-2 py-1 text-sm focus-visible:outline-2 focus-visible:outline-ring" disabled={blocked} value={asset.category} onChange={async (event) => {
        const category = event.target.value
        setPending(true)
        try { await mutate({ type: "change_category", draftAssetId: asset.draftAssetId, category }) } finally { setPending(false) }
      }}>{Object.entries(categories).filter(([key]) => key !== "external").map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select> : <Badge variant="secondary">{categories[asset.category] ?? "未分类"}</Badge>}
      {editable && <Button type="button" variant="ghost" size="sm" className="text-muted-foreground hover:text-destructive" disabled={blocked} aria-label={`删除资产：${asset.assetName}`} onClick={() => setDeleting(true)}><Trash2 className="size-4" />删除</Button>}
    </div>
    {asset.isReuse && <Badge variant="outline">复用 · 生产资料只读</Badge>}
    {editable && <div className="flex flex-wrap gap-x-4 gap-y-2 border-b pb-3 text-sm">
      <button type="button" className="rounded text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring" disabled={blocked} onClick={() => onRelation("detach")}>从当前实体剥离</button>
      {!asset.isReuse && (asset.candidateIds?.length ?? 0) > 1 && <button type="button" className="rounded text-muted-foreground hover:text-foreground" disabled={blocked} onClick={() => onRelation("split")}>拆分候选造型</button>}
      {!asset.isReuse && asset.identity?.entityId && <button type="button" className="rounded text-muted-foreground hover:text-foreground" disabled={blocked} onClick={() => onRelation("reference")}>制作参考</button>}
    </div>}
    {localError && <p role="alert" className="text-sm text-destructive">{localError}</p>}
    <AlertDialog open={deleting} onOpenChange={(open) => { if (!blocked) setDeleting(open) }}><AlertDialogContent className="studio-control-theme dark"><AlertDialogTitle>删除{asset.assetName}？</AlertDialogTitle><AlertDialogDescription>仅从当前出图队列移除此项，保留剧本证据和系列历史。可以通过工作台的撤销恢复。</AlertDialogDescription>{error && <p role="alert" className="text-sm text-destructive">{error}</p>}<AlertDialogFooter><AlertDialogCancel disabled={blocked}>取消</AlertDialogCancel><Button variant="destructive" disabled={blocked} onClick={async () => {
      setPending(true)
      try { if (await mutate({ type: "delete", draftAssetId: asset.draftAssetId })) setDeleting(false) } finally { setPending(false) }
    }}>{blocked ? "正在删除…" : "确认删除此项"}</Button></AlertDialogFooter></AlertDialogContent></AlertDialog>
  </header>
}
