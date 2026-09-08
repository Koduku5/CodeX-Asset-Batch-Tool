import * as React from "react"
import type { ProductionWorkbenchData, ReviewCommand } from "./production-workbench-types"

export function useProductionReview(projectId: string | null, open: boolean) {
  const [data, setData] = React.useState<ProductionWorkbenchData | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const [notice, setNotice] = React.useState("")
  const projectRef = React.useRef(projectId)
  projectRef.current = projectId
  const requestVersion = React.useRef(0)
  const busyRef = React.useRef(false)
  const refresh = React.useCallback(async () => {
    if (!projectId) return false
    const version = ++requestVersion.current
    const isCurrent = () => projectRef.current === projectId && version === requestVersion.current
    setLoading(true); setError("")
    try {
      const base = `/api/projects/${encodeURIComponent(projectId)}`
      const read = async () => {
        const response = await fetch(`${base}/production-workbench`)
        const body = await response.json()
        if (!response.ok) throw new Error(body.error?.message ?? body.message ?? "读取制作队列失败")
        return body.data as ProductionWorkbenchData
      }
      let next = await read()
      if (!isCurrent()) return false
      if (next.review?.canInitialize) {
        // Opening the workbench prepares its editable draft, without confirming
        // any identity or starting world/production generation.
        const response = await fetch(`${base}/screenplay-pipeline/review`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
        })
        const body = await response.json()
        if (!response.ok) throw new Error(body.error?.message ?? body.message ?? "准备核对资料失败，请刷新重试")
        if (!isCurrent()) return false
        next = await read()
      }
      if (isCurrent()) setData(next)
      return true
    } catch (cause) {
      if (projectRef.current === projectId && version === requestVersion.current) setError(cause instanceof Error ? cause.message : "读取制作队列失败")
      return false
    } finally { if (projectRef.current === projectId && version === requestVersion.current) setLoading(false) }
  }, [projectId])
  React.useEffect(() => {
    setData(null); setNotice(""); setError("")
    if (open) void refresh()
    return () => { requestVersion.current++ }
  }, [projectId, open, refresh])
  const write = async (kind: "command" | "undo", command?: ReviewCommand) => {
    if (!projectId || busyRef.current) return false
    if (!data?.review?.sourceRevision) { setError("核对资料尚未准备完成，请刷新重试。"); return false }
    busyRef.current = true; setBusy(true); setError(""); setNotice("")
    try {
      const endpoint = `/api/projects/${encodeURIComponent(projectId)}/screenplay-pipeline/review/${kind}`
      const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
        sourceRevision: data?.review?.sourceRevision, operationId: crypto.randomUUID(), ...(command ? { command } : {}),
      }) })
      const body = await response.json()
      if (!response.ok) throw new Error(body.error?.message ?? body.message ?? "保存审核结果失败")
      if (projectRef.current !== projectId) return false
      const refreshed = await refresh()
      setNotice(!refreshed ? "操作已保存，但最新资料未能刷新，请点击刷新资料。" : kind === "undo" ? "已撤销上一次操作，完整队列已刷新。" : "已保存，完整队列与证据归属已刷新。")
      return true
    } catch (cause) {
      if (projectRef.current === projectId) setError(cause instanceof Error ? cause.message : "保存审核结果失败")
      return false
    } finally { busyRef.current = false; setBusy(false) }
  }
  return { data, loading, busy, error, notice, refresh, mutate: (command: ReviewCommand) => write("command", command), undo: () => write("undo") }
}
