import * as React from "react"

import type { GalleryAdapterLike, GalleryState } from "@/features/gallery/gallery-types"
import type { JsonRecord } from "@/lib/app-types"
import { createLatestRequestGate } from "@/services/latest-request-gate.mjs"
import { deriveWorkbenchAssetCompletion } from "@/services/workbench-asset-completion.mjs"

export type AssetCompletionCategory = {
  key: "characters" | "creatures" | "extras" | "scenes" | "props"
  label: string
  total: number
  completed: number
}

export type AssetCompletion = {
  categories: readonly AssetCompletionCategory[]
  completed: number
  percent: number
  total: number
}

type CompletionState = {
  resolvedProjectId: string | null
  status: "idle" | "loading" | "ready" | "error"
  value: AssetCompletion
}

const EMPTY_COMPLETION = deriveWorkbenchAssetCompletion(null, {}) as AssetCompletion

const batchFingerprint = (snapshot: JsonRecord | null) => JSON.stringify([
  snapshot?.batch?.scope ?? null,
  snapshot?.batch?.counts?.selected ?? null,
  snapshot?.batch?.counts?.completed ?? null,
  snapshot?.batch?.counts?.failed ?? null,
  snapshot?.assetCounts?.mode ?? null,
  snapshot?.assetCounts?.byType ?? null,
])

export function useWorkbenchAssetCompletion({
  adapter,
  projectId,
  snapshot,
}: {
  adapter: GalleryAdapterLike
  projectId: string | null
  snapshot: JsonRecord | null
}) {
  const assetCountsByType = snapshot?.assetCounts?.byType
  const totals = React.useMemo(() => (
    assetCountsByType && typeof assetCountsByType === "object"
      ? assetCountsByType as JsonRecord
      : {}
  ), [assetCountsByType])
  const gate = React.useRef(createLatestRequestGate())
  const [state, setState] = React.useState<CompletionState>({
    resolvedProjectId: null,
    status: "idle",
    value: EMPTY_COMPLETION,
  })

  const adoptGalleryState = React.useCallback((galleryState: GalleryState | null) => {
    if (!projectId || !galleryState || galleryState.projectId !== projectId) return
    gate.current.invalidate()
    setState({
      resolvedProjectId: projectId,
      status: "ready",
      value: deriveWorkbenchAssetCompletion(galleryState, totals) as AssetCompletion,
    })
  }, [projectId, totals])

  const refresh = React.useCallback(async () => {
    const token = gate.current.begin()
    if (!projectId) {
      setState({ resolvedProjectId: null, status: "idle", value: deriveWorkbenchAssetCompletion(null, totals) as AssetCompletion })
      return
    }
    setState((current) => current.resolvedProjectId === projectId
      ? { ...current, status: "loading" }
      : {
          resolvedProjectId: projectId,
          status: "loading",
          value: deriveWorkbenchAssetCompletion(null, totals) as AssetCompletion,
        })
    try {
      const galleryState = await adapter.getState({ projectId })
      if (!gate.current.isCurrent(token) || galleryState.projectId !== projectId) return
      setState({
        resolvedProjectId: projectId,
        status: "ready",
        value: deriveWorkbenchAssetCompletion(galleryState, totals) as AssetCompletion,
      })
    } catch {
      if (!gate.current.isCurrent(token)) return
      setState((current) => current.resolvedProjectId === projectId
        ? { ...current, status: "error" }
        : {
            resolvedProjectId: projectId,
            status: "error",
            value: deriveWorkbenchAssetCompletion(null, totals) as AssetCompletion,
          })
    }
  }, [adapter, projectId, totals])

  const semanticBatch = batchFingerprint(snapshot)
  React.useEffect(() => {
    void refresh()
    return () => gate.current.invalidate()
  }, [projectId, semanticBatch, refresh])

  return {
    ...state,
    adoptGalleryState,
    refresh,
  }
}
