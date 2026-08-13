const TEMPLATE_DRAFT_STORAGE_KEY = "ka-prompt-studio.template-drafts.v1"
const PROTECTED_TEMPLATE_FIELD_LABELS = new Set(["use case", "asset type", "input images"])

const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value)
const templateDraftKey = (style, asset, referenceMode) => `${style}|${asset}|${referenceMode}`

export function readLegacyTemplateDrafts(storage) {
  try {
    const records = JSON.parse((storage ?? globalThis.localStorage).getItem(TEMPLATE_DRAFT_STORAGE_KEY) || "{}")
    return isRecord(records) ? records : {}
  } catch {
    return {}
  }
}

export function templateDraftRecords(templates) {
  return isRecord(templates) ? templates : {}
}

export function readTemplateDraft(templates, style, asset, referenceMode) {
  const draft = templateDraftRecords(templates)[templateDraftKey(style, asset, referenceMode)]
  return draft && Array.isArray(draft.promptFields) ? draft : null
}

export function withTemplateDraft(templates, style, asset, referenceMode, promptFields, updatedAt = new Date().toISOString()) {
  const records = JSON.parse(JSON.stringify(templateDraftRecords(templates)))
  records[templateDraftKey(style, asset, referenceMode)] = { promptFields, updatedAt }
  return records
}

export function routeTargetFieldsFromTemplateDrafts(templates, scope, builtinTargetFields = []) {
  const targetFields = []
  const seen = new Set()
  const add = (value) => {
    const field = String(value || "").trim()
    const normalized = field.toLocaleLowerCase("zh-CN")
    if (
      !field
      || field.length > 80
      || /[:\r\n]/u.test(field)
      || seen.has(normalized)
      || PROTECTED_TEMPLATE_FIELD_LABELS.has(normalized)
    ) return
    seen.add(normalized)
    targetFields.push(field)
  }

  builtinTargetFields.forEach(add)
  const styles = new Set(Array.isArray(scope?.styles) ? scope.styles : [])
  const assets = new Set(Array.isArray(scope?.assets) ? scope.assets : [])
  const referenceModes = new Set(Array.isArray(scope?.referenceModes) ? scope.referenceModes : [])
  for (const [key, draft] of Object.entries(templateDraftRecords(templates))) {
    const [style, asset, referenceMode, ...extra] = key.split("|")
    if (
      extra.length
      || !styles.has(style)
      || !assets.has(asset)
      || !referenceModes.has(referenceMode)
      || !Array.isArray(draft?.promptFields)
    ) continue
    draft.promptFields.forEach((field) => add(field?.label))
  }
  return targetFields
}
