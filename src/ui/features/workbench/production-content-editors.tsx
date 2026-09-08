import * as React from "react"
import { AlertCircle, Check, FileText, LoaderCircle, Save } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Badge } from "@/components/ui/badge"
import type { ProductionContentStatus, WorkbenchProduction } from "./production-workbench-types"

export type ContentDraft = { text: string; genre: string; baseText: string; baseGenre: string; acknowledged: boolean }
export function useProductionDrafts(projectId: string | null) {
  const [drafts, setDrafts] = React.useState<Record<string, ContentDraft>>({})
  React.useEffect(() => setDrafts({}), [projectId])
  return { drafts, hasUnsaved: Object.keys(drafts).length > 0,
    update: (key: string, source: { text: string; genre?: string }, change: Partial<ContentDraft>) => setDrafts((old) => {
      const value = { ...(old[key] ?? { text: source.text, genre: source.genre ?? "", baseText: source.text, baseGenre: source.genre ?? "", acknowledged: false }), ...change }
      if (value.text === value.baseText && value.genre === value.baseGenre) { const next = { ...old }; delete next[key]; return next }
      return { ...old, [key]: value }
    }),
    discard: (key?: string) => setDrafts((old) => { if (!key) return {}; const next = { ...old }; delete next[key]; return next }),
  }
}

