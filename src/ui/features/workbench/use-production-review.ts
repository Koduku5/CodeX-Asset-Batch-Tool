import * as React from "react"
import { lockWorkbenchProduction, writeWorkbenchProduction } from "@/services/production-workbench-adapter.mjs"
import type { ProductionLockDelta, ProductionReviewEditorData, ProductionSaveDelta, ProductionWorkbenchChangeSet, ProductionWorkbenchData, ProductionWorkbenchIndexData, ProductionWorkbenchStatusData, ProductionWorkbenchWorldData, ReviewCommand, ProductionWrite, WorkbenchProduction } from "./production-workbench-types"

const mergeByKey = <T extends { key: string }>(current: T[], removedKeys: string[], upserts: T[]) => {
  const removed = new Set(removedKeys)
  const replacements = new Map(upserts.map(item => [item.key, item]))
  const merged = current.flatMap(item => removed.has(item.key) ? [] : [replacements.get(item.key) ?? item])
  for (const item of upserts) if (!merged.some(existing => existing.key === item.key)) merged.push(item)
  return merged
}

const projectLightweightWorkbench = (index: ProductionWorkbenchIndexData, world: ProductionWorkbenchWorldData | null): ProductionWorkbenchData => {
  const production = index.production ? {
    ...index.production,
    canGenerate: index.production.canGenerate === true,
    canRetry: index.production.canRetry === true,
    blockedReason: index.production.blockedReason ?? null,
    world: world?.world ?? { text: "", genre: "", state: index.production.world.state, canEdit: false, error: null },
    assetsByKey: Object.fromEntries(index.items.map(item => [item.key,
      { state: item.productionState ?? "missing", canEdit: !item.isReuse, error: null }])),
  } as WorkbenchProduction : undefined
  return { schemaVersion: 1, projectId: index.projectId, sourceKind: index.sourceKind,
    revision: index.revision,
    assets: index.items.map(item => ({ ...item, scriptSetting: "", productionNotes: "", roleIdentity: "",
      occurrences: [], scriptEvidence: [], importanceEvidence: [], evidenceUnavailableReason: null,
      importance: { level: null, status: "pending", reason: "", focus: "", stale: false } })),
    worldOverview: world?.worldOverview ?? null,
    review: { canEdit: index.review.canEdit, canInitialize: index.review.canInitialize,
      sourceRevision: index.review.sourceRevision, canUndo: index.review.canUndo, cases: [], entityTargets: [] },
    production };
}

