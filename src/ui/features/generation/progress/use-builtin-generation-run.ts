import * as React from "react"

import { generationRunAdapter } from "@/features/generation/generation-adapters"
import type { JsonRecord } from "@/lib/app-types"

const ACTIVE_POLL_MS = 2_500
const IDLE_POLL_MS = 30_000

export function useBuiltinGenerationRun({ projectId }: { projectId: string | null }) {
  const [status, setStatus] = React.useState<JsonRecord | null>(null)
  const [error, setError] = React.useState("")
  const [loading, setLoading] = React.useState(Boolean(projectId))
  const activeProjectRef = React.useRef(projectId)
  activeProjectRef.current = projectId
  const requestRef = React.useRef<{ projectId: string; promise: Promise<JsonRecord | null> } | null>(null)

  const refresh = React.useCallback(() => {
    if (!projectId) return Promise.resolve(null)
    if (requestRef.current?.projectId === projectId) return requestRef.current.promise
    const requestedProjectId = projectId
    const promise = generationRunAdapter.getStatus({ projectId }).then((next) => {
      if (activeProjectRef.current === requestedProjectId) {
        setStatus(next as JsonRecord)
        setError("")
      }
      return next as JsonRecord
    }).catch((reason) => {
      if (activeProjectRef.current === requestedProjectId) setError(String(reason?.message || "任务状态读取失败"))
      return null
    }).finally(() => {
      if (requestRef.current?.promise === promise) requestRef.current = null
      if (activeProjectRef.current === requestedProjectId) setLoading(false)
    })
    requestRef.current = { projectId, promise }
    return promise
  }, [projectId])

  React.useEffect(() => {
    setStatus(null)
    setError("")
    setLoading(Boolean(projectId))
    requestRef.current = null
    if (projectId) void refresh()
  }, [projectId, refresh])

  const phase = String(status?.phase ?? "idle")
  const recoveryState = String(status?.recovery?.state ?? "idle")
  const activeRecovery = ["pending", "recovering", "retry_wait"].includes(recoveryState)
  const active = activeRecovery
    || !["idle", "paused", "completed", "cancelled", "attention-required"].includes(phase)
  React.useEffect(() => {
    if (!projectId) return
    let stopped = false
    let timer: number | null = null
    const poll = async () => {
      await refresh()
      if (!stopped) timer = window.setTimeout(poll, active ? ACTIVE_POLL_MS : IDLE_POLL_MS)
    }
    timer = window.setTimeout(poll, active ? ACTIVE_POLL_MS : IDLE_POLL_MS)
    return () => {
      stopped = true
      if (timer !== null) window.clearTimeout(timer)
    }
  }, [active, projectId, refresh])

  return { error, loading, refresh, status }
}
