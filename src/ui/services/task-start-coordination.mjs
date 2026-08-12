const ACTIVE_TASK_STATUSES = new Set(['queued', 'running', 'pausing']);

/** A synchronous gate that closes the React state-update race between repeated clicks. */
export function createTaskStartGate() {
  let occupied = false;
  return Object.freeze({
    tryEnter() {
      if (occupied) return false;
      occupied = true;
      return true;
    },
    leave() {
      occupied = false;
    },
  });
}

/** Returns the newest task that still owns the project's execution slot. */
export function findLatestActiveProjectTask(tasks) {
  if (!Array.isArray(tasks)) return null;
  for (let index = tasks.length - 1; index >= 0; index -= 1) {
    const task = tasks[index];
    if (task && ACTIVE_TASK_STATUSES.has(String(task.status))) return task;
  }
  return null;
}
