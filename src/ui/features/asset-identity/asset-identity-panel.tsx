import * as React from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogTrigger, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog"

type Style = { galleryStyleId: string; name: string; assetId: string }
type Group = { entityId: string; subjectName: string; assetType: string; defaultStyleId: string | null;
  defaultReason: string; styles: Style[] }
type Listing = { revision: string | null; source: { filename: string } | null; groups: Group[];
  pending: { assetId: string; assetName: string; sheetName: string; rowNumber: number; reasons: string[] }[] }
const categories: Record<string, string> = { characters: "角色", creatures: "生物", extras: "群演", scenes: "场景", props: "道具" }

async function requestIdentity(url: string, body?: unknown): Promise<Listing> {
  const response = await fetch(url, body === undefined ? undefined : {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  })
  const value = await response.json()
  if (!response.ok) throw new Error(value.error?.message ?? value.message ?? "主体资料操作失败")
  return value
}

export function AssetIdentityLauncher({ projectId }: { projectId: string | null }) {
  return projectId ? <IdentityDialog key={projectId} projectId={projectId} /> : null
}

function IdentityDialog({ projectId }: { projectId: string }) {
  const [open, setOpen] = React.useState(false)
  const [data, setData] = React.useState<Listing | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const [notice, setNotice] = React.useState("")
  const [editing, setEditing] = React.useState<string | null>(null)
  const generation = React.useRef(0)
  const url = `/api/projects/${encodeURIComponent(projectId)}/asset-identities`
  React.useEffect(() => () => { generation.current++ }, [])
  async function load() {
    const token = ++generation.current
    setBusy(true); setError(""); setNotice(""); setEditing(null)
    try { const result = await requestIdentity(url); if (generation.current === token) setData(result) }
    catch (failure) { if (generation.current === token) { setData(null); setError(String((failure as Error).message)) } }
    finally { if (generation.current === token) setBusy(false) }
  }
  async function choose(group: Group, galleryStyleId: string) {
    if (!data || busy) return
    const token = ++generation.current
    setBusy(true); setError(""); setNotice("")
    try {
      const result = await requestIdentity(`${url}/default-style`, { entityId: group.entityId, galleryStyleId, expectedRevision: data.revision })
      if (generation.current === token) { setData(result); setNotice(`${group.subjectName}的基础形态已保存`) }
    } catch (failure) { if (generation.current === token) { setData(null); setError(String((failure as Error).message)) } }
    finally { if (generation.current === token) setBusy(false) }
  }
  return <Dialog open={open} onOpenChange={(next) => { setOpen(next); if (next) void load() }}>
    <DialogTrigger asChild><Button variant="outline" size="sm">主体与造型</Button></DialogTrigger>
    <DialogContent className="studio-control-theme studio-workspace-theme studio-modal-surface dark max-w-2xl">
      <DialogTitle>主体与造型</DialogTitle>
      <DialogDescription>按明确主体和造型分组，沿用上游确认的基础形态。造型名称保持不变，需要时可修正判断。</DialogDescription>
      <div aria-live="polite" role="status">{busy ? "正在读取或保存主体资料…" : notice}</div>
      {error ? <div role="alert" className="space-y-2"><p className="text-destructive">{error}</p>
        <Button variant="outline" disabled={busy} onClick={() => void load()}>重新读取</Button></div> : null}
      {data ? <div className="space-y-4" aria-busy={busy}>
        {data.source ? <p className="break-all text-sm text-muted-foreground">来源：{data.source.filename}</p> : null}
        {!data.groups.length && !data.pending.length ? <p className="text-sm text-muted-foreground">尚无主体与造型资料。导入后会沿用资产名称中的主体与造型信息。</p> : null}
        {data.groups.map((group) => <fieldset key={group.entityId} disabled={busy} className="min-w-0 space-y-2 rounded-lg border p-3">
          <legend className="max-w-full break-words px-1 font-medium">{group.subjectName} · {categories[group.assetType]}</legend>
          <p className="text-sm">{group.defaultStyleId
            ? `基础形态：${group.styles.find((style) => style.galleryStyleId === group.defaultStyleId)?.name}`
            : "基础形态待确认"}</p>
          <p className="text-sm text-muted-foreground">{group.defaultReason}</p>
          <Button variant="ghost" size="sm" aria-expanded={editing === group.entityId}
            onClick={() => setEditing(editing === group.entityId ? null : group.entityId)}>
            {editing === group.entityId ? "收起修正" : "修正基础形态"}
          </Button>
          {group.styles.map((style) => editing === group.entityId
            ? <label key={style.galleryStyleId} className="flex min-h-10 cursor-pointer items-center gap-3 rounded-md p-2 hover:bg-accent">
              <input type="radio" name={group.entityId} checked={group.defaultStyleId === style.galleryStyleId}
                onChange={() => void choose(group, style.galleryStyleId)} className="size-4 shrink-0 accent-primary focus-visible:ring-2 focus-visible:ring-ring" />
              <span className="min-w-0 break-words">{style.name}{" "}<span className="ml-2 break-all text-sm text-muted-foreground">{style.assetId}</span></span>
            </label>
            : <p key={style.galleryStyleId} className="min-w-0 break-words p-2 text-sm">{style.name}{" "}<span className="break-all text-muted-foreground">{style.assetId}</span></p>)}
        </fieldset>)}
        {data.pending.length ? <section aria-label="身份待确认" className="space-y-2 rounded-lg border p-3">
          <h3 className="font-medium">身份待确认（{data.pending.length}）</h3>
          {data.pending.map((row) => <div key={row.assetId} className="break-words text-sm">
            <p>{row.assetName} · {row.assetId}</p><p className="text-muted-foreground">{row.sheetName} 第 {row.rowNumber} 行：{row.reasons.join("；")}</p>
          </div>)}
        </section> : null}
      </div> : null}
    </DialogContent>
  </Dialog>
}