export const productionContentStates = { missing: "尚未生成", generating: "正在生成", ready: "已就绪", failed: "生成失败", stale: "资料已变化，待补充" }
export function ProductionContentEditor({ title, text, genre, status, draft, busy, readOnlyReason, onChange, onSave, onDiscard }: {
  title: string; text: string; genre?: string; status: ProductionContentStatus; draft?: ContentDraft; busy: boolean; readOnlyReason?: string
  onChange: (change: Partial<ContentDraft>) => void; onSave: () => Promise<boolean>; onDiscard: () => void
}) {
  const [saveError, setSaveError] = React.useState(false)
  const currentText = draft?.text ?? text
  const currentGenre = draft?.genre ?? genre ?? ""
  const changedOnServer = Boolean(draft && (draft.baseText !== text || draft.baseGenre !== (genre ?? "")))
  const save = async () => { setSaveError(false); if (!await onSave()) setSaveError(true) }
  return <section className="space-y-3" aria-label={`${title}编辑区`}>
    <div className="flex flex-wrap items-center gap-2"><h3 className="font-semibold">{title}</h3><Badge variant="outline">{productionContentStates[status.state]}</Badge>{draft && <span className="text-xs text-amber-300">未保存修改</span>}</div>
    {status.error && <p role="status" className="text-sm text-destructive">{status.error}</p>}
    {status.state === "stale" && <p className="text-xs leading-5 text-muted-foreground">关系或来源资料已变化，下方已有内容仅供核对。缺失内容需由你明确补充，完成状态以服务器为准。</p>}
    {!status.canEdit ? <>
      {readOnlyReason && <p className="text-xs text-muted-foreground">{readOnlyReason}</p>}
      {genre !== undefined && genre && <p className="text-sm">类型：{genre}</p>}
      <p className="whitespace-pre-wrap break-words rounded-xl border bg-muted/15 p-4 text-sm leading-7">{text || "尚无制作内容。"}</p>
      {draft && <details className="text-sm"><summary className="cursor-pointer">保留的未保存输入（当前资料已只读）</summary><Textarea className="mt-2" readOnly value={draft.text} /><Button variant="ghost" size="sm" onClick={onDiscard}>放弃这份未保存输入</Button></details>}
    </> : <>
      {genre !== undefined && <label className="block space-y-2 text-sm">世界观类型<Input aria-label="世界观类型" value={currentGenre} disabled={busy} onChange={(event) => onChange({ genre: event.target.value, acknowledged: false })} /></label>}
      <Textarea aria-label={title} value={currentText} rows={genre !== undefined ? 10 : 12} className="min-h-52 resize-y rounded-xl text-sm leading-7" disabled={busy} onChange={(event) => onChange({ text: event.target.value, acknowledged: false })} />
      {changedOnServer && <div className="space-y-2 rounded-xl border border-amber-500/30 p-3 text-sm"><p>保存的正文已变化，你的输入仍保留。核对最新内容后再保存。</p><details><summary className="cursor-pointer">查看当前已保存内容</summary>{genre !== undefined && <p className="mt-2">类型：{genre}</p>}<p className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap leading-7">{text}</p></details><label className="flex items-start gap-2"><input type="checkbox" checked={draft?.acknowledged ?? false} onChange={(event) => onChange({ acknowledged: event.target.checked })} /><span>已核对，保存我当前的输入</span></label></div>}
      {saveError && <p role="alert" className="text-sm text-destructive">未能保存，输入已保留。请根据上方错误核对最新资料后重试。</p>}
      <div className="flex flex-wrap items-center justify-end gap-2"><Button variant="ghost" size="sm" disabled={busy || !draft} onClick={() => { setSaveError(false); onDiscard() }}>放弃修改</Button><Button variant="outline" size="sm" disabled={busy || !draft || (changedOnServer && !draft?.acknowledged)} onClick={() => void save()}><Save />保存{title}</Button></div>
    </>}
  </section>
}

export function ProductionStageControl({ production, busy, hasUnsaved, onGenerate, onLock, canConfirmLock = false }: { production: WorkbenchProduction; busy: boolean; hasUnsaved: boolean; onGenerate: () => void; onLock?: () => void; canConfirmLock?: boolean }) {
  const running = production.phase === "generating"
  const percentage = production.progress.total ? Math.min(100, 100 * production.progress.completed / production.progress.total) : 0
  const retry = production.phase !== "review"
  const canRun = retry ? production.canGenerate || production.canRetry : production.canGenerate
  const lock = production.lock
  const publishing = lock?.state === "publishing"
  const showLock = production.phase === "editing" && !!lock && !!onLock
  return <section className="shrink-0 space-y-2 border-t bg-card/80 px-4 py-3 sm:px-6" aria-label="制作内容阶段">
    <div className="flex flex-wrap items-center justify-between gap-3"><div className="space-y-1"><p className="flex items-center gap-2 text-sm font-medium">{running ? <LoaderCircle className="size-4 animate-spin" /> : production.progress.failed ? <AlertCircle className="size-4" /> : production.phase === "review" ? <FileText className="size-4" /> : <Check className="size-4" />}{running ? "正在生成世界观与制作说明" : production.phase === "review" ? "核对完成后，生成制作内容" : "制作内容核对"}</p>
      <p className="text-xs text-muted-foreground">{production.phase === "review" ? "生成后继续查看和修改，当前不会锁定队列或导出资产表。" : `已完成 ${production.progress.completed} / ${production.progress.total}${production.progress.failed ? ` · 失败 ${production.progress.failed}` : ""}；已有成功内容和手动修改会保留。`}</p></div>
      <div className="flex flex-wrap gap-2">{!running && (production.phase === "review" || canRun) && <Button variant={showLock ? "outline" : "default"} disabled={busy || hasUnsaved || publishing || !canRun} onClick={onGenerate}>{retry ? production.progress.failed ? "重试失败及补充缺失内容" : production.error ? "核对并重试制作内容" : "补充缺失制作内容" : "生成世界观及制作说明"}</Button>}
      {showLock && <Button className="h-auto min-h-9 whitespace-normal text-left" disabled={busy || hasUnsaved || publishing || (!lock.canLock && !canConfirmLock)} onClick={onLock}>{publishing ? "正在锁定并导出资产表…" : "锁定出图队列并导出资产表"}</Button>}</div>
    </div>
    {running && <progress aria-label="制作内容生成进度" className="h-1.5 w-full accent-primary" max={100} value={percentage} />}
    {production.blockedReason && <p className="text-xs text-muted-foreground">{production.blockedReason}</p>}
    {hasUnsaved && <p className="text-xs text-amber-300">有未保存修改，请先保存或放弃后再{showLock ? "生成或锁定" : "生成"}。</p>}
    {production.error && <p role="status" className="text-sm text-destructive">{production.error}</p>}
    {showLock && lock.blockedReason && lock.blockedReason !== production.blockedReason && !canConfirmLock && <p className="text-xs text-muted-foreground">{lock.blockedReason}</p>}
    {showLock && lock.error && <p role="status" className="text-sm text-destructive">{lock.error}</p>}
    {showLock && canConfirmLock && <p className="text-xs text-muted-foreground">服务器已记录本次发布，重试确认结果后返回监听。</p>}
  </section>
}
