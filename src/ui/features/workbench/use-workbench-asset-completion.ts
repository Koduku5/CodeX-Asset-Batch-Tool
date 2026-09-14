import * as React from "react"

import type { GalleryAdapterLike, GalleryState } from "@/features/gallery/gallery-types"
import type { JsonRecord } from "@/lib/app-types"
import { createLatestRequestGate } from "@/services/latest-request-gate.mjs"
import {
  deriveWorkbenchAssetCompletion,
  loadWorkbenchFormalAssetTargets,
  loadWorkbenchGallerySelection,
} from "@/services/workbench-asset-completion.mjs"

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

const EMPTY_COMPLETION = deriveWorkbenchAssetCompletion(null, []) as AssetCompletion

const completionSourceFingerprint = (snapshot: JsonRecord | null) => JSON.stringify([
  snapshot?.batch?.scope ?? null,
  snapshot?.batch?.counts?.completed ?? null,
  snapshot?.batch?.counts?.failed ?? null,
  snapshot?.assetCounts?.mode ?? null,
  snapshot?.assetCounts?.phase ?? null,
  snapshot?.assetCounts?.total ?? null,
  snapshot?.assetCounts?.byType ?? null,
  snapshot?.assetCounts?.updatedAt ?? null,
])

export function useWorkbenchAssetCompletion({
  adapter,
  enabled = true,
  projectId,
  snapshot,
}: {
  adapter: GalleryAdapterLike
  enabled?: boolean
  projectId: string | null
  snapshot: JsonRecord | null
}) {
  const gate = React.useRef(createLatestRequestGate())
  const formalTargetsRef = React.useRef<{ projectId: string; value: readonly unknown[] } | null>(null)
  const [state, setState] = React.useState<CompletionState>({
    resolvedProjectId: null,
    status: "idle",
    value: EMPTY_COMPLETION,
  })

  const refresh = React.useCallback(async () => {
    const token = gate.current.begin()
    if (!projectId || !enabled) {
      setState({ resolvedProjectId: null, status: "idle", value: EMPTY_COMPLETION })
      return
    }
    setState((current) => current.resolvedProjectId === projectId
      ? { ...current, status: "loading" }
      : {
          resolvedProjectId: projectId,
          status: "loading",
          value: EMPTY_COMPLETION,
        })
    try {
      const [galleryState, formalTargets] = await Promise.all([
        loadWorkbenchGallerySelection(adapter, projectId),
        loadWorkbenchFormalAssetTargets(adapter, projectId),
      ])
      if (!gate.current.isCurrent(token) || galleryState.projectId !== projectId) return
      formalTargetsRef.current = { projectId, value: formalTargets }
      setState({
        resolvedProjectId: projectId,
        status: "ready",
        value: deriveWorkbenchAssetCompletion(galleryState, formalTargets) as AssetCompletion,
      })
    } catch {
      if (!gate.current.isCurrent(token)) return
      setState((current) => current.resolvedProjectId === projectId
        ? { ...current, status: "error" }
        : {
          resolvedProjectId: projectId,
          status: "error",
          value: EMPTY_COMPLETION,
        })
    }
  }, [adapter, enabled, projectId])

  const adoptGalleryState = React.useCallback((galleryState: GalleryState | null) => {
    if (!enabled || !projectId || !galleryState || galleryState.projectId !== projectId) return
    gate.current.invalidate()
    const targets = formalTargetsRef.current
    if (!targets || targets.projectId !== projectId) {
      void refresh()
      return
    }
    setState({
      resolvedProjectId: projectId,
      status: "ready",
      value: deriveWorkbenchAssetCompletion(galleryState, targets.value) as AssetCompletion,
    })
  }, [enabled, projectId, refresh])

  const semanticCompletionSources = completionSourceFingerprint(snapshot)
  React.useEffect(() => {
    if (formalTargetsRef.current?.projectId !== projectId) formalTargetsRef.current = null
    void refresh()
    return () => gate.current.invalidate()
  }, [projectId, semanticCompletionSources, refresh])
  React.useEffect(() => {
    if (!enabled || !projectId || state.status !== 'error') return
    const timer = window.setTimeout(() => void refresh(), 3000)
    return () => window.clearTimeout(timer)
  }, [enabled, projectId, state.status, refresh])

  return {
    ...state,
    adoptGalleryState,
    refresh,
  }
}
