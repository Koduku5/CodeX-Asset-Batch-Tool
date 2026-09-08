import * as React from "react"
import { Download, Pencil, Plus, Trash2, Upload } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Label } from "@/components/ui/label"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { usePromptPresets } from "./prompt-preset-context"
import { validatePromptPresetPersistence, type DerivationPreset } from "./prompt-preset-model"
import { createDerivationPresetFile, DERIVATION_ASPECT_RATIOS, parseDerivationPresetFile, planDerivationPresetImport, validateDerivationPresets } from "../../../../shared/derivation-preset-contract.mjs"
import { downloadJson } from "@/lib/json-download"
import { nowIso, uniqueId } from "@/lib/value-utils"
import type { FileSelectionRequest, Notify } from "@/lib/app-types"

import { RoutePresetsPanel } from "./route-presets-panel"
import { PresetManagementDialogs } from "./preset-management-dialogs"
import { useRoutePresetActions } from "./use-route-preset-actions"
import { usePresetImportRequest } from "./use-preset-import-request"

type Snapshot = { id: string; revision: number; serialized: string }
type Pending = { kind: "delete" | "import"; title: string; next: DerivationPreset[]; snapshot: Snapshot }
const message = (error: unknown) => error instanceof Error ? error.message : "衍生预设操作失败"

