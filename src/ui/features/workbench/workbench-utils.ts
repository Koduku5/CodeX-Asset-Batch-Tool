import type { JsonRecord } from "@/lib/app-types"
import { assetLabel, referenceLabel, styleLabel } from "@/lib/asset-catalog"
import { safeMessage } from "@/lib/error-message"

export { assetLabel, referenceLabel, styleLabel } from "@/lib/asset-catalog"
export { safeMessage } from "@/lib/error-message"

export const taskFailureSummary = (task: JsonRecord | null) => {
  const failure = task?.failure
  const failureMessage = failure && typeof failure === "object"
    ? (failure as JsonRecord).message
    : null
  if (typeof failureMessage === "string" && failureMessage) {
    return failureMessage.length > 220 ? `${failureMessage.slice(0, 217)}…` : failureMessage
  }
  const lines = String(task?.log?.text ?? "").split(/\r?\n/u).map((line) => line.trim()).filter(Boolean)
  const detail = lines.at(-1)
  if (detail) return detail.length > 220 ? `${detail.slice(0, 217)}…` : detail
  return Number.isInteger(task?.exitCode)
    ? `任务进程异常退出（退出码 ${task?.exitCode}）`
    : "任务未能正常完成，请展开开发者日志查看详情。"
}

export const percent = (done: unknown, total: unknown) =>
  Number.isFinite(done) && Number.isFinite(total) && Number(total) > 0
    ? Math.min(100, Math.max(0, (Number(done) / Number(total)) * 100))
    : null

export const formatCount = (value: unknown) => (Number.isInteger(value) ? Number(value).toLocaleString("zh-CN") : "—")

export const formatTime = (value: unknown) => {
  const parsed = Date.parse(String(value ?? ""))
  return Number.isFinite(parsed)
    ? new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(parsed)
    : "—"
}

export const formatDuration = (value: unknown) => {
  const seconds = Number(value)
  if (!Number.isFinite(seconds) || seconds < 0) return "—"
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const remainder = Math.floor(seconds % 60)
  return hours > 0
    ? `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`
    : `${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`
}

export const projectNameFromScreenplay = (filename: string) => {
  const withoutExtension = filename.replace(/\.(?:txt|md|docx)$/iu, "")
  const safe = withoutExtension
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/gu, "-")
    .replace(/[. ]+$/gu, "")
    .trim()
    .slice(0, 80)
  return safe || `剧本项目 ${new Date().toLocaleDateString("zh-CN")}`
}
