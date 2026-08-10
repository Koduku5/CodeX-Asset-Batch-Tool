import * as React from "react"

import {
  shouldAcceptProjectTask,
  watchTaskWithRecovery,
} from "@/services/task-watch-loop.mjs"
import {
  ACTIVE_TASK_STATUSES,
} from "@/features/workbench/workbench-constants"
import {
  controlAdapter,
} from "@/features/workbench/workbench-adapters"
import {
  safeMessage,
  taskFailureSummary,
} from "@/features/workbench/workbench-utils"
import {
  type JsonRecord,
  type ToastState,
} from "@/features/workbench/workbench-types"

type Notify = (message: string, tone?: ToastState["tone"]) => void

type WorkbenchTaskOptions = {
  activeProjectId: string | null
  notify: Notify
  refreshProjects: (quiet?: boolean) => Promise<void>
  setBusyAction: React.Dispatch<React.SetStateAction<string | null>>
}

export function useWorkbenchTasks({
  activeProjectId,
  notify,
  refreshProjects,
  setBusyAction,
}: WorkbenchTaskOptions) {
  const [tasks, setTasks] = React.useState<Record<string, JsonRecord>>({})
  const [taskLogOpen, setTaskLogOpen] = React.useState(false)
  const [dismissedFailureTaskIds, setDismissedFailureTaskIds] = React.useState<string[]>([])
  const watchedTaskIds = React.useRef(new Set<string>())
  const taskStateRef = React.useRef<Record<string, JsonRecord>>({})
  const taskRevisionByProject = React.useRef(new Map<string, number>())
  const watchCancellations = React.useRef(new Map<string, { cancelled: boolean }>())
  const hookActive = React.useRef(true)

  const activeTask = activeProjectId ? tasks[activeProjectId] ?? null : null
  const activeProjectHasRunningTask = ACTIVE_TASK_STATUSES.has(String(activeTask?.status))
  const activeTaskActuallyRunning = ["running", "pausing"].includes(String(activeTask?.status))
    && Number.isFinite(Date.parse(String(activeTask?.startedAt ?? "")))

  const recordProjectTask = React.useCallback((projectId: string, task: JsonRecord) => {
    const current = taskStateRef.current[projectId]
    if (!shouldAcceptProjectTask(current, task)) return false
    const next = { ...taskStateRef.current, [projectId]: task }
    taskStateRef.current = next
    taskRevisionByProject.current.set(projectId, (taskRevisionByProject.current.get(projectId) ?? 0) + 1)
    setTasks(next)
    return true
  }, [])

  const removeProjectTask = React.useCallback((projectId: string) => {
    const current = taskStateRef.current[projectId]
    if (current?.taskId) {
      const cancellation = watchCancellations.current.get(String(current.taskId))
      if (cancellation) cancellation.cancelled = true
    }
    const next = { ...taskStateRef.current }
    delete next[projectId]
    taskStateRef.current = next
    taskRevisionByProject.current.set(projectId, (taskRevisionByProject.current.get(projectId) ?? 0) + 1)
    setTasks(next)
  }, [])

  const watchTask = React.useCallback(async (projectId: string, task: JsonRecord) => {
    if (watchedTaskIds.current.has(task.taskId)) return
    watchedTaskIds.current.add(task.taskId)
    const cancellation = { cancelled: false }
    watchCancellations.current.set(String(task.taskId), cancellation)
    try {
      const result = await watchTaskWithRecovery({
        initialTask: task,
        getTask: (current: JsonRecord) => controlAdapter.getTask({ projectId, taskId: current.taskId }),
        listTasks: () => controlAdapter.listTasks({ projectId }),
        onTask: (current: JsonRecord) => { recordProjectTask(projectId, current) },
        onRepeatedError: (error: unknown) => {
          notify(safeMessage(error, "任务状态暂时无法读取，正在自动重连"), "warning")
        },
        isCancelled: () => cancellation.cancelled || !hookActive.current,
      })
      if (result.reason === "cancelled") return
      const current = result.task
      if (current.status === "succeeded") notify("任务已完成", "good")
      else if (current.status === "paused") notify("任务已暂停，可以重新开始流水线", "warning")
      else notify(`任务执行失败：${taskFailureSummary(current)}`, "error")
      await refreshProjects(true)
    } catch (error) {
      notify(safeMessage(error, "任务状态跟踪中断，请刷新后重试"), "error")
    } finally {
      watchedTaskIds.current.delete(task.taskId)
      if (watchCancellations.current.get(String(task.taskId)) === cancellation) {
        watchCancellations.current.delete(String(task.taskId))
      }
    }
  }, [notify, recordProjectTask, refreshProjects])

  const pauseCurrentTask = React.useCallback(async (explicitTaskId?: string | null) => {
    const localTaskId = ["queued", "running"].includes(String(activeTask?.status))
      ? String(activeTask?.taskId ?? "").trim()
      : ""
    const taskId = typeof explicitTaskId === "string" && explicitTaskId.trim()
      ? explicitTaskId.trim()
      : localTaskId
    if (!activeProjectId || !taskId) return false
    setBusyAction("pause-task")
    try {
      const paused = await controlAdapter.pauseTask({ projectId: activeProjectId, taskId })
      recordProjectTask(activeProjectId, paused)
      setTaskLogOpen(false)
      notify("暂停请求已发送，后台执行进程正在停止", "warning")
      void watchTask(activeProjectId, paused)
      await refreshProjects(true)
      return true
    } catch (error) {
      notify(safeMessage(error, "暂停任务失败"), "error")
      return false
    } finally {
      setBusyAction(null)
    }
  }, [activeProjectId, activeTask, notify, recordProjectTask, refreshProjects, setBusyAction, watchTask])

  const copyTaskLog = React.useCallback(async () => {
    const text = String(activeTask?.log?.text ?? "")
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      notify("任务日志已复制")
    } catch (error) {
      notify(safeMessage(error, "任务日志复制失败"), "warning")
    }
  }, [activeTask?.log?.text, notify])

  React.useEffect(() => {
    setTaskLogOpen(false)
  }, [activeTask?.taskId])

  React.useEffect(() => {
    if (!activeProjectId) return
    let cancelled = false
    const requestRevision = taskRevisionByProject.current.get(activeProjectId) ?? 0
    void controlAdapter.listTasks({ projectId: activeProjectId }).then(({ tasks: projectTasks }) => {
      if (cancelled || (taskRevisionByProject.current.get(activeProjectId) ?? 0) !== requestRevision) return
      const latest = projectTasks.at(-1) ?? null
      if (latest) {
        const accepted = recordProjectTask(activeProjectId, latest)
        if (accepted && ACTIVE_TASK_STATUSES.has(String(latest.status))) void watchTask(activeProjectId, latest)
      } else {
        removeProjectTask(activeProjectId)
      }
    }).catch((error) => {
      if (!cancelled) notify(safeMessage(error, "任务历史恢复失败"), "warning")
    })
    return () => { cancelled = true }
  }, [activeProjectId, notify, recordProjectTask, removeProjectTask, watchTask])

  React.useEffect(() => {
    hookActive.current = true
    return () => { hookActive.current = false }
  }, [])

  return {
    activeProjectHasRunningTask,
    activeTask,
    activeTaskActuallyRunning,
    copyTaskLog,
    dismissedFailureTaskIds,
    pauseCurrentTask,
    recordProjectTask,
    removeProjectTask,
    setDismissedFailureTaskIds,
    setTaskLogOpen,
    taskLogOpen,
    tasks,
    watchTask,
  }
}
