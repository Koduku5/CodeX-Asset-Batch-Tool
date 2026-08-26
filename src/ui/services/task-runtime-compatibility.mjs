const APPLICATION_UPDATE_ERROR_CODE = "CODEX_RUNTIME_INCOMPATIBLE"
const SDK_AUTHORIZATION_ERROR_CODE = "CODEX_AUTH_UNAVAILABLE"

function taskContainsCode(task, code) {
  if (task?.failure?.code === code) return true
  const log = String(task?.log?.text ?? "")
  return log.includes(code)
}

export function taskRequiresApplicationUpdate(task) {
  return taskContainsCode(task, APPLICATION_UPDATE_ERROR_CODE)
}

export function taskRequiresSdkAuthorization(task) {
  return taskContainsCode(task, SDK_AUTHORIZATION_ERROR_CODE)
}
