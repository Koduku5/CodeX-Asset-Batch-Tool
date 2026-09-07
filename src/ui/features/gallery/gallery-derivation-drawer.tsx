import * as React from "react"
import { LoaderCircle, PanelRightClose, Sparkles, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import type { GalleryAdapterLike, GalleryAsset, GalleryDerivationPreset, GalleryNotify, GalleryStyle } from "./gallery-types"
import type { DerivationDemand, DerivationTarget } from "./gallery-derivation-types"
import { safeMessage } from "@/lib/error-message"
import { cn } from "@/lib/utils"
import { createGalleryRequestId } from "@/services/gallery-request-id.mjs"

type Source = { key: string; imageId: string | null; assetId: string; name: string; assetType: GalleryAsset["assetType"] }
const field = "w-full rounded-md border bg-background p-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
export function GalleryDerivationDrawer({ open, onOpenChange, projectId, assets, imageIds, adapter, notify, onCreated }: {
  open: boolean; onOpenChange: (open: boolean) => void; projectId: string | null
  assets: readonly GalleryAsset[]; imageIds?: readonly string[]; adapter: GalleryAdapterLike
  notify: GalleryNotify; onCreated: () => void | Promise<void>
}) {
  const [presets, setPresets] = React.useState<readonly GalleryDerivationPreset[]>([])
  const [styles, setStyles] = React.useState<readonly GalleryStyle[]>([])
  const [sources, setSources] = React.useState<Source[]>([])
  const [presetId, setPresetId] = React.useState("free")
  const [instruction, setInstruction] = React.useState("")
  const [aspectRatio, setAspectRatio] = React.useState("auto")
  const [targetMode, setTargetMode] = React.useState("supplementary")
  const [targetIds, setTargetIds] = React.useState<Record<string, string>>({})
  const [targetName, setTargetName] = React.useState("")
  const [description, setDescription] = React.useState("")
  const [identityInstruction, setIdentityInstruction] = React.useState("延续各自参考图的主体身份、核心轮廓与比例；按目标要求改变外观。")
  const [submitting, setSubmitting] = React.useState(false)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState("")
  const requestVersion = React.useRef(0)
  const requestId = React.useRef("")
  const inFlight = React.useRef(false)
  const selection = React.useRef({ assets, imageIds })
  selection.current = { assets, imageIds }
  React.useEffect(() => {
    const version = ++requestVersion.current
    setSubmitting(false); inFlight.current = false; requestId.current = ""
    setPresets([]); setStyles([]); setPresetId("free"); setInstruction(""); setAspectRatio("auto"); setError("")
    setTargetMode("supplementary"); setTargetIds({}); setTargetName(""); setDescription("")
    setIdentityInstruction("延续各自参考图的主体身份、核心轮廓与比例；按目标要求改变外观。")
    const selected = selection.current
    setSources(selected.assets.map((asset, index) => ({ key: selected.imageIds?.[index] ?? asset.currentImageId,
      imageId: selected.imageIds?.[index] ?? asset.currentImageId, assetId: asset.assetId, name: asset.assetName, assetType: asset.assetType })))
    if (!open || !projectId) return
    setLoading(true)
    void Promise.all([adapter.listStyles({ projectId }), adapter.listDerivationPresets({ projectId })]).then(([catalog, choices]) => {
      if (version !== requestVersion.current) return
      setStyles(catalog.styles); setPresets(choices.presets)
    }).catch((cause) => { if (version === requestVersion.current) setError(safeMessage(cause, "衍生配置读取失败")) })
      .finally(() => { if (version === requestVersion.current) setLoading(false) })
  }, [adapter, open, projectId])
  const change = () => { requestId.current = ""; setError("") }
  const styleFor = (source: Source) => styles.find((style) => (style.assetId ?? style.galleryStyleId) === source.assetId)
  const validTarget = targetMode === "supplementary" || identityInstruction.trim() && (targetMode === "existing"
    ? sources.every((source) => targetIds[source.key]) : targetName.trim() && description.trim())
  const waiting = sources.filter((source) => !source.imageId).length
  const addStyle = (style: GalleryStyle) => {
    if (presetId !== "free" && !presets.find((preset) => preset.id === presetId)?.acceptedSourceAssetTypes.includes(style.assetType)) setPresetId("free")
    change(); setSources((current) => [...current, { key: style.galleryStyleId, imageId: style.currentImageId,
      assetId: style.assetId ?? style.galleryStyleId, name: `${style.entity.name} · ${style.name}`, assetType: style.assetType }])
  }
  const submit = async () => {
    if (!projectId || !sources.length || !instruction.trim() || !validTarget || inFlight.current) return
    const version = requestVersion.current
    inFlight.current = true; setSubmitting(true); setError(""); requestId.current ||= createGalleryRequestId()
    try {
      const items: DerivationDemand[] = sources.map((source) => {
        let target: DerivationTarget | undefined
        if (targetMode === "existing") target = { kind: "existing", galleryStyleId: targetIds[source.key]!, identityInstruction }
        if (targetMode === "free") target = { kind: "free", name: targetName, description, identityInstruction }
        const sourceStyle = styleFor(source)
        if (!source.imageId && !sourceStyle) throw new Error("等待的参考造型已不存在")
        return { source: source.imageId ? { imageId: source.imageId } : { galleryStyleId: sourceStyle!.galleryStyleId }, ...(target ? { target } : {}) }
      })
      const batch = await adapter.createDerivationBatch({ projectId, items, instruction, parameters: { aspectRatio },
        presetId: targetMode === "supplementary" && presetId !== "free" ? presetId : null, requestId: requestId.current })
      if (version !== requestVersion.current) return
      notify(`已启动 ${batch.total} 项衍生：${batch.queued} 项已就绪，${batch.waiting_reference} 项等待参考图`)
      requestId.current = ""
      try { await onCreated() } catch (cause) { notify(safeMessage(cause, "批次已创建，图库刷新失败"), "warning") }
      onOpenChange(false)
    } catch (cause) { if (version === requestVersion.current) setError(safeMessage(cause, "衍生批次创建失败")) }
    finally { if (version === requestVersion.current) { inFlight.current = false; setSubmitting(false) } }
  }
  return <aside aria-label="图库衍生生成抽屉" aria-hidden={!open} inert={!open}
    className={cn("absolute inset-y-0 right-0 z-30 grid w-[min(92vw,28rem)] grid-rows-[auto_minmax(0,1fr)_auto] border-l bg-background text-foreground shadow-2xl transition-transform duration-200 motion-reduce:transition-none", open ? "translate-x-0" : "pointer-events-none translate-x-full")}>
    <header className="flex items-start justify-between gap-3 border-b px-5 py-4"><div><h2 className="font-semibold">衍生生成</h2>
      <p className="mt-1 text-xs text-muted-foreground">共享变化要求，每个对象使用自己的参考图片；缺图项在原批次等待。</p></div>
      <Button variant="ghost" size="icon" onClick={() => onOpenChange(false)} aria-label="收起衍生生成抽屉"><PanelRightClose /></Button></header>
    <ScrollArea className="min-h-0"><div className="space-y-5 p-5">
      <section aria-label="选定来源版本" className="space-y-2"><h3 className="text-sm font-medium">参考来源 · {sources.length} 项</h3>
        {!sources.length && <p className="text-xs text-muted-foreground">勾选图库图片，或从下方添加参考造型；尚无图的造型也能加入。</p>}
        {sources.map((source) => <div key={source.key} className="flex items-center gap-2 rounded-md border p-2">
          {source.imageId && projectId ? <img src={adapter.imageUrl({ projectId, imageId: source.imageId })} alt={`${source.name}的选定参考版本`} className="size-14 shrink-0 object-contain" />
            : <span className="grid size-14 shrink-0 place-items-center rounded bg-muted text-xs text-muted-foreground">等待补图</span>}
          <div className="min-w-0 flex-1"><p className="break-words text-xs">{source.name}</p><p className="break-all text-[10px] text-muted-foreground">{source.imageId ? `选定版本：${source.imageId}` : "等待该造型主图就绪"}</p></div>
          <Button variant="ghost" size="icon" disabled={submitting} aria-label={`移除参考 ${source.name}`} onClick={() => { change(); setSources((current) => current.filter((item) => item.key !== source.key)) }}><X /></Button>
        </div>)}
        <details className="rounded-md border p-2"><summary className="cursor-pointer text-xs font-medium">添加参考造型（包含待补图）</summary>
          <div className="mt-2 max-h-52 space-y-1 overflow-y-auto">{styles.filter((style) => !sources.some((source) => source.assetId === (style.assetId ?? style.galleryStyleId))).map((style) =>
            <Button key={style.galleryStyleId} variant="ghost" className="h-auto w-full justify-start whitespace-normal text-left text-xs" disabled={submitting}
              onClick={() => addStyle(style)}>{style.entity.name} · {style.name}{style.currentImageId ? "" : " · 等待参考图"}</Button>)}
            {loading && <p role="status" className="text-xs">正在读取造型…</p>}</div>
        </details>
      </section>
      <div className="space-y-2"><label htmlFor="gallery-target-mode" className="text-xs font-medium">生成目标</label>
        <Select value={targetMode} disabled={submitting} onValueChange={(value) => { change(); setTargetMode(value); setInstruction("") }}>
          <SelectTrigger id="gallery-target-mode" className="w-full"><SelectValue /></SelectTrigger><SelectContent>
            <SelectItem value="supplementary">各自造型的补充图片</SelectItem><SelectItem value="existing">各自已有的目标造型</SelectItem><SelectItem value="free">各自的自由新造型</SelectItem>
          </SelectContent></Select></div>
      {targetMode === "existing" && sources.map((source, index) => {
        const sourceStyle = styleFor(source)
        const targets = styles.filter((style) => style.entityId === sourceStyle?.entityId && style.galleryStyleId !== sourceStyle?.galleryStyleId)
        const selected = targets.find((style) => style.galleryStyleId === targetIds[source.key])
        return <div key={source.key} className="space-y-2"><label htmlFor={`gallery-target-style-${index}`} className="text-xs font-medium">{source.name}的目标造型</label>
          <Select value={targetIds[source.key] ?? ""} disabled={submitting} onValueChange={(value) => {
            change(); setTargetIds((current) => ({ ...current, [source.key]: value }))
            if (sources.length === 1) setInstruction(targets.find((style) => style.galleryStyleId === value)?.description ?? "")
          }}><SelectTrigger id={`gallery-target-style-${index}`} className="w-full"><SelectValue placeholder="选择同一主体的目标造型" /></SelectTrigger>
            <SelectContent>{targets.map((style) => <SelectItem key={style.galleryStyleId} value={style.galleryStyleId}>{style.name} · {style.assetId ?? "自由造型"}</SelectItem>)}</SelectContent></Select>
          {!targets.length && <p className="text-xs text-muted-foreground">暂无其他造型，可选择自由新造型。</p>}
          {selected && <p className="whitespace-pre-wrap text-xs text-muted-foreground">当前生产设定：{selected.description}</p>}</div>
      })}
      {targetMode === "free" && <div className="space-y-2"><label htmlFor="gallery-target-name" className="text-xs font-medium">新造型名称</label>
        <input id="gallery-target-name" className={field} value={targetName} maxLength={200} disabled={submitting} onChange={(event) => { change(); setTargetName(event.target.value) }} />
        <label htmlFor="gallery-target-description" className="block text-xs font-medium">外观说明</label>
        <textarea id="gallery-target-description" className={field} value={description} rows={3} maxLength={20000} disabled={submitting} onChange={(event) => { change(); setDescription(event.target.value); setInstruction(event.target.value) }} />
        <p className="text-xs text-muted-foreground">分别登记到各自主体，不增加正式清单或 Excel 行。</p></div>}
      {targetMode !== "supplementary" && <div className="space-y-2"><label htmlFor="gallery-target-identity" className="text-xs font-medium">身份延续要求</label>
        <textarea id="gallery-target-identity" className={field} value={identityInstruction} rows={3} maxLength={20000} disabled={submitting} onChange={(event) => { change(); setIdentityInstruction(event.target.value) }} /></div>}
      {targetMode === "supplementary" && <div className="space-y-2"><label htmlFor="gallery-derivation-preset" className="text-xs font-medium">快捷预设</label>
        <Select value={presetId} disabled={submitting || loading} onValueChange={(value) => { change(); setPresetId(value); setInstruction(presets.find((item) => item.id === value)?.instruction ?? "") }}>
          <SelectTrigger id="gallery-derivation-preset" className="w-full"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="free">自由填写要求</SelectItem>
            {presets.filter((preset) => sources.every((source) => preset.acceptedSourceAssetTypes.includes(source.assetType))).map((preset) => <SelectItem key={preset.id} value={preset.id}>{preset.title}</SelectItem>)}</SelectContent></Select></div>}
      <div className="space-y-2"><label htmlFor="gallery-derivation-instruction" className="text-xs font-medium">共享变化要求（每项保留各自的身份与目标设定）</label>
        <textarea id="gallery-derivation-instruction" className={field} value={instruction} rows={6} maxLength={20000} aria-describedby="gallery-derivation-error" disabled={submitting} onChange={(event) => { change(); setInstruction(event.target.value) }} /></div>
      <div className="space-y-2"><label htmlFor="gallery-derivation-ratio" className="text-xs font-medium">目标画幅</label>
        <Select value={aspectRatio} disabled={submitting} onValueChange={(value) => { change(); setAspectRatio(value) }}><SelectTrigger id="gallery-derivation-ratio" className="w-full"><SelectValue /></SelectTrigger>
          <SelectContent>{["auto", "1:1", "3:2", "2:3", "16:9", "9:16"].map((ratio) => <SelectItem key={ratio} value={ratio}>{ratio === "auto" ? "按制作要求" : ratio}</SelectItem>)}</SelectContent></Select></div>
      {error && <p id="gallery-derivation-error" role="alert" className="text-xs text-destructive">{error}</p>}
    </div></ScrollArea>
    <footer className="space-y-2 border-t p-4"><p className="text-xs text-muted-foreground">共 {sources.length} 项 · {sources.length - waiting} 项有参考图 · {waiting} 项等待补图</p>
      <Button className="w-full" onClick={() => void submit()} disabled={!sources.length || !instruction.trim() || !validTarget || submitting || loading}>
        {submitting ? <LoaderCircle className="animate-spin" /> : <Sparkles />}启动衍生批次</Button></footer>
  </aside>
}
