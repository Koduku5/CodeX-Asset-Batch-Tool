import { SHEETS } from "@/lib/asset-catalog"
import type { JsonRecord } from "@/lib/app-types"
import {
  BATCH_CUSTOM_FIELDS_STORAGE_KEY,
  blankCustomReferenceFields as blankCustomReferenceFieldsValue,
  normalizeBatchCustomFields as normalizeBatchCustomFieldsValue,
  readLegacyBatchCustomFieldsRecord,
  writeBatchCustomFieldsRecord,
} from "@/features/generation/configuration/batch-custom-fields-store.mjs"

// Keep the historical storage key: existing project drafts must survive this move.
export { BATCH_CUSTOM_FIELDS_STORAGE_KEY }

export const blankReferenceSelections = () => Object.fromEntries(SHEETS.map((sheet) => [sheet, [] as string[]]))
export const blankReferenceModes = () => Object.fromEntries(SHEETS.map((sheet) => [sheet, "none"]))
export const blankCustomReferenceFields = () => blankCustomReferenceFieldsValue(SHEETS)

export function normalizeBatchCustomFields(value: unknown) {
  return normalizeBatchCustomFieldsValue(value, SHEETS) as JsonRecord
}

export function readBatchCustomFields(projectId: string | null, style: string) {
  return readLegacyBatchCustomFields(projectId, style).fields
}

export function readLegacyBatchCustomFields(projectId: string | null, style: string) {
  return readLegacyBatchCustomFieldsRecord({ storage: localStorage, projectId, style, sheets: SHEETS }) as {
    found: boolean
    fields: JsonRecord
  }
}

export function writeBatchCustomFields(projectId: string, style: string, fields: JsonRecord) {
  return writeBatchCustomFieldsRecord({ storage: localStorage, projectId, style, fields })
}
