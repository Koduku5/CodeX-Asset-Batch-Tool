import { areJsonDtosEqual } from './json-dto-equality.mjs'

export const ACTIVE_TASK_STATUSES = new Set(['queued', 'running', 'pausing'])

const timestamp = (value) => {
  const parsed = Date.parse(String(value ?? ''))
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY
}

export function shouldAcceptProjectTask(current, candidate) {
  if (!current) return true
  if (!candidate) return false
  if (current.taskId === candidate.taskId) {
    const currentStatus = String(current.status)
    const candidateStatus = String(candidate.status)
    if (!ACTIVE_TASK_STATUSES.has(currentStatus) && ACTIVE_TASK_STATUSES.has(candidateStatus)) return false
    if (currentStatus === 'pausing' && ['queued', 'running'].includes(candidateStatus)) return false
    if (currentStatus === 'running' && candidateStatus === 'queued') return false
    return true
  }
  const currentQueuedAt = timestamp(current.queuedAt)
  const candidateQueuedAt = timestamp(candidate.queuedAt)
  if (candidateQueuedAt !== currentQueuedAt) return candidateQueuedAt > currentQueuedAt
  return ACTIVE_TASK_STATUSES.has(String(candidate.status))
    && !ACTIVE_TASK_STATUSES.has(String(current.status))
}

const defaultSleep = (delayMs) => new Promise((resolve) => globalThis.setTimeout(resolve, delayMs))

export async function watchTaskWithRecovery({
  initialTask,
  getTask,
  listTasks,
  onTask = (_task) => {},
  onRepeatedError = (_error, _failureCount) => {},
  isCancelled = () => false,
  sleep = defaultSleep,
  pollIntervalMs = 1000,
  maximumRetryDelayMs = 10_000,
  warningAfterFailures = 3,
}) {
  let current = initialTask
  let consecutiveFailures = 0

  while (ACTIVE_TASK_STATUSES.has(String(current.status)) && !isCancelled()) {
    const delayMs = consecutiveFailures
      ? Math.min(maximumRetryDelayMs, pollIntervalMs * (2 ** Math.min(consecutiveFailures, 4)))
      : pollIntervalMs
    await sleep(delayMs)
    if (isCancelled()) return { reason: 'cancelled', task: current }

    let next
    let pollError
    try {
      next = await getTask(current)
    } catch (error) {
      pollError = error
      if (isCancelled()) return { reason: 'cancelled', task: current }
      try {
        const listed = await listTasks()
        if (isCancelled()) return { reason: 'cancelled', task: current }
        next = listed.tasks.find((task) => task.taskId === current.taskId)
      } catch {
        // The retry loop below handles a simultaneous poll and reconciliation outage.
      }
    }
    if (isCancelled()) return { reason: 'cancelled', task: current }
    if (!next) {
      consecutiveFailures += 1
      if (consecutiveFailures === warningAfterFailures) {
        onRepeatedError(pollError, consecutiveFailures)
      }
      continue
    }
    const changed = !areJsonDtosEqual(current, next)
    current = next
    consecutiveFailures = 0
    if (changed) onTask(current)
  }

  return { reason: isCancelled() ? 'cancelled' : 'settled', task: current }
}
