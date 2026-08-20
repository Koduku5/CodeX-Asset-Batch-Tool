const ACTIVE_STATUSES = new Set(["queued", "running", "pausing"])
const TERMINAL_STATUSES = new Set(["succeeded", "failed", "paused"])

export function preparationTaskIsActive(task) {
  return String(task?.action ?? "") === "classify-prompt-branches"
    && ACTIVE_STATUSES.has(String(task?.status ?? ""))
}

export function advancePendingPreparation(pending, task) {
  if (!pending || !task || String(task.action) !== "classify-prompt-branches") {
    return { pending, outcome: null }
  }
  const taskId = String(task.taskId ?? "")
  const status = String(task.status ?? "")
  if (!taskId) return { pending, outcome: null }
  const candidateTaskId = pending.taskId ?? (taskId !== pending.baselineTaskId ? taskId : null)
  if (!candidateTaskId || candidateTaskId !== taskId) return { pending, outcome: null }
  if (ACTIVE_STATUSES.has(status)) {
    return {
      pending: pending.taskId === taskId ? pending : { ...pending, taskId },
      outcome: null,
    }
  }
  if (TERMINAL_STATUSES.has(status)) return { pending: null, outcome: status }
  return { pending, outcome: null }
}

export function taskCanSeedPendingPreparation(task, baselineTaskId) {
  const taskId = String(task?.taskId ?? "")
  return Boolean(taskId)
    && preparationTaskIsActive(task)
    && taskId !== baselineTaskId
}
