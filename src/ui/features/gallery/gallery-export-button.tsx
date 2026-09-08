import * as React from "react"
import { FolderOutput, LoaderCircle } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { GalleryNotify } from "./gallery-types"

export function GalleryExportButton({ projectId, notify }: { projectId: string | null; notify: GalleryNotify }) {
  const [busy, setBusy] = React.useState(false)
  const inFlight = React.useRef(false)
  const supported = typeof window.kaDesktopBridge?.exportGallery === "function"
  const exportGallery = async () => {
    if (!projectId || inFlight.current) return
    const run = window.kaDesktopBridge?.exportGallery
    if (!run) return notify("请在支持目录选择的桌面工作台导出图库", "warning")
    inFlight.current = true
    setBusy(true)
    try {
      const result = await run({ projectId })
      if (result?.ok !== true) throw new Error(result?.error?.message || "图库交付导出失败")
      if (result.data?.canceled) return
      notify(`已导出 ${result.data.fileCount} 张图片到 ${result.data.directory}${result.data.opened ? "" : "；文件夹未能自动打开，请按此路径查看"}`, result.data.opened ? "good" : "warning")
    } catch (error) {
      notify(error instanceof Error ? error.message : "图库交付导出失败", "error")
    } finally { inFlight.current = false; setBusy(false) }
  }
  return <Button variant="default" className="gallery-export-action" size="sm" disabled={!projectId || busy || !supported}
    title={supported ? "导出本季全部已采用主图及补充图片，不受筛选影响" : "请在桌面工作台使用目录选择导出"}
    onClick={() => void exportGallery()}>{busy ? <LoaderCircle className="animate-spin" /> : <FolderOutput />}{busy ? "正在导出图库" : "导出图库"}</Button>
}
