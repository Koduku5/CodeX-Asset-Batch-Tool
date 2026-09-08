import * as React from "react"
import { ImagePlus, LoaderCircle, Sparkles } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import type {
  GalleryAdapterLike,
  GalleryAsset,
  GalleryNotify,
  GalleryRevisionReference,
} from "@/features/gallery/gallery-types"
import { safeMessage } from "@/lib/error-message"
import { createGalleryRequestId } from "@/services/gallery-request-id.mjs"

export function GalleryRevisionDialog({
  open,
  onOpenChange,
  projectId,
  assets,
  imageIds,
  referenceAssets,
  thumbnailUrl,
  adapter,
  notify,
  onCreated,
  sourceLabel,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  projectId: string | null
  assets: readonly GalleryAsset[]
  imageIds: readonly string[]
  referenceAssets: readonly GalleryAsset[]
  thumbnailUrl: (imageId: string) => string
  adapter: GalleryAdapterLike
  notify: GalleryNotify
  onCreated: () => void | Promise<void>
  sourceLabel?: string
}) {
  const [instruction, setInstruction] = React.useState("")
  const [mode, setMode] = React.useState<"image_edit" | "prompt_redraw">("image_edit")
  const [referenceIds, setReferenceIds] = React.useState<Set<string>>(new Set())
  const [uploadedReferences, setUploadedReferences] = React.useState<GalleryRevisionReference[]>([])
  const [uploadingReferences, setUploadingReferences] = React.useState(false)
  const [submitting, setSubmitting] = React.useState(false)
  const [error, setError] = React.useState("")
  const activeProjectId = React.useRef(projectId)
  const referenceUploadRef = React.useRef<HTMLInputElement>(null)
  const submitRequestId = React.useRef("")
  const submitInFlight = React.useRef(false)
  const sourceImageFingerprint = imageIds.join("\0")
  activeProjectId.current = projectId

  React.useEffect(() => {
    setInstruction("")
    setMode("image_edit")
    setReferenceIds(new Set())
    setUploadedReferences([])
    setUploadingReferences(false)
    setError("")
    setSubmitting(false)
    submitRequestId.current = ""
    submitInFlight.current = false
  }, [open, projectId])

  React.useEffect(() => {
    if (!submitInFlight.current) submitRequestId.current = ""
  }, [sourceImageFingerprint])

  const invalidateSubmitRequest = () => {
    if (!submitInFlight.current) submitRequestId.current = ""
  }

  const referenceCandidates = React.useMemo(() => referenceAssets.filter((asset) => (
    !imageIds.includes(asset.currentImageId)
    && asset.versions.some((version) => (
      version.imageId === asset.currentImageId && version.integrityStatus === "available"
    ))
  )), [imageIds, referenceAssets])

  const toggleReference = (imageId: string, checked: boolean) => {
    invalidateSubmitRequest()
    setReferenceIds((current) => {
      const next = new Set(current)
      if (checked) {
        if (next.size >= 4) return current
        next.add(imageId)
      } else next.delete(imageId)
      return next
    })
  }

  const uploadReferences = async (files: FileList | File[]) => {
    if (!projectId || uploadingReferences) return
    const available = Math.max(0, 4 - referenceIds.size)
    const pending = Array.from(files).slice(0, available)
    if (!pending.length) {
      setError("每批 Prompt 重绘最多使用 4 张补充参考图。")
      return
    }
    setUploadingReferences(true)
    setError("")
    try {
      for (const file of pending) {
        const uploaded = await adapter.uploadRevisionReference({ projectId, file })
        if (imageIds.includes(uploaded.referenceId)) {
          setError("上传图片与历史源图内容相同，不能同时作为补充参考图。")
          continue
        }
        setUploadedReferences((current) => current.some((entry) => entry.referenceId === uploaded.referenceId)
          ? current
          : [...current, uploaded])
        setReferenceIds((current) => current.size >= 4 || current.has(uploaded.referenceId)
          ? current
          : new Set(current).add(uploaded.referenceId))
        invalidateSubmitRequest()
      }
    } catch (uploadError) {
      setError(safeMessage(uploadError, "补充参考图上传失败"))
    } finally {
      setUploadingReferences(false)
      if (referenceUploadRef.current) referenceUploadRef.current.value = ""
    }
  }

  const submit = async () => {
    if (!projectId || !imageIds.length || !instruction.trim() || submitInFlight.current) return
    const selectedReferenceIds = [...referenceIds]
    const requestProjectId = projectId
    submitInFlight.current = true
    setSubmitting(true)
    setError("")
    if (!submitRequestId.current) {
      submitRequestId.current = createGalleryRequestId()
    }
    try {
      const receipt = await adapter.createRevision({
        projectId,
        imageIds: [...imageIds],
        instruction,
        mode,
        referenceIds: selectedReferenceIds,
        requestId: submitRequestId.current,
      })
      if (activeProjectId.current !== requestProjectId) return
      notify(mode === "prompt_redraw"
        ? `Prompt 重绘批次已创建，${receipt.imageIds.length} 张图片会异步准备并自动出图`
        : `返修批次已创建，${receipt.imageIds.length} 张图片会在项目空闲后自动派发`)
      submitRequestId.current = ""
      try {
        await onCreated()
      } catch (refreshError) {
        notify(safeMessage(refreshError, "返修批次已创建，但图库状态刷新失败"), "warning")
      }
      onOpenChange(false)
    } catch (submitError) {
      if (activeProjectId.current === requestProjectId) {
        setError(safeMessage(submitError, "返修批次创建失败"))
      }
    } finally {
      submitInFlight.current = false
      if (activeProjectId.current === requestProjectId) setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !submitting && onOpenChange(next)}>
      <DialogContent className="studio-control-theme studio-workspace-theme dark max-w-xl">
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle>提交图片返修</DialogTitle>
            <Badge variant="info">已选 {imageIds.length} 张</Badge>
          </div>
          <DialogDescription>
            同一条返修意见会分别应用到所有选中图片。返修和 Prompt 重绘都会新建待审核版本，不会覆盖原图。
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {imageIds.length === 1 && <figure className="flex items-center gap-3 rounded-lg border p-3">
            <img src={thumbnailUrl(imageIds[0])} alt="本次返修使用的图片" className="h-24 w-20 rounded object-contain" />
            <figcaption className="min-w-0 text-sm">{sourceLabel ?? assets[0]?.assetName}<span className="mt-1 block text-xs text-muted-foreground">本次继续修改这张图片</span></figcaption>
          </figure>}
          <div className="max-h-28 overflow-auto rounded-lg border bg-muted/15 p-3" aria-label="返修资产列表">
            <ul className="space-y-1 text-xs">
              {assets.map((asset) => (
                <li key={asset.assetId} className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{asset.assetId}</span>
                  <span className="truncate">{asset.assetName}</span>
                </li>
              ))}
            </ul>
          </div>
          <div className="space-y-2">
            <Label>返修方式</Label>
            <div className="grid grid-cols-2 gap-2">
              <Button type="button" variant={mode === "image_edit" ? "default" : "outline"} onClick={() => { invalidateSubmitRequest(); setMode("image_edit") }} disabled={submitting} className="h-auto min-h-16 justify-start whitespace-normal text-left">
                <span><span className="block font-medium">参考原图修改</span><span className="block pt-1 text-[10px] opacity-80">原图将直接交给 ImageGen，尽量保留人物、构图与结构。</span></span>
              </Button>
              <Button type="button" variant={mode === "prompt_redraw" ? "default" : "outline"} onClick={() => { invalidateSubmitRequest(); setMode("prompt_redraw") }} disabled={submitting} className="h-auto min-h-16 justify-start whitespace-normal text-left">
                <span><span className="block font-medium">按 Prompt 重绘</span><span className="block pt-1 text-[10px] opacity-80">先分析原图并重建最终 Prompt；原图不会作为 ImageGen 输入。</span></span>
              </Button>
            </div>
          </div>
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="gallery-revision-instruction">{imageIds.length === 1 ? "返修意见" : "统一返修意见"}</Label>
              <span className="text-[10px] text-muted-foreground">{instruction.length} / 4000</span>
            </div>
            <Textarea
              id="gallery-revision-instruction"
              value={instruction}
              onChange={(event) => { invalidateSubmitRequest(); setInstruction(event.target.value) }}
              maxLength={4000}
              rows={6}
              autoFocus
              placeholder="例如：保持人物、服装与构图不变，将左手姿势调整为自然下垂，并修复手指细节。"
              aria-describedby={error ? "gallery-revision-error" : "gallery-revision-help"}
            />
            <p id="gallery-revision-help" className="text-[10px] leading-relaxed text-muted-foreground">
              尽量明确要修改的区域；未点名部分会要求保持不变。
            </p>
          </div>
          {mode === "prompt_redraw" && <div className="space-y-2">
            <input
              ref={referenceUploadRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/bmp"
              multiple
              className="sr-only"
              aria-label="上传图库返修补充参考图"
              onChange={(event) => void uploadReferences(event.currentTarget.files ?? [])}
            />
            <div className="flex items-center justify-between gap-2">
              <Label>从图库选择补充参考图（可选）</Label>
              <span className="text-[10px] text-muted-foreground">{referenceIds.size}/4 张，所有选中项共用</span>
            </div>
            <div className="flex items-center justify-between gap-2 rounded-lg border border-dashed px-3 py-2">
              <span className="text-[10px] text-muted-foreground">也可以上传本批专用参考图；它们不会进入 Prompt Studio 类别参考。</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={submitting || uploadingReferences || referenceIds.size >= 4}
                onClick={() => referenceUploadRef.current?.click()}
              >
                {uploadingReferences ? <LoaderCircle className="animate-spin" /> : <ImagePlus />}
                上传
              </Button>
            </div>
            {uploadedReferences.length > 0 && (
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                {uploadedReferences.map((reference) => <label key={reference.referenceId} className="flex cursor-pointer items-center gap-2 rounded-md border bg-primary/5 p-2 has-[[data-state=checked]]:border-primary">
                  <Checkbox
                    checked={referenceIds.has(reference.referenceId)}
                    disabled={submitting}
                    onCheckedChange={(checked) => toggleReference(reference.referenceId, checked === true)}
                    aria-label={`选择已上传补充参考图 ${reference.sourceName}`}
                  />
                  <img src={adapter.revisionReferenceContentUrl({ projectId: projectId!, referenceId: reference.referenceId })} alt="" className="size-10 shrink-0 rounded object-cover" />
                  <span className="min-w-0 truncate text-[10px]">{reference.sourceName}</span>
                </label>)}
              </div>
            )}
            {referenceCandidates.length ? (
              <div className="grid max-h-48 grid-cols-2 gap-2 overflow-y-auto rounded-lg border bg-muted/10 p-2 sm:grid-cols-3">
                {referenceCandidates.map((asset) => {
                  const imageId = asset.currentImageId
                  const selected = referenceIds.has(imageId)
                  const disabled = !selected && referenceIds.size >= 4
                  return <label key={imageId} className="flex cursor-pointer items-center gap-2 rounded-md border bg-background p-2 has-[[data-state=checked]]:border-primary has-[[data-state=checked]]:bg-primary/5">
                    <Checkbox
                      checked={selected}
                      disabled={disabled || submitting}
                      onCheckedChange={(checked) => toggleReference(imageId, checked === true)}
                      aria-label={`选择补充参考图 ${asset.assetName}`}
                    />
                    <img src={thumbnailUrl(imageId)} alt="" className="size-10 shrink-0 rounded object-cover" />
                    <span className="min-w-0 truncate text-[10px]">{asset.assetName}</span>
                  </label>
                })}
              </div>
            ) : (
              <p className="rounded-lg border border-dashed px-3 py-4 text-center text-[10px] text-muted-foreground">当前已加载图库中没有其他可用图片</p>
            )}
            <p className="text-[10px] leading-relaxed text-muted-foreground">
              历史原图只用于理解当前画面；此处的补充参考图才会同时传给 SDK 分析和 ImageGen。
            </p>
          </div>}
          {error && <p id="gallery-revision-error" role="alert" className="text-xs text-destructive">{error}</p>}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>取消</Button>
          <Button onClick={() => void submit()} disabled={submitting || !instruction.trim() || !imageIds.length}>
            {submitting ? <LoaderCircle className="animate-spin" /> : <Sparkles />}
            {mode === "prompt_redraw" ? "创建并异步准备" : "创建返修批次"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
