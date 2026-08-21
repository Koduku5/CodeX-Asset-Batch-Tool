const APPLICATION_UPDATE_ERROR_CODE = "CODEX_RUNTIME_INCOMPATIBLE"

export function taskRequiresApplicationUpdate(task) {
  const log = String(task?.log?.text ?? "")
  return log.includes(APPLICATION_UPDATE_ERROR_CODE)
}
