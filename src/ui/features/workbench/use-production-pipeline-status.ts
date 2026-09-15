import * as React from "react"
import type { ProductionWorkbenchStatusData } from "./production-workbench-types"

// Read-only: observing the monitor must not initialize review or run any stage.
export function useProductionPipelineStatus(projectId: string | null, workbenchOpen: boolean) {
  const [result, setResult] = React.useState<{ projectId: string; data: ProductionWorkbenchStatusData | null; unavailable: boolean } | null>(null)
  React.useEffect(() => {
    if (!projectId || workbenchOpen) return
    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      let nextDelay = 5000
      try {
        const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/production-workbench/status`, { signal: abort.signal })
        const body = await response.json()
        if (!response.ok || body.data?.projectId !== projectId || !body.data.production) throw new Error("核验状态不可用")
        nextDelay = body.data.pollAfterMs === 1500 ? 1500 : 5000
        if (!abort.signal.aborted) setResult({ projectId, data: body.data, unavailable: false })
      } catch {
        if (!abort.signal.aborted) setResult({ projectId, data: null, unavailable: true })
      } finally {
        if (!abort.signal.aborted) timer = setTimeout(() => void poll(), nextDelay)
      }
    }
    void poll()
    return () => { abort.abort(); clearTimeout(timer) }
  }, [projectId, workbenchOpen])
  return result?.projectId === projectId ? result : { data: null, unavailable: false }
}
