const APPLICATION_UPDATE_ERROR_CODE = "CODEX_RUNTIME_INCOMPATIBLE"

export function taskRequiresApplicationUpdate(task) {
  if (task?.failure?.code === APPLICATION_UPDATE_ERROR_CODE) return true
  const log = String(task?.log?.text ?? "")
  return log.includes(APPLICATION_UPDATE_ERROR_CODE)
}
