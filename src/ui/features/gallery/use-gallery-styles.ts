import * as React from "react"
import type { GalleryAdapterLike, GalleryState, GalleryStyle } from "./gallery-types"

export function useGalleryStyles(adapter: GalleryAdapterLike, projectId: string | null, open: boolean, state: GalleryState | null) {
  const [styles, setStyles] = React.useState<readonly GalleryStyle[]>([])
  const [error, setError] = React.useState("")
  const [loading, setLoading] = React.useState(false)
  const [attempt, retry] = React.useReducer((n: number) => n + 1, 0)
  React.useEffect(() => { setStyles([]); setError("") }, [open, projectId])
  React.useEffect(() => {
    if (!open || !projectId) return
    let active = true
    setLoading(true)
    void adapter.listStyles({ projectId }).then((catalog) => {
      if (active) { setStyles(catalog.styles); setError("") }
    }).catch((cause) => {
      if (active) setError(cause instanceof Error ? cause.message : "读取造型失败")
    }).finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [adapter, attempt, open, projectId, state])
  return { styles, error, loading, retry }
}
