import * as React from "react"
import type { GalleryAdapterLike, GalleryStyle } from "./gallery-types"
import { createGalleryReadScope } from "@/services/gallery-read-lifecycle.mjs"

export function useGalleryStyles(adapter: GalleryAdapterLike, projectId: string | null, open: boolean, refreshVersion = 0) {
  const [styles, setStyles] = React.useState<readonly GalleryStyle[]>([])
  const [error, setError] = React.useState("")
  const [loading, setLoading] = React.useState(false)
  const [attempt, retry] = React.useReducer((n: number) => n + 1, 0)
  const [readScope] = React.useState(createGalleryReadScope)
  React.useEffect(() => { setStyles([]); setError("") }, [open, projectId])
  React.useEffect(() => {
    if (!open || !projectId) return
    let active = true
    const read = readScope.start("styles")
    setLoading(true)
    void adapter.listStyles({ projectId, signal: read.signal }).then((catalog) => {
      if (active) { setStyles(catalog.styles); setError("") }
    }).catch((cause) => {
      if (active) setError(cause instanceof Error ? cause.message : "读取造型失败")
    }).finally(() => { read.finish(); if (active) setLoading(false) })
    return () => { active = false; readScope.cancelAll() }
  }, [adapter, attempt, open, projectId, readScope, refreshVersion])
  return { styles, error, loading, retry }
}