export function useProductionReview(projectId: string | null, open: boolean) {
  const [data, setData] = React.useState<ProductionWorkbenchData | null>(null)
  const [index, setIndex] = React.useState<ProductionWorkbenchIndexData | null>(null)
  const [world, setWorld] = React.useState<ProductionWorkbenchWorldData | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const [notice, setNotice] = React.useState("")
  const [workspaceChangeSet, setWorkspaceChangeSet] = React.useState<ProductionWorkbenchChangeSet | null>(null)
  const projectRef = React.useRef(projectId)
  projectRef.current = projectId
  const requestVersion = React.useRef(0)
  const busyRef = React.useRef(false)
  const lockAttempt = React.useRef<{ projectId: string; expectedRevision: string; operationId: string } | null>(null)
  const pendingWrites = React.useRef(new Map<string, { fingerprint: string; operationId: ReturnType<typeof crypto.randomUUID> }>())
  const pendingReviewWrite = React.useRef<{ fingerprint: string; operationId: string } | null>(null)
  const refreshIndex = React.useCallback(async () => {
    if (!projectId) return false
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/production-workbench/index`)
      const body = await response.json()
      if (!response.ok || body.data?.projectId !== projectId) throw new Error("读取制作队列索引失败")
      const next = body.data as ProductionWorkbenchIndexData
      if (projectRef.current === projectId) setIndex(next)
      return next
    } catch { return null }
  }, [projectId])
  const refreshWorld = React.useCallback(async () => {
    if (!projectId) return false
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/production-workbench/world`)
      const body = await response.json()
      if (!response.ok || body.data?.projectId !== projectId) throw new Error("读取世界观资料失败")
      if (projectRef.current === projectId) setWorld(body.data as ProductionWorkbenchWorldData)
      return true
    } catch { return false }
  }, [projectId])
  const refresh = React.useCallback(async ({ quiet = false } = {}) => {
    if (!projectId) return false
    const version = ++requestVersion.current
    const isCurrent = () => projectRef.current === projectId && version === requestVersion.current
    if (!quiet) { setLoading(true); setError("") }
    try {
      const [nextIndex, worldReady] = await Promise.all([refreshIndex(), refreshWorld()])
      if (!isCurrent() || !nextIndex) return false
      if (nextIndex.review.canInitialize) {
        // Opening the workbench prepares its editable draft, without confirming
        // any identity or starting world/production generation.
        const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/screenplay-pipeline/review`, {
          method: "POST",
        })
        const body = await response.json()
        if (!response.ok) throw new Error(body.error?.message ?? body.message ?? "准备核对资料失败，请刷新重试")
        if (!isCurrent()) return false
        await Promise.all([refreshIndex(), refreshWorld()])
      }
      return worldReady || Boolean(nextIndex)
    } catch (cause) {
      if (projectRef.current === projectId && version === requestVersion.current) setError(cause instanceof Error ? cause.message : "读取制作队列失败")
      return false
    } finally { if (projectRef.current === projectId && version === requestVersion.current) setLoading(false) }
  }, [projectId, refreshIndex, refreshWorld])
  React.useEffect(() => {
    if (index) setData(projectLightweightWorkbench(index, world))
  }, [index, world])
  React.useEffect(() => {
    setData(null); setIndex(null); setWorld(null); setWorkspaceChangeSet(null); setNotice(""); setError("")
    if (open) void refresh()
    return () => { requestVersion.current++ }
  }, [projectId, open, refresh, refreshIndex])
  React.useEffect(() => {
    if (!open || (data?.production?.phase !== "generating" && data?.production?.lock?.state !== "publishing")) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      let delay = 1500
      if (!busyRef.current && projectId) {
        try {
          const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/production-workbench/status`)
          const body = await response.json()
          if (!response.ok || body.data?.projectId !== projectId) throw new Error("核验状态不可用")
          const status = body.data as ProductionWorkbenchStatusData
          delay = status.pollAfterMs
          if (status.active && status.production) {
            setData(current => current?.production ? { ...current,
              production: { ...current.production, phase: status.production!.phase,
                revision: status.production!.revision, progress: status.production!.progress,
                error: status.production!.error,
                world: { ...current.production!.world, state: status.production!.world.state },
                lock: status.production!.lock ? { ...current.production!.lock,
                  ...status.production!.lock, result: current.production!.lock?.result ?? null } : current.production!.lock } } : current)
          } else await refresh({ quiet: true })
        } catch { delay = 5000 }
      }
      if (!cancelled) timer = setTimeout(() => void poll(), delay)
    }
    timer = setTimeout(() => void poll(), 1500)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [open, projectId, data?.production?.phase, data?.production?.lock?.state, refresh])
  const writeProduction: ProductionWrite = async (operation, payload = {}) => {
    if (!projectId || busyRef.current || !data?.production?.revision) return false
    busyRef.current = true; setBusy(true); setError(""); setNotice("")
    const writeKey = `${operation}:${payload.assetKey ?? "world"}`
    const fingerprint = JSON.stringify({ operation, payload, expectedRevision: data.production.revision })
    const pending = pendingWrites.current.get(writeKey)
    const operationId = pending?.fingerprint === fingerprint ? pending.operationId : crypto.randomUUID()
    pendingWrites.current.set(writeKey, { fingerprint, operationId })
    try {
      const next = await writeWorkbenchProduction(projectId, operation,
        { ...payload, expectedRevision: data.production.revision }, { operationId })
      if (projectRef.current !== projectId) return false
      requestVersion.current++
      if ((next as ProductionSaveDelta).kind === "asset" || (next as ProductionSaveDelta).kind === "world") {
        const delta = next as ProductionSaveDelta
        if (delta.kind === "world" && delta.production.world) setWorld(current => ({ schemaVersion: 1,
          projectId, revision: delta.production.revision, world: delta.production.world!,
          worldOverview: { text: delta.production.world!.text, genre: delta.production.world!.genre,
            revision: delta.production.revision } }))
        setData(current => {
          if (!current?.production) return current
          const production = { ...current.production, ...delta.production,
            ...(delta.kind === "world" && delta.production.world ? { world: delta.production.world } : {}),
            ...(delta.kind === "asset" && delta.workspace?.production?.status ? { assetsByKey: { ...current.production.assetsByKey,
              [delta.workspace.key]: delta.workspace.production.status } } : {}) }
          if (delta.kind === "world" && delta.production.world) return { ...current, production,
            worldOverview: { text: delta.production.world.text, genre: delta.production.world.genre, revision: delta.production.revision } }
          if (delta.kind === "asset" && delta.workspace) return { ...current, production,
            assets: current.assets.map(asset => asset.key === delta.workspace!.key
              ? { ...asset, productionNotes: delta.workspace!.productionNotes } : asset) }
          return { ...current, production }
        })
      } else setData(next)
      setLoading(false)
      void refreshIndex()
      lockAttempt.current = null
      pendingWrites.current.delete(writeKey)
      setNotice(operation === "generate" ? "已提交制作内容生成，可关闭工作台，稍后返回查看实际进度。" : "已保存制作内容。")
      return true
    } catch (cause) {
      if (projectRef.current === projectId) {
        if (!(cause as { outcomeUnknown?: boolean })?.outcomeUnknown) pendingWrites.current.delete(writeKey)
        if ((cause as { status?: number })?.status === 409) await refresh({ quiet: true })
        setError(cause instanceof Error ? cause.message : "制作内容保存失败，输入内容已保留。")
      }
      return false
    } finally { busyRef.current = false; setBusy(false) }
  }
  const canConfirmLock = lockAttempt.current?.projectId === projectId && data?.production?.lock?.state === "published"
    && data.production.lock.operationId === lockAttempt.current?.operationId
  const lockProduction = async () => {
    if (!projectId || busyRef.current || !data?.production?.revision || (!data.production.lock?.canLock && !canConfirmLock)) return false
    if (lockAttempt.current?.projectId !== projectId) {
      const lock = data.production.lock
      if (lock && ["failed", "publishing"].includes(lock.state)) {
        if (!lock.operationId || !lock.retryExpectedRevision) {
          setError("服务未返回本次发布的完整重试记录，请刷新资料后重试。")
          return false
        }
        lockAttempt.current = { projectId, expectedRevision: lock.retryExpectedRevision, operationId: lock.operationId }
      } else lockAttempt.current = { projectId, expectedRevision: data.production.revision, operationId: crypto.randomUUID() }
    }
    const attempt = lockAttempt.current
    busyRef.current = true; setBusy(true); setError(""); setNotice("")
    try {
      const next = await lockWorkbenchProduction(projectId, attempt)
      if (projectRef.current !== projectId) return false
      requestVersion.current++
      if ((next as ProductionLockDelta).kind === "lock") {
        const delta = next as ProductionLockDelta
        setIndex(delta.index)
        setWorld(delta.world)
      } else setData(next as ProductionWorkbenchData)
      setLoading(false)
      lockAttempt.current = null
      return true
    } catch (cause) {
      if (projectRef.current === projectId) {
        await refresh({ quiet: true })
        setError(cause instanceof Error ? cause.message : "锁定或导出未确认完成，请重试。")
      }
      return false
    } finally { busyRef.current = false; setBusy(false) }
  }
  const write = async (kind: "command" | "undo", command?: ReviewCommand) => {
    if (!projectId || busyRef.current || !index) return false
    if (!data?.review?.sourceRevision) { setError("核对资料尚未准备完成，请刷新重试。"); return false }
    const requestPayload = { sourceRevision: data.review.sourceRevision, ...(command ? { command } : {}) }
    const fingerprint = JSON.stringify({ kind, requestPayload })
    const operationId = pendingReviewWrite.current?.fingerprint === fingerprint
      ? pendingReviewWrite.current.operationId : crypto.randomUUID()
    pendingReviewWrite.current = { fingerprint, operationId }
    busyRef.current = true; setBusy(true); setError(""); setNotice("")
    const applyChangeSet = (changeSet: ProductionWorkbenchChangeSet) => {
      if (changeSet.projectId !== projectId || changeSet.operationId !== operationId) {
        throw new Error("服务返回的结构变更不属于当前操作，请刷新资料。")
      }
      setIndex(current => current ? { ...current,
        revision: changeSet.index.revision,
        sourceKind: changeSet.index.sourceKind,
        assetCount: changeSet.index.assetCount,
        categoryCounts: changeSet.index.categoryCounts,
        review: changeSet.index.review,
        production: changeSet.index.production,
        items: mergeByKey(current.items, changeSet.index.removedKeys, changeSet.index.upserts)
          .sort((left, right) => left.sourceOrder - right.sourceOrder) } : current)
      setWorkspaceChangeSet(changeSet)
    }
    const reconcile = async () => {
      try {
        const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/production-workbench/review/operations/${encodeURIComponent(operationId)}`)
        const body = await response.json()
        return response.ok && body.data?.completed ? body.data.changeSet as ProductionWorkbenchChangeSet : null
      } catch { return null }
    }
    try {
      const endpoint = `/api/projects/${encodeURIComponent(projectId)}/screenplay-pipeline/review/${kind}`
      let response: Response
      try {
        response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
          ...requestPayload, operationId,
        }) })
      } catch (cause) {
        const reconciled = await reconcile()
        if (!reconciled) throw cause
        applyChangeSet(reconciled)
        pendingReviewWrite.current = null
        setNotice(kind === "undo" ? "已确认撤销结果并更新受影响资料。" : "已确认原操作完成并更新受影响资料。")
        return true
      }
      const body = await response.json()
      if (!response.ok) {
        if (response.status >= 500) {
          const reconciled = await reconcile()
          if (reconciled) {
            applyChangeSet(reconciled)
            pendingReviewWrite.current = null
            setNotice(kind === "undo" ? "已确认撤销结果并更新受影响资料。" : "已确认原操作完成并更新受影响资料。")
            return true
          }
        } else pendingReviewWrite.current = null
        throw new Error(body.error?.message ?? body.message ?? "保存审核结果失败")
      }
      if (projectRef.current !== projectId) return false
      lockAttempt.current = null
      const changeSet = body.data?.workbenchChangeSet as ProductionWorkbenchChangeSet | undefined
      if (!changeSet) throw new Error("审核操作已提交，但服务未返回权威变更集，请刷新资料。")
      applyChangeSet(changeSet)
      pendingReviewWrite.current = null
      setNotice(kind === "undo" ? "已撤销上一次操作，并更新受影响资料。" : "已保存，并更新受影响资料与证据归属。")
      return true
    } catch (cause) {
      if (projectRef.current === projectId) setError(cause instanceof Error ? cause.message : "保存审核结果失败")
      return false
    } finally { busyRef.current = false; setBusy(false) }
  }
  const loadReviewEditor = async (assetKey: string) => {
    if (!projectId || !assetKey) return null
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/production-workbench/review-editor/${encodeURIComponent(assetKey)}`)
      const body = await response.json()
      if (!response.ok || body.data?.projectId !== projectId || body.data?.asset?.key !== assetKey) {
        throw new Error(body.error?.message ?? "读取结构审核资料失败")
      }
      return body.data as ProductionReviewEditorData
    } catch (cause) {
      if (projectRef.current === projectId) setError(cause instanceof Error ? cause.message : "读取结构审核资料失败")
      return null
    }
  }
  return { data, index, loading, busy, error, notice, refresh: async (options?: { quiet?: boolean }) => {
    const [full] = await Promise.all([refresh(options), refreshIndex()]); return full
  }, writeProduction, lockProduction, canConfirmLock,
    workspaceChangeSet, loadReviewEditor,
    mutate: (command: ReviewCommand) => write("command", command), undo: () => write("undo") }
}
