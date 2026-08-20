import * as React from "react"

import type { JsonRecord, Notify } from "@/lib/app-types"
import { safeMessage } from "@/lib/error-message"
import { classifyApiBatchStatus, interruptedApiBatchStatus } from "@/services/api-batch-watch-state.mjs"
import { createLatestRequestGate } from "@/services/latest-request-gate.mjs"

const MAX_STATUS_FAILURES = 8

export function useApiBatchStatus({ notify, projectId }: { notify: Notify; projectId: string | null }) {
  const [status, setStatus] = React.useState<JsonRecord | null>(null)
  const statusGate = React.useRef(createLatestRequestGate())

  const watch = React.useCallback(async (
    requestedProjectId: string,
    jobId: string,
    operation: string,
    { token: existingToken = null, notifyTerminal = true }: { token?: number | null; notifyTerminal?: boolean } = {},
  ) => {
    const getStatus = window.kaDesktopBridge?.getApiBatchStatus
    if (typeof getStatus !== "function") {
      notify("任务已受理，但当前桌面版本无法跟踪最终状态；请查看项目日志确认结果", "warning")
      return
    }
    const token = existingToken ?? statusGate.current.begin()
    let watchedJobId = jobId
    let shouldNotifyTerminal = notifyTerminal
    let failures = 0
    let outageReported = false
    while (statusGate.current.isCurrent(token)) {
      await new Promise((resolve) => window.setTimeout(resolve, failures ? Math.min(5_000, 1_000 * (2 ** failures)) : 1_200))
      if (!statusGate.current.isCurrent(token)) return
      try {
        const response = await getStatus({ projectId: requestedProjectId })
        if (!statusGate.current.isCurrent(token)) return
        if (response?.ok !== true) throw new Error(response?.error?.message || "任务状态读取失败")
        const classified = classifyApiBatchStatus(response.data, { projectId: requestedProjectId, watchedJobId })
        const next = classified.status
        setStatus(next)
        if (classified.phase === "idle") {
          notify("后台任务记录已重置，本次自动跟踪已结束；如需继续可重新启动任务", "warning")
          return
        }
        if (classified.relationship === "superseded") {
          if (classified.phase === "active") {
            watchedJobId = String(next.jobId)
            shouldNotifyTerminal = false
            failures = 0
            outageReported = false
            continue
          }
          return
        }
        failures = 0
        outageReported = false
        if (next.status === "succeeded") {
          if (shouldNotifyTerminal) notify(operation === "directory_redraw" ? "文件夹批量修改已完成" : "Infinite Canvas API 批量出图已完成")
          return
        }
        if (next.status === "failed") {
          const detail = String(next.log?.text || "").trim().split(/\r?\n/u).filter(Boolean).at(-1)
          if (shouldNotifyTerminal) notify(`无限画板任务执行失败${detail ? `：${detail.slice(0, 240)}` : ""}`, "error")
          return
        }
      } catch (error) {
        failures += 1
        if (failures > 5 && !outageReported) {
          outageReported = true
          notify(safeMessage(error, "无限画板任务状态暂时无法读取，正在继续重连"), "error")
        }
        if (failures >= MAX_STATUS_FAILURES) {
          setStatus((current) => interruptedApiBatchStatus(current, "连续多次无法读取任务状态，自动跟踪已停止"))
          notify("连续多次无法读取无限画板任务状态；自动跟踪已停止，可重新进入当前项目后刷新", "error")
          return
        }
      }
    }
  }, [notify])

  React.useEffect(() => {
    statusGate.current.invalidate()
    setStatus(null)
    if (!projectId) return
    const getStatus = window.kaDesktopBridge?.getApiBatchStatus
    if (typeof getStatus !== "function") return
    const token = statusGate.current.begin()
    void getStatus({ projectId }).then((response) => {
      if (!statusGate.current.isCurrent(token)) return
      if (response?.ok !== true) throw new Error(response?.error?.message || "任务状态读取失败")
      const classified = classifyApiBatchStatus(response.data, { projectId })
      setStatus(classified.status)
      if (classified.phase === "active") {
        void watch(projectId, String(classified.status.jobId), "generate", { token, notifyTerminal: false })
      }
    }).catch((error: unknown) => {
      if (statusGate.current.isCurrent(token)) notify(safeMessage(error, "无限画板任务状态恢复失败"), "warning")
    })
    return () => statusGate.current.invalidate(token)
  }, [notify, projectId, watch])

  const trackStarted = React.useCallback((receipt: JsonRecord, operation: string) => {
    const token = statusGate.current.begin()
    setStatus(receipt)
    void watch(String(receipt.projectId), String(receipt.jobId), operation, { token })
  }, [watch])

  return {
    running: ["starting", "running", "stopping"].includes(String(status?.status || "")),
    status,
    trackStarted,
  }
}
