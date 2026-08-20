export const BATCH_CUSTOM_FIELDS_STORAGE_KEY = 'ka-prompt-studio.batch-custom-fields.v1'
const MAX_BATCH_DRAFT_FIELD_LENGTH = 64 * 1024

export const blankCustomReferenceFields = (sheets) => Object.fromEntries(
  sheets.map((sheet) => [sheet, { inputImages: '', primaryRequest: '' }]),
)

export function normalizeBatchCustomFields(value, sheets) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  return Object.fromEntries(sheets.map((sheet) => {
    const candidate = source[sheet]
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      return [sheet, { inputImages: '', primaryRequest: '' }]
    }
    return [sheet, {
      inputImages: typeof candidate.inputImages === 'string'
        && candidate.inputImages.length <= MAX_BATCH_DRAFT_FIELD_LENGTH ? candidate.inputImages : '',
      primaryRequest: typeof candidate.primaryRequest === 'string'
        && candidate.primaryRequest.length <= MAX_BATCH_DRAFT_FIELD_LENGTH ? candidate.primaryRequest : '',
    }]
  }))
}

export function readLegacyBatchCustomFieldsRecord({ storage, projectId, style, sheets }) {
  const blank = blankCustomReferenceFields(sheets)
  if (!projectId) return { found: false, fields: blank }
  try {
    const records = JSON.parse(storage.getItem(BATCH_CUSTOM_FIELDS_STORAGE_KEY) || '{}')
    const key = `${projectId}|${style}`
    return {
      found: Object.hasOwn(records, key),
      fields: normalizeBatchCustomFields(records[key] ?? blank, sheets),
    }
  } catch {
    return { found: false, fields: blank }
  }
}

export function writeBatchCustomFieldsRecord({ storage, projectId, style, fields }) {
  const records = (() => {
    try { return JSON.parse(storage.getItem(BATCH_CUSTOM_FIELDS_STORAGE_KEY) || '{}') }
    catch { return {} }
  })()
  records[`${projectId}|${style}`] = fields
  try {
    storage.setItem(BATCH_CUSTOM_FIELDS_STORAGE_KEY, JSON.stringify(records))
    return true
  } catch {
    return false
  }
}
