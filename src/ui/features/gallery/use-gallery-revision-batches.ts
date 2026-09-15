import * as React from "react"

import type {
  GalleryAdapterLike,
  GalleryNotify,
  GalleryRevisionBatchStatus,
} from "@/features/gallery/gallery-types"
import { safeMessage } from "@/lib/error-message"
import { createGalleryReadScope } from "@/services/gallery-read-lifecycle.mjs"

const ACTIVE_POLL_MS = 2_500
const IDLE_POLL_MS = 30_000
const HIDDEN_POLL_MS = 60_000

const isTerminal = (batch: GalleryRevisionBatchStatus) =>
  ["completed", "completed_with_failures", "cancelled"].includes(batch.runtimeStatus)

export function useGalleryRevisionBatches({
  adapter,
  notify,
  open,
  projectId,
}: {
  adapter: Pick<GalleryAdapterLike, "listRevisionBatches" | "retryRevisionPreparation">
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
  const [readScope] = React.useState(createGalleryReadScope)
  const refreshInFlight = React.useRef<{
    projectId: string
    promise: Promise<readonly GalleryRevisionBatchStatus[]>
  } | null>(null)

  const refresh = React.useCallback(({ quiet = false } = {}) => {
    if (!projectId || activeProjectId.current !== projectId) {
      return Promise.resolve<readonly GalleryRevisionBatchStatus[]>([])
    }
    const requestProjectId = projectId
    const context = contextVersion.current
    if (!quiet) setLoading(true)
    let operation = refreshInFlight.current
    if (!operation || operation.projectId !== requestProjectId) {
      const request = ++requestVersion.current
      const read = readScope.start("batches")
      const promise = adapter.listRevisionBatches({ projectId, signal: read.signal }).then((result) => {
        if (context === contextVersion.current && request === requestVersion.current
          && activeProjectId.current === requestProjectId) {
          setBatches(result.batches)
          setError("")
        }
        return result.batches
      }).catch((loadError) => {
        if (context === contextVersion.current && request === requestVersion.current
          && activeProjectId.current === requestProjectId) {
          setError(safeMessage(loadError, "返修批次状态读取失败"))
        }
        return []
      }).finally(() => {
        read.finish()
        if (refreshInFlight.current?.projectId === requestProjectId
          && request === requestVersion.current) {
          refreshInFlight.current = null
        }
      })
      operation = { projectId: requestProjectId, promise }
      refreshInFlight.current = operation
    }
    return operation.promise.finally(() => {
      if (context === contextVersion.current
        && activeProjectId.current === requestProjectId && !quiet) {
        setLoading(false)
      }
    })
  }, [adapter, projectId, readScope])

  React.useEffect(() => {
    readScope.cancelAll()
    contextVersion.current += 1
    requestVersion.current += 1
    inFlight.current.clear()
    refreshInFlight.current = null
    setBatches([])
    setError("")
    setLoading(false)
    setDispatchingIds(new Set())
    if (projectId) void refresh()
  }, [projectId, readScope, refresh])

  const hasActiveBatches = batches.some((batch) => !isTerminal(batch))

  React.useEffect(() => {
    if (!open && !hasActiveBatches) {
      contextVersion.current += 1
      requestVersion.current += 1
      refreshInFlight.current = null
      readScope.cancel("batches")
      setLoading(false)
    }
  }, [hasActiveBatches, open, readScope])

  React.useEffect(() => {
    if (!projectId) return
    if (!open && !hasActiveBatches && !error) return
    let stopped = false
    let polling = false
    let timer: number | null = null

    const schedule = () => {
      if (stopped || polling || timer !== null) return
      const delay = typeof document !== "undefined" && document.visibilityState === "hidden"
        ? HIDDEN_POLL_MS
        : hasActiveBatches ? ACTIVE_POLL_MS : IDLE_POLL_MS
      timer = window.setTimeout(() => {
        timer = null
        void poll()
      }, delay)
    }
    const poll = async () => {
      if (stopped || polling) return
      polling = true
      try {
        await refresh({ quiet: true })
      } finally {
        polling = false
        schedule()
      }
    }
    const onVisibility = () => {
      if (timer !== null) {
        window.clearTimeout(timer)
        timer = null
      }
      if (document.visibilityState === "visible") void poll()
      else schedule()
    }
    schedule()
    document.addEventListener("visibilitychange", onVisibility)
    return () => {
      stopped = true
      if (timer !== null) window.clearTimeout(timer)
      document.removeEventListener("visibilitychange", onVisibility)
    }
  }, [error, hasActiveBatches, open, projectId, refresh])

  const retryBatch = React.useCallback(async (batch: GalleryRevisionBatchStatus) => {
    if (batch.canRetryPreparation) {
      if (!projectId) return false
      if (inFlight.current.has(batch.batchId)) return false
      inFlight.current.add(batch.batchId)
      setDispatchingIds((current) => new Set(current).add(batch.batchId))
      try {
        const result = await adapter.retryRevisionPreparation({ projectId, batchId: batch.batchId })
        notify(`已重新准备 ${result.restarted} 个 Prompt 重绘项目`)
        await refresh({ quiet: true })
        return true
      } catch (retryError) {
        notify(safeMessage(retryError, "Prompt 重绘重新准备失败"), "error")
        return false
      } finally {
        inFlight.current.delete(batch.batchId)
        setDispatchingIds((current) => {
          const next = new Set(current)
          next.delete(batch.batchId)
          return next
        })
      }
    }
    return false
  }, [adapter, notify, projectId, refresh])

  return {
    batches,
    dispatchingIds,
    error,
    loading,
    refresh,
    retryBatch,
  }
}
