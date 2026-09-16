import * as React from "react"
import { lockWorkbenchProduction, writeWorkbenchProduction } from "@/services/production-workbench-adapter.mjs"
import type { ProductionLockDelta, ProductionReviewEditorData, ProductionSaveDelta, ProductionWorkbenchChangeSet, ProductionWorkbenchIndexData, ProductionWorkbenchStatusData, ProductionWorkbenchWorldData, ReviewCommand, ProductionWrite } from "./production-workbench-types"
import { reduceProductionWorkbenchReadSession, type ProductionWorkbenchReadSnapshot } from "./production-workbench-read-session"

export function useProductionReview(projectId: string | null, open: boolean) {
  const [snapshot, setSnapshot] = React.useState<ProductionWorkbenchReadSnapshot | null>(null)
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
    if (!projectId) return null
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/production-workbench/index`)
      const body = await response.json()
      if (!response.ok || body.data?.projectId !== projectId) throw new Error("读取制作队列索引失败")
      return body.data as ProductionWorkbenchIndexData
    } catch { return null }
  }, [projectId])
  const refreshWorld = React.useCallback(async () => {
    if (!projectId) return null
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/production-workbench/world`)
      const body = await response.json()
      if (!response.ok || body.data?.projectId !== projectId) throw new Error("读取世界观资料失败")
      return body.data as ProductionWorkbenchWorldData
    } catch { return null }
  }, [projectId])
  const reconcileIndex = React.useCallback(async () => {
    const version = requestVersion.current
    const next = await refreshIndex()
    if (!next || projectRef.current !== projectId || requestVersion.current !== version) return false
    setSnapshot(current => current
      ? reduceProductionWorkbenchReadSession(current, { type: "index-refreshed", index: next }) : current)
    return true
  }, [projectId, refreshIndex])
  const refresh = React.useCallback(async ({ quiet = false } = {}) => {
    if (!projectId) return false
    const version = ++requestVersion.current
    const isCurrent = () => projectRef.current === projectId && version === requestVersion.current
    if (!quiet) { setLoading(true); setError("") }
    try {
      let [nextIndex, nextWorld] = await Promise.all([refreshIndex(), refreshWorld()])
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
        ;[nextIndex, nextWorld] = await Promise.all([refreshIndex(), refreshWorld()])
        if (!isCurrent() || !nextIndex) return false
      }
      setSnapshot(reduceProductionWorkbenchReadSession(null,
        { type: "read-completed", index: nextIndex, world: nextWorld }))
      return true
    } catch (cause) {
      if (projectRef.current === projectId && version === requestVersion.current) setError(cause instanceof Error ? cause.message : "读取制作队列失败")
      return false
    } finally { if (projectRef.current === projectId && version === requestVersion.current) setLoading(false) }
  }, [projectId, refreshIndex, refreshWorld])
  React.useEffect(() => {
    setSnapshot(null); setWorkspaceChangeSet(null); setNotice(""); setError("")
    if (open) void refresh()
    return () => { requestVersion.current++ }
  }, [projectId, open, refresh])
  React.useEffect(() => {
    if (!open || (snapshot?.production?.phase !== "generating" && snapshot?.production?.lock?.state !== "publishing")) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      let delay = 1500
      if (!busyRef.current && projectId) {
        const version = requestVersion.current
        try {
          const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/production-workbench/status`)
          const body = await response.json()
          if (!response.ok || body.data?.projectId !== projectId) throw new Error("核验状态不可用")
          const status = body.data as ProductionWorkbenchStatusData
          delay = status.pollAfterMs
          if (projectRef.current !== projectId || requestVersion.current !== version) {
            // A newer refresh owns the visible snapshot; keep polling without applying this response.
          } else if (status.active && status.production) {
            setSnapshot(current => current
              ? reduceProductionWorkbenchReadSession(current, { type: "status-observed", status }) : current)
          } else await refresh({ quiet: true })
        } catch { delay = 5000 }
      }
      if (!cancelled) timer = setTimeout(() => void poll(), delay)
    }
    timer = setTimeout(() => void poll(), 1500)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [open, projectId, snapshot?.production?.phase, snapshot?.production?.lock?.state, refresh])
  const writeProduction: ProductionWrite = async (operation, payload = {}) => {
    if (!projectId || busyRef.current || !snapshot?.production?.revision) return false
    busyRef.current = true; setBusy(true); setError(""); setNotice("")
    const writeKey = `${operation}:${payload.assetKey ?? "world"}`
    const fingerprint = JSON.stringify({ operation, payload, expectedRevision: snapshot.production.revision })
    const pending = pendingWrites.current.get(writeKey)
    const operationId = pending?.fingerprint === fingerprint ? pending.operationId : crypto.randomUUID()
    pendingWrites.current.set(writeKey, { fingerprint, operationId })
    try {
      const next = await writeWorkbenchProduction(projectId, operation,
        { ...payload, expectedRevision: snapshot.production.revision }, { operationId })
      if (projectRef.current !== projectId) return false
      requestVersion.current++
      if ((next as ProductionSaveDelta).kind === "asset" || (next as ProductionSaveDelta).kind === "world") {
        const delta = next as ProductionSaveDelta
        setSnapshot(current => current
          ? reduceProductionWorkbenchReadSession(current, { type: "production-saved", delta }) : current)
      } else throw new Error("服务未返回制作内容变更")
      setLoading(false)
      void reconcileIndex()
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
  const canConfirmLock = lockAttempt.current?.projectId === projectId && snapshot?.production?.lock?.state === "published"
    && snapshot.production.lock.operationId === lockAttempt.current?.operationId
  const lockProduction = async () => {
    if (!projectId || busyRef.current || !snapshot?.production?.revision || (!snapshot.production.lock?.canLock && !canConfirmLock)) return false
    if (lockAttempt.current?.projectId !== projectId) {
      const lock = snapshot.production.lock
      if (lock && ["failed", "publishing"].includes(lock.state)) {
        if (!lock.operationId || !lock.retryExpectedRevision) {
          setError("服务未返回本次发布的完整重试记录，请刷新资料后重试。")
          return false
        }
        lockAttempt.current = { projectId, expectedRevision: lock.retryExpectedRevision, operationId: lock.operationId }
      } else lockAttempt.current = { projectId, expectedRevision: snapshot.production.revision, operationId: crypto.randomUUID() }
    }
    const attempt = lockAttempt.current
    busyRef.current = true; setBusy(true); setError(""); setNotice("")
    try {
      const next = await lockWorkbenchProduction(projectId, attempt)
      if (projectRef.current !== projectId) return false
      requestVersion.current++
      if ((next as ProductionLockDelta).kind === "lock") {
        const delta = next as ProductionLockDelta
        setSnapshot(current => current
          ? reduceProductionWorkbenchReadSession(current, { type: "production-locked", delta }) : current)
      } else throw new Error("服务未返回锁定结果")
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
    if (!projectId || busyRef.current || !snapshot) return false
    if (!snapshot.index.review.sourceRevision) { setError("核对资料尚未准备完成，请刷新重试。"); return false }
    const requestPayload = { sourceRevision: snapshot.index.review.sourceRevision, ...(command ? { command } : {}) }
    const fingerprint = JSON.stringify({ kind, requestPayload })
    const operationId = pendingReviewWrite.current?.fingerprint === fingerprint
      ? pendingReviewWrite.current.operationId : crypto.randomUUID()
    pendingReviewWrite.current = { fingerprint, operationId }
    busyRef.current = true; setBusy(true); setError(""); setNotice("")
    const applyChangeSet = (changeSet: ProductionWorkbenchChangeSet) => {
      if (projectRef.current !== projectId || changeSet.projectId !== projectId || changeSet.operationId !== operationId) {
        throw new Error("服务返回的结构变更不属于当前操作，请刷新资料。")
      }
      setSnapshot(current => current
        ? reduceProductionWorkbenchReadSession(current, { type: "review-changed", changeSet }) : current)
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
  return { snapshot, loading, busy, error, notice, refresh, writeProduction, lockProduction, canConfirmLock,
    workspaceChangeSet, loadReviewEditor,
    mutate: (command: ReviewCommand) => write("command", command), undo: () => write("undo") }
}
