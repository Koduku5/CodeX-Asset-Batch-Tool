import * as React from "react"
import { LoaderCircle, PanelRightClose, Sparkles } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import type { GalleryAdapterLike, GalleryAsset, GalleryDerivationPreset, GalleryNotify, GalleryStyle } from "./gallery-types"
import { safeMessage } from "@/lib/error-message"
import { cn } from "@/lib/utils"
import { createGalleryRequestId } from "@/services/gallery-request-id.mjs"

type Source = { imageId: string; assetId: string; assetName: string; assetType: GalleryAsset["assetType"] }
export function GalleryDerivationDrawer({ open, onOpenChange, projectId, assets, imageIds, adapter, notify, onCreated }: {
  open: boolean; onOpenChange: (open: boolean) => void; projectId: string | null
  assets: readonly GalleryAsset[]; imageIds?: readonly string[]; adapter: GalleryAdapterLike
  notify: GalleryNotify; onCreated: () => void | Promise<void>
}) {
  const [presets, setPresets] = React.useState<readonly GalleryDerivationPreset[]>([])
  const [presetId, setPresetId] = React.useState("free")
  const [instruction, setInstruction] = React.useState("")
  const [aspectRatio, setAspectRatio] = React.useState("auto")
  const [source, setSource] = React.useState<Source | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [submitting, setSubmitting] = React.useState(false)
  const [error, setError] = React.useState("")
  const [styles, setStyles] = React.useState<readonly GalleryStyle[]>([])
  const [targetMode, setTargetMode] = React.useState("supplementary")
  const [targetId, setTargetId] = React.useState("")
  const [targetName, setTargetName] = React.useState("")
  const [description, setDescription] = React.useState("")
  const [identityInstruction, setIdentityInstruction] = React.useState("延续参考图的主体身份、核心轮廓与比例；按目标要求改变外观。")
  const requestVersion = React.useRef(0)
  const requestId = React.useRef("")
  const inFlight = React.useRef(false)
  const selection = React.useRef({ assets, imageIds })
  selection.current = { assets, imageIds }
  React.useEffect(() => {
    const version = ++requestVersion.current
    setSubmitting(false); inFlight.current = false; requestId.current = ""
    setPresets([]); setPresetId("free"); setInstruction(""); setAspectRatio("auto"); setError("")
    setIdentityInstruction("延续参考图的主体身份、核心轮廓与比例；按目标要求改变外观。");
    setStyles([]); setTargetMode("supplementary"); setTargetId(""); setTargetName(""); setDescription("")
    const selected = selection.current
    setSource(selected.assets.length === 1 ? {
      imageId: selected.imageIds?.[0] ?? selected.assets[0]!.currentImageId,
      assetId: selected.assets[0]!.assetId, assetName: selected.assets[0]!.assetName, assetType: selected.assets[0]!.assetType,
    } : null)
    if (!open || !projectId) return
    setLoading(true)
    void adapter.listStyles({ projectId }).then((result) => {
      if (version === requestVersion.current) setStyles(result.styles)
    }).catch((cause) => { if (version === requestVersion.current) setError(safeMessage(cause, "造型目录读取失败")) })
    void adapter.listDerivationPresets({ projectId }).then((result) => {
      if (version === requestVersion.current) setPresets(result.presets)
    }).catch((cause) => {
      if (version === requestVersion.current) setError(safeMessage(cause, "快捷预设读取失败，仍可填写制作要求"))
    }).finally(() => { if (version === requestVersion.current) setLoading(false) })
  }, [adapter, open, projectId])
  const change = () => { requestId.current = ""; setError("") }
  const sourceStyle = styles.find((style) => (style.assetId ?? style.galleryStyleId) === source?.assetId)
  const targets = styles.filter((style) => style.entityId === sourceStyle?.entityId && style.galleryStyleId !== sourceStyle.galleryStyleId)
  const validTarget = targetMode === "supplementary" || identityInstruction.trim() && (targetMode === "existing" ? targetId : targetName.trim() && description.trim())
  const submit = async () => {
    if (!projectId || !source || !instruction.trim() || !validTarget || inFlight.current) return
    const version = requestVersion.current
    inFlight.current = true; setSubmitting(true); setError("")
    requestId.current ||= createGalleryRequestId()
    try {
      await adapter.createDerivation({ projectId, imageIds: [source.imageId], presetId: targetMode !== "supplementary" || presetId === "free" ? null : presetId,
        instruction, parameters: { aspectRatio }, requestId: requestId.current,
        ...(targetMode === "existing" ? { target: { kind: "existing", galleryStyleId: targetId, identityInstruction } as const }
          : targetMode === "free" ? { target: { kind: "free", name: targetName, description, identityInstruction } as const } : {}) })
      if (version !== requestVersion.current) return
      notify(targetMode === "supplementary" ? "已创建独立产物，正在原批次执行" : "已创建新造型任务，首张有效图片将自动采用")
      requestId.current = ""
      try { await onCreated() } catch (cause) { notify(safeMessage(cause, "任务已创建，图库刷新失败"), "warning") }
      onOpenChange(false)
    } catch (cause) { if (version === requestVersion.current) setError(safeMessage(cause, "衍生任务创建失败")) }
    finally { if (version === requestVersion.current) { inFlight.current = false; setSubmitting(false) } }
  }
  return <aside aria-label="图库衍生生成抽屉" aria-hidden={!open} inert={!open}
    className={cn("absolute inset-y-0 right-0 z-30 grid w-[min(92vw,28rem)] grid-rows-[auto_minmax(0,1fr)_auto] border-l bg-background text-foreground shadow-2xl transition-transform duration-200 motion-reduce:transition-none", open ? "translate-x-0" : "pointer-events-none translate-x-full")}>
    <header className="flex items-start justify-between gap-3 border-b px-5 py-4">
      <div><h2 className="font-semibold">衍生生成</h2><p className="mt-1 text-xs text-muted-foreground">从选定图片制作一份独立产物，保留各自的当前图与返修历史。</p></div>
      <Button variant="ghost" size="icon" onClick={() => onOpenChange(false)} aria-label="收起衍生生成抽屉"><PanelRightClose /></Button>
    </header>
    <ScrollArea className="min-h-0"><div className="space-y-5 p-5">
      {source && projectId ? <section aria-label="选定来源版本" className="rounded-lg border p-3">
        <img src={adapter.imageUrl({ projectId, imageId: source.imageId })} alt={`${source.assetName}的选定参考版本`} className="h-32 w-full object-contain" />
        <p className="mt-2 text-sm">{source.assetName}</p><p className="break-all text-[10px] text-muted-foreground">选定版本：{source.imageId}</p>
      </section> : <p role="status" className="text-sm text-muted-foreground">请在图片详情中选择一张图片，或在首页只选中一个造型。</p>}
      <div className="space-y-2"><label htmlFor="gallery-target-mode" className="text-xs font-medium">生成目标</label>
        <Select value={targetMode} disabled={submitting} onValueChange={(value) => { change(); setTargetMode(value); setInstruction("") }}>
          <SelectTrigger id="gallery-target-mode" className="w-full"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="supplementary">当前造型的补充图片</SelectItem><SelectItem value="existing">已有目标造型</SelectItem><SelectItem value="free">自由新造型</SelectItem></SelectContent>
        </Select>
      </div>
      {targetMode === "existing" && <div className="space-y-2"><label htmlFor="gallery-target-style" className="text-xs font-medium">同一主体的目标造型</label>
        <Select value={targetId} disabled={submitting} onValueChange={(value) => { change(); setTargetId(value); const selected = targets.find((style) => style.galleryStyleId === value); setInstruction(selected?.description ?? ""); setDescription(selected?.description ?? "") }}>
          <SelectTrigger id="gallery-target-style" className="w-full"><SelectValue placeholder="选择目标造型" /></SelectTrigger>
          <SelectContent>{targets.map((style) => <SelectItem key={style.galleryStyleId} value={style.galleryStyleId}>{style.name} · {style.assetId ?? "自由造型"}</SelectItem>)}</SelectContent>
        </Select>
        {!targets.length && <p className="text-xs text-muted-foreground">暂无其他造型，可选择自由新造型。</p>}
        {description && <p className="whitespace-pre-wrap text-xs text-muted-foreground">当前生产设定：{description}</p>}
      </div>}
      {targetMode === "free" && <div className="space-y-2">
        <label htmlFor="gallery-target-name" className="text-xs font-medium">新造型名称</label>
        <input id="gallery-target-name" className="w-full rounded-md border bg-background p-2 text-sm" value={targetName} maxLength={200} disabled={submitting} onChange={(event) => { change(); setTargetName(event.target.value) }} />
        <label htmlFor="gallery-target-description" className="block text-xs font-medium">外观说明</label>
        <textarea id="gallery-target-description" className="w-full rounded-md border bg-background p-2 text-xs" value={description} rows={3} maxLength={20000} disabled={submitting} onChange={(event) => { change(); setDescription(event.target.value); setInstruction(event.target.value) }} />
        <p className="text-xs text-muted-foreground">归属 {sourceStyle?.entity.name ?? source?.assetName}，保存在图库，不增加正式清单或 Excel 行。</p>
      </div>}
      {targetMode !== "supplementary" && <div className="space-y-2"><label htmlFor="gallery-target-identity" className="text-xs font-medium">身份延续要求</label>
        <textarea id="gallery-target-identity" className="w-full rounded-md border bg-background p-2 text-xs" value={identityInstruction} rows={3} maxLength={20000} disabled={submitting} onChange={(event) => { change(); setIdentityInstruction(event.target.value) }} />
      </div>}
      {targetMode === "supplementary" && <div className="space-y-2"><label className="text-xs font-medium" htmlFor="gallery-derivation-preset">快捷预设</label>
        <Select value={presetId} disabled={submitting || loading} onValueChange={(value) => {
          change(); setPresetId(value); setInstruction(presets.find((item) => item.id === value)?.instruction ?? "")
        }}><SelectTrigger id="gallery-derivation-preset" className="w-full"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="free">自由填写要求</SelectItem>{presets.filter((preset) => !source || preset.acceptedSourceAssetTypes.includes(source.assetType)).map((preset) =>
            <SelectItem key={preset.id} value={preset.id}>{preset.title}</SelectItem>)}</SelectContent>
        </Select>
      </div>}
      <div className="space-y-2"><label htmlFor="gallery-derivation-instruction" className="text-xs font-medium">制作要求（预设带入后可编辑）</label>
        <textarea id="gallery-derivation-instruction" value={instruction} onChange={(event) => { change(); setInstruction(event.target.value) }} disabled={submitting}
          maxLength={20000} rows={10} aria-describedby="gallery-derivation-error" className="w-full resize-y rounded-md border bg-background p-3 text-xs leading-relaxed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" />
      </div>
      <div className="space-y-2"><label htmlFor="gallery-derivation-ratio" className="text-xs font-medium">目标画幅</label>
        <Select value={aspectRatio} disabled={submitting} onValueChange={(value) => { change(); setAspectRatio(value) }}>
          <SelectTrigger id="gallery-derivation-ratio" className="w-full"><SelectValue /></SelectTrigger>
          <SelectContent>{["auto", "1:1", "3:2", "2:3", "16:9", "9:16"].map((ratio) => <SelectItem key={ratio} value={ratio}>{ratio === "auto" ? "按制作要求" : ratio}</SelectItem>)}</SelectContent>
        </Select>
      </div>
      {error && <p id="gallery-derivation-error" role="alert" className="text-xs text-destructive">{error}</p>}
    </div></ScrollArea>
    <footer className="border-t p-4"><Button className="w-full" onClick={() => void submit()} disabled={!source || !instruction.trim() || !validTarget || submitting}>
      {submitting ? <LoaderCircle className="animate-spin" /> : <Sparkles />}{targetMode === "supplementary" ? "创建独立产物" : "生成目标造型"}
    </Button></footer>
  </aside>
}