export function DerivationPresetsStudio({ active, notify, presetImportRequest = null, onPresetImportRequestHandled }: {
  active: boolean
  notify: Notify
  presetImportRequest?: FileSelectionRequest | null
  onPresetImportRequestHandled?: (requestId: number) => void
}) {
  const { activePreset, activePresetId, presets, setPresets, setActivePresetId } = usePromptPresets()
  const presetActions = useRoutePresetActions({ activePreset, activePresetId, presets, setPresets, setActivePresetId, notify })
  usePresetImportRequest({ active, importArtifacts: presetActions.importArtifacts, request: presetImportRequest, onHandled: onPresetImportRequestHandled })
  const presetsPanelStudio = { ...presetActions, activePreset, activePresetId, presets, setActivePresetId }
  const currentRef = React.useRef({ presets, activePresetId })
  currentRef.current = { presets, activePresetId }
  const [editor, setEditor] = React.useState<{ value: DerivationPreset; snapshot: Snapshot; isNew: boolean } | null>(null)
  const [error, setError] = React.useState("")
  const [pending, setPending] = React.useState<Pending | null>(null)
  const inputRef = React.useRef<HTMLInputElement>(null)
  const addRef = React.useRef<HTMLButtonElement>(null)
  const list = activePreset?.derivationPresets ?? []
  const snapshot = (): Snapshot => ({ id: activePreset!.id, revision: activePreset!.revision, serialized: JSON.stringify(activePreset) })
  const commit = (next: DerivationPreset[], expected: Snapshot) => {
    const current = currentRef.current
    const owner = current.presets.find((preset) => preset.id === expected.id)
    if (current.activePresetId !== expected.id || !owner || JSON.stringify(owner) !== expected.serialized) throw new Error("当前整套预设已切换或内容已改变，本次未写入；请重新操作")
    const validated = validateDerivationPresets(next) as DerivationPreset[]
    const updated = current.presets.map((preset) => preset.id === expected.id ? { ...preset, derivationPresets: validated, revision: preset.revision + 1, updatedAt: nowIso() } : preset)
    const invalid = validatePromptPresetPersistence(updated, current.activePresetId)
    if (invalid) throw new Error(invalid)
    currentRef.current = { ...current, presets: updated }
    setPresets(updated)
  }
  const beginEdit = (value?: DerivationPreset) => {
    if (!activePreset) return
    setError("")
    setEditor({ snapshot: snapshot(), isNew: !value, value: value ? { ...value } : { id: uniqueId("derivation"), version: 1, title: "", instruction: "", outputPurpose: "", aspectRatio: "auto" } })
  }
  const save = () => {
    if (!editor) return
    try {
      const value = { ...editor.value, title: editor.value.title.trim(), outputPurpose: editor.value.outputPurpose.trim(), instruction: editor.value.instruction.trim(), version: editor.value.version + (editor.isNew ? 0 : 1) }
      const original = JSON.parse(editor.snapshot.serialized).derivationPresets ?? []
      commit(editor.isNew ? [...original, value] : original.map((item: DerivationPreset) => item.id === value.id ? value : item), editor.snapshot)
      setEditor(null)
      notify("衍生预设已保存")
    } catch (cause) { setError(message(cause)) }
  }
  const stageImport = (value: DerivationPreset, expected: Snapshot) => {
    const original = JSON.parse(expected.serialized).derivationPresets ?? []
    const plan = planDerivationPresetImport(original, value)
    if (plan.status === "same") { notify("该衍生预设与当前内容相同"); return }
    if (plan.status === "conflict") setPending({ kind: "import", title: value.title, next: plan.next as DerivationPreset[], snapshot: expected })
    else { commit(plan.next as DerivationPreset[], expected); notify("衍生预设已添加") }
  }
  const importFile = async (file: File) => {
    if (!activePreset) return
    const expected = snapshot()
    try {
      if (file.size > 128 * 1024) throw new Error("衍生预设文件超过 128 KiB")
      stageImport(parseDerivationPresetFile(await file.text()) as DerivationPreset, expected)
    } catch (cause) { notify(message(cause), "error") }
  }
  const exportFile = async (item: DerivationPreset) => {
    try {
      const result = await downloadJson(`${item.title}.ka-derivation-preset.json`, createDerivationPresetFile(item))
      notify(result.saved ? `已导出：${result.fileName}` : "已取消导出")
    } catch (cause) { notify(message(cause), "error") }
  }
  return (
    <section aria-label="衍生预设管理" className="prompt-secondary-theme prompt-derivation-workspace relative grid h-full min-h-0 grid-cols-[232px_minmax(0,1fr)] gap-3 overflow-hidden px-3 pt-[4.1875rem] pb-3">
      <RoutePresetsPanel studio={presetsPanelStudio} />
      <div aria-label="当前整套预设的衍生条目" className="command-panel min-h-0 min-w-0 space-y-4 overflow-y-auto rounded-[20px] border p-3">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="space-y-2"><h2 className="text-xl font-semibold">衍生预设</h2><p className="text-sm font-medium">{activePreset?.name ?? "未选择整套预设"}</p><p className="max-w-xl text-sm text-muted-foreground">保存常用的图片处理方式。在图库勾选主图后使用；模型沿用配置出图设置。</p></div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button ref={addRef} onClick={() => beginEdit()} disabled={!activePreset}><Plus />新建衍生预设</Button>
          <Button variant="outline" onClick={() => inputRef.current?.click()} disabled={!activePreset}><Upload />导入单条预设</Button>
          <input ref={inputRef} type="file" accept=".json" className="sr-only" aria-label="导入单条衍生预设文件" onChange={(event) => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ""; if (file) void importFile(file) }} />
        </div>
        <p className="text-xs text-muted-foreground">这些条目随整套预设保存、切换和导入导出。修改或删除预设不会删除已生成图片。</p>
        {list.length === 0 ? <div className="rounded-xl border border-dashed p-8 text-center text-muted-foreground">当前整套还没有衍生预设。新建一条，或导入已有预设。</div> : <ul className="prompt-derivation-grid grid gap-3">{list.map((item) => <li key={item.id} className="prompt-derivation-card flex min-w-0 flex-col gap-3 rounded-xl border bg-card p-3">
          <div><h3 className="break-words font-semibold">{item.title}</h3><p className="mt-1 text-xs text-muted-foreground">用途：{item.outputPurpose} · 画幅：{item.aspectRatio === "auto" ? "沿用配置" : item.aspectRatio}</p></div>
          <div className="prompt-support-surface min-h-40 flex-1"><p className="line-clamp-6 whitespace-pre-wrap break-words text-sm leading-relaxed">{item.instruction}</p></div>
          <div className="flex flex-wrap gap-2"><Button variant="outline" size="sm" onClick={() => beginEdit(item)} aria-label={`编辑 ${item.title}`}><Pencil />编辑</Button><Button variant="ghost" size="sm" onClick={() => void exportFile(item)} aria-label={`导出 ${item.title}`}><Download />导出</Button><Button className="prompt-danger-button" variant="ghost" size="sm" onClick={() => setPending({ kind: "delete", title: item.title, next: list.filter((entry) => entry.id !== item.id), snapshot: snapshot() })} aria-label={`删除 ${item.title}`}><Trash2 />删除</Button></div>
        </li>)}</ul>}
      </div>
      <PresetManagementDialogs studio={presetActions} />
      <Dialog open={Boolean(editor)} onOpenChange={(open) => { if (!open) setEditor(null) }}>
        <DialogContent className="prompt-studio-modal prompt-derivation-editor max-h-[90dvh] overflow-y-auto sm:max-w-[min(1000px,calc(100vw-48px))]" onCloseAutoFocus={(event) => { event.preventDefault(); addRef.current?.focus() }}>
          <DialogHeader><DialogTitle>{editor?.isNew ? "新建衍生预设" : "编辑衍生预设"}</DialogTitle><DialogDescription>保存后可在图库反复使用。处理指令与画幅由这条预设决定。</DialogDescription></DialogHeader>
          {editor && <form id="derivation-preset-form" className="prompt-paper space-y-4" onSubmit={(event) => { event.preventDefault(); save() }}>
            <div className="space-y-2"><Label htmlFor="derivation-title">预设名称</Label><Input id="derivation-title" required maxLength={160} value={editor.value.title} onChange={(event) => setEditor({ ...editor, value: { ...editor.value, title: event.target.value } })} /></div>
            <div className="grid gap-4 sm:grid-cols-2"><div className="space-y-2"><Label htmlFor="derivation-purpose">输出用途</Label><Input id="derivation-purpose" placeholder="例如：三视图" required maxLength={80} value={editor.value.outputPurpose} onChange={(event) => setEditor({ ...editor, value: { ...editor.value, outputPurpose: event.target.value } })} /></div><div className="space-y-2"><Label htmlFor="derivation-aspect">画幅</Label><Select value={editor.value.aspectRatio} onValueChange={(value) => setEditor({ ...editor, value: { ...editor.value, aspectRatio: value } })}><SelectTrigger id="derivation-aspect" className="w-full"><SelectValue /></SelectTrigger><SelectContent className="prompt-paper-menu">{DERIVATION_ASPECT_RATIOS.map((value) => <SelectItem key={value} value={value}>{value === "auto" ? "沿用配置" : value}</SelectItem>)}</SelectContent></Select></div></div>
            <div className="space-y-2"><Label htmlFor="derivation-instruction">处理指令</Label><Textarea id="derivation-instruction" required maxLength={30000} className="min-h-[clamp(12rem,32dvh,28rem)]" value={editor.value.instruction} onChange={(event) => setEditor({ ...editor, value: { ...editor.value, instruction: event.target.value } })} /></div>
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          </form>}
          <DialogFooter><Button variant="outline" onClick={() => setEditor(null)}>取消</Button><Button type="submit" form="derivation-preset-form">保存衍生预设</Button></DialogFooter>
        </DialogContent>
      </Dialog>
      <AlertDialog open={Boolean(pending)} onOpenChange={(open) => { if (!open) setPending(null) }}><AlertDialogContent className="prompt-studio-modal"><AlertDialogHeader><AlertDialogTitle>{pending?.kind === "delete" ? "删除衍生预设" : "覆盖冲突的衍生预设"}</AlertDialogTitle><AlertDialogDescription>{pending?.kind === "delete" ? `从当前整套删除“${pending.title}”？已生成图片和历史版本会保留。` : `“${pending?.title}”与当前条目的编号或名称匹配，内容不同。覆盖后保留本机稳定身份，其他条目不受影响。`}</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><AlertDialogCancel>取消</AlertDialogCancel><AlertDialogAction className={pending?.kind === "delete" ? "prompt-danger-button" : undefined} onClick={() => { if (!pending) return; try { commit(pending.next, pending.snapshot); notify(pending.kind === "delete" ? "衍生预设已删除" : "衍生预设已导入") } catch (cause) { notify(message(cause), "error") } finally { setPending(null) } }}>确认{pending?.kind === "delete" ? "删除" : "覆盖"}</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog>
    </section>
  )
}
