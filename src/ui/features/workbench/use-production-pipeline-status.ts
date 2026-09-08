import * as React from "react"
import type { ProductionWorkbenchData } from "./production-workbench-types"

// Read-only: observing the monitor must not initialize review or run any stage.
export function useProductionPipelineStatus(projectId: string | null, workbenchOpen: boolean) {
  const [result, setResult] = React.useState<{ projectId: string; data: ProductionWorkbenchData | null; unavailable: boolean } | null>(null)
  React.useEffect(() => {
    if (!projectId || workbenchOpen) return
    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/production-workbench`, { signal: abort.signal })
        const body = await response.json()
        if (!response.ok || body.data?.projectId !== projectId || !body.data.production) throw new Error("核验状态不可用")
        if (!abort.signal.aborted) setResult({ projectId, data: body.data, unavailable: false })
      } catch {
        if (!abort.signal.aborted) setResult({ projectId, data: null, unavailable: true })
      } finally {
        if (!abort.signal.aborted) timer = setTimeout(() => void poll(), 5000)
      }
    }
    void poll()
    return () => { abort.abort(); clearTimeout(timer) }
  }, [projectId, workbenchOpen])
  return result?.projectId === projectId ? result : { data: null, unavailable: false }
}
