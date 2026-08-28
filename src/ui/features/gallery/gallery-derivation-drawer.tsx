import * as React from "react"
import { LoaderCircle, PanelRightClose, Sparkles } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { GALLERY_ASSET_LABELS } from "@/features/gallery/gallery-constants"
import type {
  GalleryAdapterLike,
  GalleryAsset,
  GalleryDerivationPreset,
  GalleryNotify,
} from "@/features/gallery/gallery-types"
import { safeMessage } from "@/lib/error-message"
import { cn } from "@/lib/utils"

export function GalleryDerivationDrawer({
  open,
  onOpenChange,
  projectId,
  assets,
  adapter,
  notify,
  onCreated,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  projectId: string | null
  assets: readonly GalleryAsset[]
  adapter: GalleryAdapterLike
  notify: GalleryNotify
  onCreated: () => void | Promise<void>
}) {
  const [presets, setPresets] = React.useState<readonly GalleryDerivationPreset[]>([])
  const [presetId, setPresetId] = React.useState("")
  const [loading, setLoading] = React.useState(false)
  const [submitting, setSubmitting] = React.useState(false)
  const [error, setError] = React.useState("")
  const requestVersion = React.useRef(0)
  const submitRequestId = React.useRef("")
  const submitInFlight = React.useRef(false)
  const preset = React.useMemo(
    () => presets.find((item) => item.id === presetId) ?? null,
    [presetId, presets],
  )
  const compatibleAssets = React.useMemo(
    () => preset ? assets.filter((asset) => (
      preset.acceptedSourceAssetTypes.includes(asset.assetType)
    )) : [],
    [assets, preset],
  )
  const compatibleImageIds = React.useMemo(
    () => compatibleAssets.map((asset) => asset.currentImageId),
    [compatibleAssets],
  )
  const compatibleImageFingerprint = compatibleImageIds.join("\0")
  const ignoredCount = assets.length - compatibleAssets.length

  React.useEffect(() => {
    requestVersion.current += 1
    setPresets([])
    setPresetId("")
    setError("")
    setLoading(false)
    setSubmitting(false)
    submitRequestId.current = ""
    submitInFlight.current = false
    if (!open || !projectId) return
    const request = requestVersion.current
    setLoading(true)
    void adapter.listDerivationPresets({ projectId }).then((result) => {
      if (request !== requestVersion.current) return
      if (!result.presets.length) throw new Error("当前没有可用的图片衍生预设")
      setPresets(result.presets)
      setPresetId(result.presets[0]!.id)
    }).catch((loadError) => {
      if (request === requestVersion.current) {
        setError(safeMessage(loadError, "衍生功能读取失败"))
      }
    }).finally(() => {
      if (request === requestVersion.current) setLoading(false)
    })
  }, [adapter, open, projectId])

  React.useEffect(() => {
    if (!submitInFlight.current) submitRequestId.current = ""
  }, [compatibleImageFingerprint, presetId])

  const submit = async () => {
    if (!projectId || !preset || !compatibleImageIds.length || submitInFlight.current) return
    const request = requestVersion.current
    submitInFlight.current = true
    setSubmitting(true)
    setError("")
    if (!submitRequestId.current) {
      const bytes = crypto.getRandomValues(new Uint8Array(16))
      submitRequestId.current = [...bytes]
        .map((value) => value.toString(16).padStart(2, "0"))
        .join("")
    }
    try {
      const receipt = await adapter.createDerivation({
        projectId,
        imageIds: compatibleImageIds,
        presetId: preset.id,
        requestId: submitRequestId.current,
      })
      if (request !== requestVersion.current) return
      notify(`已为 ${receipt.sourceImageIds.length} 项资产创建“${receipt.preset.title}”批次`)
      submitRequestId.current = ""
      try {
        await onCreated()
      } catch (refreshError) {
        notify(safeMessage(refreshError, "图片衍生批次已创建，但图库状态刷新失败"), "warning")
      }
      onOpenChange(false)
    } catch (submitError) {
      if (request === requestVersion.current) {
        setError(safeMessage(submitError, "图片衍生批次创建失败"))
      }
    } finally {
      submitInFlight.current = false
      if (request === requestVersion.current) setSubmitting(false)
    }
  }

  return (
    <aside
      aria-label="图库衍生生成抽屉"
      aria-hidden={!open}
      inert={!open}
      className={cn(
        "absolute inset-y-0 right-0 z-30 grid w-[min(92vw,28rem)] grid-rows-[auto_minmax(0,1fr)_auto] border-l bg-background shadow-2xl transition-transform duration-200 motion-reduce:transition-none",
        open ? "translate-x-0" : "pointer-events-none translate-x-full",
      )}
    >
      <Button
        variant="outline"
        size="icon"
        className="absolute top-1/2 left-0 z-10 h-14 w-12 -translate-x-full -translate-y-1/2 rounded-r-none rounded-l-xl border-r-0 bg-popover shadow-panel"
        onClick={() => onOpenChange(false)}
        aria-label="收起衍生生成抽屉"
      >
        <PanelRightClose />
      </Button>

      <header className="border-b px-5 py-4">
        <div>
          <h2 className="font-semibold">衍生生成</h2>
          <p className="mt-1 text-xs text-muted-foreground">选择固定预设，对每项兼容资产分别生成一个绑定版本。</p>
        </div>
      </header>

      <ScrollArea className="min-h-0">
        <div className="space-y-5 p-5">
          <section>
            <h3 className="mb-3 text-xs font-semibold">衍生功能</h3>
            {loading ? (
                <p className="flex items-center gap-2 text-xs text-muted-foreground"><LoaderCircle className="size-4 animate-spin" />正在读取功能…</p>
              ) : presets.length ? (
                <div className="space-y-3">
                  <Select value={presetId} onValueChange={(value) => {
                    submitRequestId.current = ""
                    setPresetId(value)
                  }} disabled={submitting}>
                    <SelectTrigger className="w-full" aria-label="选择图片衍生预设">
                      <SelectValue placeholder="选择衍生功能" />
                    </SelectTrigger>
                    <SelectContent>
                      {presets.map((item) => (
                        <SelectItem key={`${item.id}@${item.version}`} value={item.id}>
                          {item.title} · v{item.version}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {preset && <div className="rounded-xl border border-primary/40 bg-primary/5 p-4 ring-1 ring-primary/10">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-sm font-semibold">{preset.title}</p>
                    <Badge variant="info">v{preset.version}</Badge>
                  </div>
                  <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{preset.description}</p>
                  <dl className="mt-3 grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
                    <dt>资产类型</dt><dd>{GALLERY_ASSET_LABELS[preset.assetType]}</dd>
                    <dt>输入用途</dt><dd>{preset.sourcePurpose === "primary" ? "主图版本" : preset.sourcePurpose}</dd>
                    <dt>输出用途</dt><dd>{preset.outputPurpose}</dd>
                  </dl>
                  </div>}
                  {ignoredCount > 0 && <p className="text-[10px] text-warning">已选图片中有 {ignoredCount} 项与此预设类型不兼容，本次不会执行。</p>}
                </div>
              ) : null}
          </section>

          {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
        </div>
      </ScrollArea>

      <footer className="border-t p-4">
        <Button className="w-full" onClick={() => void submit()} disabled={!preset || !compatibleAssets.length || loading || submitting}>
          {submitting ? <LoaderCircle className="animate-spin" /> : <Sparkles />}
          为 {compatibleAssets.length} 项资产执行{preset ? `“${preset.title}”` : "衍生生成"}
        </Button>
      </footer>
    </aside>
  )
}
