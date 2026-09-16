import * as React from "react"
import type { ProductionWorkbenchChangeSet, ProductionWorkbenchWorkspace, ProductionWorkbenchWorkspaceData } from "./production-workbench-types"

type ProductionWorkspaceSessionOptions = {
  projectId: string | null; indexRevision: string | null; open: boolean; requestedKeys: Array<string | null | undefined>
  prefetchDefault?: boolean; changeSet?: ProductionWorkbenchChangeSet | null
}

export function useProductionWorkspaceSession({ projectId, indexRevision, open, requestedKeys, prefetchDefault = false,
  changeSet = null }: ProductionWorkspaceSessionOptions) {
  const [cache, setCache] = React.useState<Map<string, ProductionWorkbenchWorkspace>>(() => new Map())
  const [loadingKeys, setLoadingKeys] = React.useState<Set<string>>(() => new Set())
  const [errorByKey, setErrorByKey] = React.useState<Map<string, string>>(() => new Map())
  const cacheRef = React.useRef(cache)
  const defaultLoaded = React.useRef(false)
  const inFlight = React.useRef<Map<string, symbol>>(new Map())
  const revisionRef = React.useRef<string | null>(indexRevision)
  const appliedOperation = React.useRef<string | null>(null)
  const context = { projectId, indexRevision, open }
  const contextRef = React.useRef(context)
  contextRef.current = context
  const replaceCache = (next: Map<string, ProductionWorkbenchWorkspace>) => { cacheRef.current = next; setCache(next) }
  React.useEffect(() => {
    defaultLoaded.current = false
    inFlight.current.clear()
    revisionRef.current = indexRevision
    appliedOperation.current = null
    replaceCache(new Map())
    setErrorByKey(new Map())
    setLoadingKeys(new Set())
  }, [projectId])
  React.useEffect(() => {
    if (open) return
    defaultLoaded.current = false
    inFlight.current.clear()
    replaceCache(new Map())
    setErrorByKey(new Map())
    setLoadingKeys(new Set())
  }, [open])
  React.useEffect(() => {
    if (!indexRevision) return
    if (!revisionRef.current) { revisionRef.current = indexRevision; return }
    if (revisionRef.current === indexRevision) return
    revisionRef.current = indexRevision
    defaultLoaded.current = false
    inFlight.current.clear()
    setLoadingKeys(new Set())
    if (changeSet?.projectId === projectId && changeSet.index.revision === indexRevision) return
    replaceCache(new Map())
    setErrorByKey(new Map())
  }, [changeSet, indexRevision, projectId])
  React.useEffect(() => {
    if (!open || !changeSet || changeSet.projectId !== projectId || appliedOperation.current === changeSet.operationId) return
    appliedOperation.current = changeSet.operationId
    const invalidated = new Set(changeSet.workspaces.invalidatedKeys)
    const affected = new Set([...invalidated, ...changeSet.workspaces.upserts.map(workspace => workspace.key)])
    for (const key of affected) inFlight.current.delete(key)
    setLoadingKeys(current => new Set([...current].filter(key => !affected.has(key))))
    const nextCache = new Map(cacheRef.current)
    for (const key of invalidated) nextCache.delete(key)
    for (const workspace of changeSet.workspaces.upserts) nextCache.set(workspace.key, workspace)
    replaceCache(nextCache)
    setErrorByKey(current => {
      const next = new Map(current)
      for (const key of invalidated) next.delete(key)
      return next
    })
  }, [changeSet, open, projectId])
  const load = React.useCallback(async (key: string, { force = false } = {}) => {
    if (!projectId || !open || !key || inFlight.current.has(key)
      || (!force && (cacheRef.current.has(key) || key === "default" && defaultLoaded.current))) return
    const request = Symbol(key)
    const requestContext = contextRef.current
    inFlight.current.set(key, request)
    setLoadingKeys(current => new Set(current).add(key))
    setErrorByKey(current => { const next = new Map(current); next.delete(key); return next })
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/production-workbench/workspace/${encodeURIComponent(key)}`)
      const body = await response.json()
      if (!response.ok || body.data?.projectId !== projectId || !body.data?.workspace?.key
        || (key !== "default" && body.data.workspace.key !== key)) {
        throw new Error(body.error?.message ?? "读取所选资产资料失败")
      }
      const data = body.data as ProductionWorkbenchWorkspaceData
      const currentContext = contextRef.current
      const currentRevision = currentContext.indexRevision === requestContext.indexRevision
        || requestContext.indexRevision === null && currentContext.indexRevision === data.revision
      if (currentContext.projectId === requestContext.projectId && currentContext.open && currentRevision
        && inFlight.current.get(key) === request) {
        if (key === "default") defaultLoaded.current = true
        setCache(current => {
          const next = new Map(current).set(data.workspace.key, data.workspace)
          cacheRef.current = next
          return next
        })
      }
    } catch (cause) {
      const currentContext = contextRef.current
      if (currentContext.projectId === requestContext.projectId && currentContext.open
        && currentContext.indexRevision === requestContext.indexRevision && inFlight.current.get(key) === request) setErrorByKey(current => new Map(current).set(key,
        cause instanceof Error ? cause.message : "读取所选资产资料失败"))
    } finally {
      if (inFlight.current.get(key) === request) {
        inFlight.current.delete(key)
        setLoadingKeys(current => { const next = new Set(current); next.delete(key); return next })
      }
    }
  }, [indexRevision, open, projectId])
  const requestedSignature = requestedKeys.filter(Boolean).join("\u0000")
  const defaultLoading = loadingKeys.has("default")
  React.useEffect(() => {
    const keys = [...new Set(requestedKeys.filter((key): key is string => !!key))]
    if (prefetchDefault && !keys.length) void load("default")
    if (defaultLoading) return
    for (const key of keys) void load(key)
  }, [defaultLoading, load, prefetchDefault, requestedSignature])
  const read = (key: string | null | undefined) => ({
    workspace: key ? cache.get(key) ?? null : null,
    loading: loadingKeys.has(key ?? "default"), error: key ? errorByKey.get(key) ?? "" : "",
    cached: key ? cache.has(key) : false,
    refresh: () => key ? load(key, { force: true }) : Promise.resolve(),
  })
  return { read }
}
