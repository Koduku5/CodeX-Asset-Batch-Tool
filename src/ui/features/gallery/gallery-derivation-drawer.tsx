import * as React from "react"
import { LoaderCircle, PanelRightClose, Sparkles } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import type { GalleryAdapterLike, GalleryAsset, GalleryDerivationPreset, GalleryNotify } from "./gallery-types"
import { safeMessage } from "@/lib/error-message"
import { cn } from "@/lib/utils"
import { createGalleryRequestId } from "@/services/gallery-request-id.mjs"
import { createGalleryReadScope } from "@/services/gallery-read-lifecycle.mjs"

export function GalleryDerivationDrawer({ open, onOpenChange, projectId, assets, imageIds, adapter, notify, onCreated }: {
  open: boolean; onOpenChange: (open: boolean) => void; projectId: string | null
  assets: readonly GalleryAsset[]; imageIds?: readonly string[]; adapter: Pick<GalleryAdapterLike, "createDerivationBatch" | "listDerivationPresets" | "thumbnailUrl">
  notify: GalleryNotify; onCreated: () => void | Promise<void>
}) {
  const [presets, setPresets] = React.useState<readonly GalleryDerivationPreset[]>([])
  const [loading, setLoading] = React.useState(false)
  const [submitting, setSubmitting] = React.useState<string | null>(null)
  const [error, setError] = React.useState("")
  const generation = React.useRef(0)
  const inFlight = React.useRef(false)
  const retry = React.useRef<{ key: string; id: string } | null>(null)
  const [readScope] = React.useState(createGalleryReadScope)
  const refresh = React.useCallback(async () => {
    const version = ++generation.current
    if (!open || !projectId) return
    const read = readScope.start("presets")
    setLoading(true); setError("")
    try {
      const result = await adapter.listDerivationPresets({ projectId, signal: read.signal })
      if (version === generation.current) setPresets(result.presets)
    } catch (cause) { if (version === generation.current) setError(safeMessage(cause, "预设读取失败")) }
    finally { read.finish(); if (version === generation.current) setLoading(false) }
  }, [adapter, open, projectId, readScope])
  React.useEffect(() => { setPresets([]); retry.current = null; void refresh(); return () => { generation.current++; readScope.cancelAll() } }, [readScope, refresh])
  const currentIds = assets.map((asset) => asset.currentImageId)
  const valid = assets.length > 0 && assets.every((asset, index) => asset.currentImageId
    && (!imageIds || imageIds[index] === asset.currentImageId)
    && asset.versions.some((version) => version.imageId === asset.currentImageId && version.integrityStatus === "available" && version.outputPurpose === "primary"))
  const submit = async (preset: GalleryDerivationPreset) => {
    if (!projectId || !valid || inFlight.current) return
    const version = generation.current
    inFlight.current = true; setSubmitting(preset.id); setError("")
    const key = JSON.stringify([projectId, currentIds, preset.id])
    if (retry.current?.key !== key) retry.current = { key, id: createGalleryRequestId() }
    try {
      const batch = await adapter.createDerivationBatch({ projectId, presetId: preset.id,
        items: currentIds.map((imageId) => ({ source: { imageId } })), requestId: retry.current.id })
      if (version !== generation.current) return
      notify(`已提交 ${batch.total} 张主图 · ${preset.outputPurpose}`)
      retry.current = null
      try { await onCreated() } catch (cause) { notify(safeMessage(cause, "任务已提交，图库刷新失败"), "warning") }
      onOpenChange(false)
    } catch (cause) { if (version === generation.current) setError(safeMessage(cause, "预设执行失败")) }
    finally { inFlight.current = false; setSubmitting(null) }
  }
  return <aside aria-label="图库衍生生成抽屉" aria-hidden={!open} inert={!open}
    className={cn("studio-glass-panel absolute inset-y-0 right-0 z-30 grid w-[min(92vw,28rem)] grid-rows-[auto_minmax(0,1fr)_auto] border-l bg-background text-foreground shadow-2xl transition-transform duration-200 motion-reduce:transition-none", open ? "translate-x-0" : "pointer-events-none translate-x-full")}>
    <header className="flex items-start justify-between gap-3 border-b px-5 py-4"><div><h2 className="font-semibold">应用预设</h2>
      <p className="mt-1 text-xs text-muted-foreground">对勾选的各自主图执行，结果保存在各自的补充图片里。</p></div>
      <Button variant="ghost" size="icon" onClick={() => onOpenChange(false)} aria-label="收起衍生生成抽屉"><PanelRightClose /></Button></header>
    <ScrollArea className="min-h-0"><div className="space-y-5 p-5">
      <section aria-label="已选主图" className="space-y-2"><h3 className="text-sm font-medium">已选主图 · {assets.length} 张</h3>
        {!assets.length && <p className="text-xs text-muted-foreground">先在图库勾选要处理的主图。</p>}
        <div className="grid grid-cols-3 gap-2">{assets.map((asset) => <div key={asset.assetId} className="min-w-0">
          <img src={projectId ? adapter.thumbnailUrl({ projectId, imageId: asset.currentImageId }) : undefined} alt={asset.assetName} loading="lazy" decoding="async" className="aspect-square w-full rounded-md bg-muted object-contain" />
          <p className="mt-1 break-words text-xs">{asset.assetName}</p>
        </div>)}</div>
        {assets.length > 0 && !valid && <p role="alert" className="text-xs text-destructive">请选择有效的当前主图；历史版本和补充图片不能在这里应用预设。</p>}
      </section>
      <section aria-label="已保存预设" className="space-y-2"><h3 className="text-sm font-medium">点击预设批量执行</h3>
        {loading && <p role="status" className="text-xs">正在读取当前整套预设…</p>}
        {!loading && !presets.length && <p className="text-xs text-muted-foreground">当前整套预设还没有衍生预设，请在 Prompt Studio 的衍生预设中保存或添加模板。</p>}
        {presets.map((preset) => <Button key={preset.id} variant="outline" className="studio-preset-choice h-auto w-full justify-start gap-3 whitespace-normal py-3 text-left"
          disabled={!valid || submitting !== null || loading} onClick={() => void submit(preset)}>
          {submitting === preset.id ? <LoaderCircle className="shrink-0 animate-spin" /> : <Sparkles className="shrink-0" />}
          <span className="min-w-0"><span className="block break-words font-medium">{preset.title}</span>
            <span className="block text-xs text-muted-foreground">{preset.outputPurpose} · {preset.aspectRatio === "auto" ? "自动画幅" : preset.aspectRatio}</span></span>
        </Button>)}
      </section>
      {error && <div role="alert" className="space-y-2 text-xs text-destructive"><p>{error}</p><Button variant="outline" size="sm" disabled={submitting !== null} onClick={() => void refresh()}>刷新预设</Button></div>}
    </div></ScrollArea>
    <footer className="border-t p-4 text-xs text-muted-foreground">同一预设再次执行会保留在同一补充图片项的历史中，每次都使用当时的主图。</footer>
  </aside>
}
