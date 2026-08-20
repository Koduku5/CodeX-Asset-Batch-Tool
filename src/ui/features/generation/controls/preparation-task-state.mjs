const ACTIVE_STATUSES = new Set(["queued", "running", "pausing"])

export function preparationTaskIsActive(task) {
  return String(task?.action ?? "") === "classify-prompt-branches"
    && ACTIVE_STATUSES.has(String(task?.status ?? ""))
}
