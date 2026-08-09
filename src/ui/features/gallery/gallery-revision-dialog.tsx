import * as React from "react"
import { LoaderCircle, Sparkles } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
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
} from "@/features/gallery/gallery-types"
import { safeMessage } from "@/features/workbench/workbench-utils"

export function GalleryRevisionDialog({
  open,
  onOpenChange,
  projectId,
  assets,
  imageIds,
  adapter,
  notify,
  onCreated,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  projectId: string | null
  assets: readonly GalleryAsset[]
  imageIds: readonly string[]
  adapter: GalleryAdapterLike
  notify: GalleryNotify
  onCreated: () => void | Promise<void>
}) {
  const [instruction, setInstruction] = React.useState("")
  const [submitting, setSubmitting] = React.useState(false)
  const [error, setError] = React.useState("")

  React.useEffect(() => {
    setInstruction("")
    setError("")
    setSubmitting(false)
  }, [open, projectId])

  const submit = async () => {
    if (!projectId || !imageIds.length || !instruction.trim()) return
    setSubmitting(true)
    setError("")
    try {
      const receipt = await adapter.createRevision({
        projectId,
        imageIds: [...imageIds],
        instruction,
      })
      try {
        const handoff = await adapter.prepareRevision({ projectId, batchId: receipt.batchId })
        if (handoff.available && handoff.prepared && handoff.sessionDispatched) {
          notify(`返修批次已创建，${receipt.imageIds.length} 张参考图已交给 Codex ImageGen`)
        } else if (handoff.available && handoff.prepared && handoff.copied) {
          notify("返修批次已创建，交接内容已复制；请在 Codex 中粘贴后继续", "warning")
        } else {
          notify("返修批次已创建，可稍后派发", "warning")
        }
      } catch (handoffError) {
        notify(`返修批次已创建，但自动派发未完成：${safeMessage(handoffError, "请稍后重试")}`, "warning")
      }
      await onCreated()
      onOpenChange(false)
    } catch (submitError) {
      setError(safeMessage(submitError, "返修批次创建失败"))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !submitting && onOpenChange(next)}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle>提交图片返修</DialogTitle>
            <Badge variant="info">已选 {imageIds.length} 张</Badge>
          </div>
          <DialogDescription>
            同一条返修意见会分别应用到所有选中图片。每张原图都将作为 ImageGen 的参考输入，新结果作为待审核版本保留。
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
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
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="gallery-revision-instruction">统一返修意见</Label>
              <span className="text-[10px] text-muted-foreground">{instruction.length} / 4000</span>
            </div>
            <Textarea
              id="gallery-revision-instruction"
              value={instruction}
              onChange={(event) => setInstruction(event.target.value)}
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
          {error && <p id="gallery-revision-error" role="alert" className="text-xs text-destructive">{error}</p>}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>取消</Button>
          <Button onClick={() => void submit()} disabled={submitting || !instruction.trim() || !imageIds.length}>
            {submitting ? <LoaderCircle className="animate-spin" /> : <Sparkles />}
            创建返修批次
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
