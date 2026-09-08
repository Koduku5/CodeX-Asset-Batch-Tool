import * as React from "react"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"

export function GalleryReferenceDialog({ imageId, imageUrl, onClose }: {
  imageId: string | null; imageUrl: (imageId: string) => string; onClose: () => void
}) {
  const [unavailable, setUnavailable] = React.useState(false)
  React.useEffect(() => setUnavailable(false), [imageId])
  return <Dialog open={Boolean(imageId)} onOpenChange={(open) => { if (!open) onClose() }}>
    <DialogContent className="studio-control-theme studio-workspace-theme dark max-w-3xl"><DialogHeader><DialogTitle>制作来源图片</DialogTitle>
      <DialogDescription className="break-all">参考版本：{imageId}</DialogDescription></DialogHeader>
      {imageId && (unavailable ? <p role="status" className="text-sm text-muted-foreground">来源图片已删除或不可读取；目标图片及其来源记录仍保留。</p>
        : <img src={imageUrl(imageId)} alt="选定的跨造型参考图片" className="max-h-[65vh] w-full object-contain" onError={() => setUnavailable(true)} />)}
    </DialogContent>
  </Dialog>
}
