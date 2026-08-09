import {
  BATCH_CUSTOM_FIELDS_STORAGE_KEY,
  SHEETS,
} from "@/features/workbench/workbench-constants"
import type { JsonRecord } from "@/features/workbench/workbench-types"

export const blankReferenceSelections = () => Object.fromEntries(SHEETS.map((sheet) => [sheet, [] as string[]]))
export const blankReferenceModes = () => Object.fromEntries(SHEETS.map((sheet) => [sheet, "none"]))
export const blankCustomReferenceFields = () => Object.fromEntries(SHEETS.map((sheet) => [sheet, { inputImages: "", primaryRequest: "" }]))

const MAX_BATCH_DRAFT_FIELD_LENGTH = 64 * 1024

export function normalizeBatchCustomFields(value: unknown) {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : {}
  return Object.fromEntries(SHEETS.map((sheet) => {
    const candidate = source[sheet]
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      return [sheet, { inputImages: "", primaryRequest: "" }]
    }
    const fields = candidate as JsonRecord
    return [sheet, {
      inputImages: typeof fields.inputImages === "string" && fields.inputImages.length <= MAX_BATCH_DRAFT_FIELD_LENGTH ? fields.inputImages : "",
      primaryRequest: typeof fields.primaryRequest === "string" && fields.primaryRequest.length <= MAX_BATCH_DRAFT_FIELD_LENGTH ? fields.primaryRequest : "",
    }]
  }))
}

export function readBatchCustomFields(projectId: string | null, style: string) {
  return readLegacyBatchCustomFields(projectId, style).fields
}

export function readLegacyBatchCustomFields(projectId: string | null, style: string) {
  const blank = blankCustomReferenceFields()
  if (!projectId) return { found: false, fields: blank }
  try {
    const records = JSON.parse(localStorage.getItem(BATCH_CUSTOM_FIELDS_STORAGE_KEY) || "{}")
    const key = `${projectId}|${style}`
    return { found: Object.hasOwn(records, key), fields: normalizeBatchCustomFields(records[key] ?? blank) }
  } catch {
    return { found: false, fields: blank }
  }
}

export function writeBatchCustomFields(projectId: string, style: string, fields: JsonRecord) {
  const records = (() => {
    try { return JSON.parse(localStorage.getItem(BATCH_CUSTOM_FIELDS_STORAGE_KEY) || "{}") }
    catch { return {} }
  })()
  records[`${projectId}|${style}`] = fields
  try {
    localStorage.setItem(BATCH_CUSTOM_FIELDS_STORAGE_KEY, JSON.stringify(records))
    return true
  } catch {
    return false
  }
}
