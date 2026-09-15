import * as React from "react"
import type { ProductionWorkbenchChangeSet, ProductionWorkbenchWorkspace, ProductionWorkbenchWorkspaceData } from "./production-workbench-types"

export function useProductionWorkspace(projectId: string | null, indexRevision: string | null, selectedKey: string | null, open: boolean, prefetchDefault = true,
  changeSet: ProductionWorkbenchChangeSet | null = null) {
  const [cache, setCache] = React.useState<Map<string, ProductionWorkbenchWorkspace>>(() => new Map())
  const [loadingKey, setLoadingKey] = React.useState<string | null>(null)
  const [errorByKey, setErrorByKey] = React.useState<Map<string, string>>(() => new Map())
  const defaultLoaded = React.useRef(false)
  const inFlight = React.useRef<Set<string>>(new Set())
  const revisionRef = React.useRef<string | null>(indexRevision)
  const appliedOperation = React.useRef<string | null>(null)
  const projectRef = React.useRef(projectId)
  projectRef.current = projectId
  React.useEffect(() => {
    defaultLoaded.current = false
    inFlight.current.clear()
    revisionRef.current = null
    appliedOperation.current = null
    setCache(new Map())
    setErrorByKey(new Map())
    setLoadingKey(null)
  }, [projectId])
  React.useEffect(() => {
    if (!indexRevision) return
    if (!revisionRef.current) { revisionRef.current = indexRevision; return }
    if (revisionRef.current === indexRevision) return
    revisionRef.current = indexRevision
    if (changeSet?.projectId === projectId && changeSet.index.revision === indexRevision) return
    defaultLoaded.current = false
    inFlight.current.clear()
    setCache(new Map())
    setErrorByKey(new Map())
    setLoadingKey(null)
  }, [changeSet, indexRevision, projectId])
  React.useEffect(() => {
    if (!changeSet || changeSet.projectId !== projectId || appliedOperation.current === changeSet.operationId) return
    appliedOperation.current = changeSet.operationId
    const invalidated = new Set(changeSet.workspaces.invalidatedKeys)
    setCache(current => {
      const next = new Map(current)
      for (const key of invalidated) next.delete(key)
      for (const workspace of changeSet.workspaces.upserts) next.set(workspace.key, workspace)
      return next
    })
    setErrorByKey(current => {
      const next = new Map(current)
      for (const key of invalidated) next.delete(key)
      return next
    })
  }, [changeSet, projectId])
  const load = React.useCallback(async (key: string, { force = false } = {}) => {
    if (!projectId || !open || !key || inFlight.current.has(key)
      || (!force && (cache.has(key) || key === "default" && defaultLoaded.current))) return
    inFlight.current.add(key)
    setLoadingKey(key)
    setErrorByKey(current => { const next = new Map(current); next.delete(key); return next })
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/production-workbench/workspace/${encodeURIComponent(key)}`)
      const body = await response.json()
      if (!response.ok || body.data?.projectId !== projectId || !body.data?.workspace?.key
        || (key !== "default" && body.data.workspace.key !== key)) {
        throw new Error(body.error?.message ?? "读取所选资产资料失败")
      }
      const data = body.data as ProductionWorkbenchWorkspaceData
      if (projectRef.current === projectId) {
        if (key === "default") defaultLoaded.current = true
        setCache(current => new Map(current).set(data.workspace.key, data.workspace))
      }
    } catch (cause) {
      if (projectRef.current === projectId) setErrorByKey(current => new Map(current).set(key,
        cause instanceof Error ? cause.message : "读取所选资产资料失败"))
    } finally {
      inFlight.current.delete(key)
      if (projectRef.current === projectId) setLoadingKey(current => current === key ? null : current)
    }
  }, [cache, open, projectId])
  React.useEffect(() => { if (prefetchDefault && open && projectId && !selectedKey) void load("default") }, [load, open, prefetchDefault, projectId, selectedKey])
  React.useEffect(() => {
    if (selectedKey && loadingKey !== "default" && !inFlight.current.has("default")) void load(selectedKey)
  }, [load, loadingKey, selectedKey])
  return { workspace: selectedKey ? cache.get(selectedKey) ?? null : null,
    loading: loadingKey === "default" || loadingKey === selectedKey, error: selectedKey ? errorByKey.get(selectedKey) ?? "" : "",
    cached: selectedKey ? cache.has(selectedKey) : false,
    refresh: () => selectedKey ? load(selectedKey, { force: true }) : Promise.resolve() }
}
