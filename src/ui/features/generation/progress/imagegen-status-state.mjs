export function imagegenStatusReducer(state, action) {
  switch (action.type) {
    case "PROJECT_CHANGED":
      return null
    case "STATUS_RECEIVED":
      return action.value
    case "STATUS_FAILED":
      // A transport failure is not evidence that an active server session stopped.
      return state
    default:
      return state
  }
}

export function shouldPollImagegen({ active = false, handoff = null, projectId = null } = {}) {
  return Boolean(active || (
    projectId
    && handoff?.projectId === projectId
    && handoff?.status === "active"
    && handoff?.activeBackend === "builtin"
  ))
}
