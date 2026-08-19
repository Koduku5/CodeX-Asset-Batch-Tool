import * as React from "react"

import type { GalleryAdapterLike, GalleryNotify, GalleryPoolConfig } from "@/features/gallery/gallery-types"
import { safeMessage } from "@/lib/error-message"

export function useGalleryPoolConfig({
  adapter,
  notify,
  open,
  projectId,
}: {
  adapter: GalleryAdapterLike
  notify: GalleryNotify
  open: boolean
  projectId: string | null
}) {
  const [config, setConfig] = React.useState<GalleryPoolConfig | null>(null)
  const [saving, setSaving] = React.useState(false)
  const generation = React.useRef(0)

  React.useEffect(() => {
    const current = ++generation.current
    setConfig(null)
    if (!open || !projectId) return
    void adapter.getGalleryPoolConfig({ projectId }).then((value) => {
      if (generation.current === current) setConfig(value)
    }).catch((error) => {
      if (generation.current === current) notify(safeMessage(error, "读取图库并发配置失败"), "error")
    })
  }, [adapter, notify, open, projectId])

  const update = React.useCallback(async (concurrency: number) => {
    if (!projectId || saving) return
    const current = generation.current
    setSaving(true)
    try {
      const value = await adapter.updateGalleryPoolConfig({ projectId, concurrency })
      if (generation.current === current) {
        setConfig(value)
        notify(`图库任务并发已设为 ${value.configured}`)
      }
    } catch (error) {
      if (generation.current === current) notify(safeMessage(error, "保存图库并发配置失败"), "error")
    } finally {
      if (generation.current === current) setSaving(false)
    }
  }, [adapter, notify, projectId, saving])

  return { config, saving, update }
}
