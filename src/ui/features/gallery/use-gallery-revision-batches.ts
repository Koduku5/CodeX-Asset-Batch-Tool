import * as React from "react"

import type {
  GalleryAdapterLike,
  GalleryNotify,
  GalleryRevisionBatchStatus,
} from "@/features/gallery/gallery-types"
import { safeMessage } from "@/features/workbench/workbench-utils"

const ACTIVE_POLL_MS = 2_500
const IDLE_POLL_MS = 30_000
const HIDDEN_POLL_MS = 60_000
const LOCAL_RETRY_MS = 10_000

const isTerminal = (batch: GalleryRevisionBatchStatus) =>
  batch.status === "review" || batch.status === "failed"

const dispatchKey = (batch: GalleryRevisionBatchStatus) => [
  batch.status,
  batch.updatedAt,
  batch.dispatchAttempts,
  batch.canDispatch,
  batch.canRedispatch,
].join(":")

type LocalAttempt = {
  key: string
  failures: number
  retryAt: number
}

export function useGalleryRevisionBatches({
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
  const [batches, setBatches] = React.useState<readonly GalleryRevisionBatchStatus[]>([])
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState("")
  const [dispatchingIds, setDispatchingIds] = React.useState<ReadonlySet<string>>(() => new Set())
  const contextVersion = React.useRef(0)
  const requestVersion = React.useRef(0)
  const activeProjectId = React.useRef(projectId)
  activeProjectId.current = projectId
  const inFlight = React.useRef(new Set<string>())
  const localAttempts = React.useRef(new Map<string, LocalAttempt>())

  const refresh = React.useCallback(async ({ quiet = false } = {}) => {
    if (!projectId || activeProjectId.current !== projectId) return []
    const requestProjectId = projectId
    const context = contextVersion.current
    const request = ++requestVersion.current
    if (!quiet) setLoading(true)
    try {
      const result = await adapter.listRevisionBatches({ projectId })
      if (context === contextVersion.current && request === requestVersion.current
        && activeProjectId.current === requestProjectId) {
        setBatches(result.batches)
        setError("")
      }
      return result.batches
    } catch (loadError) {
      if (context === contextVersion.current && request === requestVersion.current
        && activeProjectId.current === requestProjectId) {
        setError(safeMessage(loadError, "返修批次状态读取失败"))
      }
      return []
    } finally {
      if (context === contextVersion.current && request === requestVersion.current
        && activeProjectId.current === requestProjectId && !quiet) {
        setLoading(false)
      }
    }
  }, [adapter, projectId])

  React.useEffect(() => {
    contextVersion.current += 1
    requestVersion.current += 1
    inFlight.current.clear()
    localAttempts.current.clear()
    setBatches([])
    setError("")
    setLoading(false)
    setDispatchingIds(new Set())
    if (projectId) void refresh()
  }, [projectId, refresh])

  React.useEffect(() => {
    if (!projectId) return
    const hasActive = batches.some((batch) => !isTerminal(batch))
    if (!open && !hasActive && !error) return
    let stopped = false
    let timer: number | null = null
    const schedule = () => {
      if (stopped) return
      const delay = typeof document !== "undefined" && document.visibilityState === "hidden"
        ? HIDDEN_POLL_MS
        : hasActive ? ACTIVE_POLL_MS : IDLE_POLL_MS
      timer = window.setTimeout(async () => {
        await refresh({ quiet: true })
        schedule()
      }, delay)
    }
    const onVisibility = () => {
      if (timer !== null) window.clearTimeout(timer)
      if (document.visibilityState === "visible") void refresh({ quiet: true })
      schedule()
    }
    schedule()
    document.addEventListener("visibilitychange", onVisibility)
    return () => {
      stopped = true
      if (timer !== null) window.clearTimeout(timer)
      document.removeEventListener("visibilitychange", onVisibility)
    }
  }, [batches, error, open, projectId, refresh])

  const dispatchBatch = React.useCallback(async (
    batch: GalleryRevisionBatchStatus,
    { manual = false }: { manual?: boolean } = {},
  ) => {
    if (!projectId || activeProjectId.current !== projectId
      || batch.projectId !== projectId || inFlight.current.has(batch.batchId)) return false
    const requestProjectId = projectId
    const key = dispatchKey(batch)
    const previous = localAttempts.current.get(batch.batchId)
    if (!manual && previous?.key === key && Date.now() < previous.retryAt) return false
    const context = contextVersion.current
    inFlight.current.add(batch.batchId)
    setDispatchingIds((current) => new Set(current).add(batch.batchId))
    try {
      let dispatchable = batch
      if (dispatchable.canRedispatch && dispatchable.status !== "queued") {
        dispatchable = await adapter.redispatchRevision({ projectId, batchId: batch.batchId })
      }
      if (!dispatchable.canDispatch) {
        await refresh({ quiet: true })
        return false
      }
      const handoff = await adapter.prepareRevision({ projectId, batchId: batch.batchId })
      if (!handoff.available) throw new Error("当前环境不支持桌面返修派发")
      localAttempts.current.set(batch.batchId, {
        key,
        failures: 0,
        retryAt: Number.POSITIVE_INFINITY,
      })
      if (manual) notify("返修批次已重新派发")
      await refresh({ quiet: true })
      return true
    } catch (dispatchError) {
      const failures = previous?.key === key ? previous.failures + 1 : 1
      localAttempts.current.set(batch.batchId, {
        key,
        failures,
        retryAt: Date.now() + Math.min(60_000, LOCAL_RETRY_MS * (2 ** (failures - 1))),
      })
      if (context === contextVersion.current && activeProjectId.current === requestProjectId) {
        setError(safeMessage(dispatchError, "返修批次派发失败，系统会自动重试"))
        if (manual) notify(safeMessage(dispatchError, "返修批次重派失败"), "error")
      }
      return false
    } finally {
      inFlight.current.delete(batch.batchId)
      if (context === contextVersion.current && activeProjectId.current === requestProjectId) {
        setDispatchingIds((current) => {
          const next = new Set(current)
          next.delete(batch.batchId)
          return next
        })
      }
    }
  }, [adapter, notify, projectId, refresh])

  React.useEffect(() => {
    const candidate = batches.find((batch) => batch.status === "queued" && batch.canDispatch)
    if (candidate) void dispatchBatch(candidate)
  }, [batches, dispatchBatch])

  const retryBatch = React.useCallback(async (batch: GalleryRevisionBatchStatus) => {
    localAttempts.current.delete(batch.batchId)
    return dispatchBatch(batch, { manual: true })
  }, [dispatchBatch])

  return {
    batches,
    dispatchingIds,
    error,
    loading,
    refresh,
    retryBatch,
  }
}
