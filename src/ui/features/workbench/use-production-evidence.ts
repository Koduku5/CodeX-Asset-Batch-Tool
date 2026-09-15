import * as React from "react"
import type { ProductionEvidenceKind, ProductionEvidencePage } from "./production-workbench-types"

type EvidenceCache = Map<ProductionEvidenceKind, ProductionEvidencePage>

export function useProductionEvidence(projectId: string | null, assetKey: string, kind: ProductionEvidenceKind | null) {
  const [cache, setCache] = React.useState<EvidenceCache>(() => new Map())
  const [loadingKind, setLoadingKind] = React.useState<ProductionEvidenceKind | null>(null)
  const [error, setError] = React.useState("")
  const inFlight = React.useRef<Set<ProductionEvidenceKind>>(new Set())
  const identity = React.useRef({ projectId, assetKey })
  identity.current = { projectId, assetKey }
  React.useEffect(() => {
    inFlight.current.clear()
    setCache(new Map())
    setLoadingKind(null)
    setError("")
  }, [projectId, assetKey])
  const load = React.useCallback(async (requestedKind: ProductionEvidenceKind, cursor: string | null = null, force = false) => {
    if (!projectId || inFlight.current.has(requestedKind)) return false
    const existing = cache.get(requestedKind)
    if (!force && !cursor && existing) return true
    inFlight.current.add(requestedKind)
    setLoadingKind(requestedKind)
    setError("")
    try {
      const params = new URLSearchParams({ limit: "50" })
      if (cursor) params.set("cursor", cursor)
      const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/production-workbench/evidence/${encodeURIComponent(assetKey)}/${requestedKind}?${params}`)
      const body = await response.json()
      if (!response.ok || body.data?.projectId !== projectId || body.data?.assetKey !== assetKey
        || body.data?.kind !== requestedKind) throw new Error(body.error?.message ?? "读取证据失败")
      const page = body.data as ProductionEvidencePage
      if (identity.current.projectId !== projectId || identity.current.assetKey !== assetKey) return false
      setCache(current => {
        const previous = current.get(requestedKind)
        const next = new Map(current)
        if (!cursor || !previous) next.set(requestedKind, page)
        else if (previous.sourceVersion !== page.sourceVersion) {
          next.delete(requestedKind)
          setError("证据来源已变化，请重新打开证据。")
        } else next.set(requestedKind, { ...page, items: [...previous.items, ...page.items] })
        return next
      })
      return true
    } catch (cause) {
      if (identity.current.projectId === projectId && identity.current.assetKey === assetKey) {
        setError(cause instanceof Error ? cause.message : "读取证据失败")
      }
      return false
    } finally {
      inFlight.current.delete(requestedKind)
      if (identity.current.projectId === projectId && identity.current.assetKey === assetKey) {
        setLoadingKind(current => current === requestedKind ? null : current)
      }
    }
  }, [assetKey, cache, projectId])
  React.useEffect(() => { if (kind) void load(kind) }, [kind, load])
  const page = kind ? cache.get(kind) ?? null : null
  return { page, loading: kind !== null && loadingKind === kind, error,
    retry: () => kind ? load(kind, null, true) : Promise.resolve(false),
    loadMore: () => kind && page?.nextCursor ? load(kind, page.nextCursor) : Promise.resolve(false) }
}
