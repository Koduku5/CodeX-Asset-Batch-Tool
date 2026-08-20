import * as React from "react"

import type { JsonRecord } from "@/lib/app-types"
import { generationImagegenAdapter } from "@/features/generation/generation-adapters"
import {
  imagegenStatusReducer,
  shouldPollImagegen,
} from "@/features/generation/progress/imagegen-status-state.mjs"
import { createTrailingPoller } from "@/features/generation/progress/trailing-poller.mjs"

type Options = {
  active: boolean
  projectId: string | null
}

export function useImagegenStatus({ active, projectId }: Options) {
  const [handoff, dispatchStatus] = React.useReducer(imagegenStatusReducer as any, null) as [
    JsonRecord | null,
    React.Dispatch<any>,
  ]
  const projectRef = React.useRef(projectId)
  const inFlightRef = React.useRef<{ projectId: string; promise: Promise<JsonRecord | null> } | null>(null)
  projectRef.current = projectId

  const refresh = React.useCallback(async () => {
    if (!projectId) return null
    if (inFlightRef.current?.projectId === projectId) return inFlightRef.current.promise
    const requestedProjectId = projectId
    const promise = generationImagegenAdapter.getStatus({ projectId: requestedProjectId })
      .then((next: JsonRecord) => {
        if (projectRef.current === requestedProjectId) {
          dispatchStatus({ type: "STATUS_RECEIVED", value: next })
        }
        return next
      })
      .catch(() => {
        // Preserve the last trustworthy active state so hidden monitoring keeps retrying.
        if (projectRef.current === requestedProjectId) dispatchStatus({ type: "STATUS_FAILED" })
        return null
      })
      .finally(() => {
        if (inFlightRef.current?.promise === promise) inFlightRef.current = null
      })
    inFlightRef.current = { projectId: requestedProjectId, promise }
    return promise
  }, [projectId])

  React.useEffect(() => {
    dispatchStatus({ type: "PROJECT_CHANGED" })
  }, [projectId])

  const shouldPoll = shouldPollImagegen({ active, handoff, projectId } as any)
  React.useEffect(() => {
    if (!shouldPoll || !projectId) return
    const poller = createTrailingPoller({
      run: refresh,
      schedule: (callback: () => void, delay: number) => window.setTimeout(callback, delay),
      cancel: (timer: number) => window.clearTimeout(timer),
    })
    poller.start()
    return () => poller.stop()
  }, [projectId, refresh, shouldPoll])

  return { handoff, refresh }
}

export type ImagegenStatusController = ReturnType<typeof useImagegenStatus>
