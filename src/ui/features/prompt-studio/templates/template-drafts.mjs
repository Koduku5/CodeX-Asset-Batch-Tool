const TEMPLATE_DRAFT_STORAGE_KEY = "ka-prompt-studio.template-drafts.v1"
const PROTECTED_TEMPLATE_FIELD_LABELS = new Set(["use case", "asset type", "input images"])

const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value)
const templateDraftKey = (style, asset, referenceMode) => `${style}|${asset}|${referenceMode}`
const normalizedLabel = (value) => String(value || "").trim().toLocaleLowerCase("zh-CN")

const validCustomFieldLabels = (draft, builtinTargetFields = []) => {
  if (!Array.isArray(draft?.promptFields)) return []
  const builtin = new Set(builtinTargetFields.map(normalizedLabel))
  const seen = new Set()
  return draft.promptFields.flatMap((field) => {
    const label = String(field?.label || "").trim()
    const normalized = normalizedLabel(label)
    if (
      !label
      || label.length > 80
      || /[:\r\n]/u.test(label)
      || seen.has(normalized)
      || builtin.has(normalized)
      || PROTECTED_TEMPLATE_FIELD_LABELS.has(normalized)
    ) return []
    seen.add(normalized)
    return [label]
  })
}

const scopeCombinations = (scope) => (Array.isArray(scope?.styles) ? scope.styles : []).flatMap((style) =>
  (Array.isArray(scope?.assets) ? scope.assets : []).flatMap((asset) =>
    (Array.isArray(scope?.referenceModes) ? scope.referenceModes : []).map((referenceMode) => ({
      style,
      asset,
      referenceMode,
    }))))

export async function customFieldSchemaFingerprint(customFieldLabels) {
  const bytes = new TextEncoder().encode(JSON.stringify(customFieldLabels))
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes)
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join("")
}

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
  const combinations = scopeCombinations(scope)
  const labelsByCombination = combinations.map(({ style, asset, referenceMode }) =>
    validCustomFieldLabels(
      readTemplateDraft(templates, style, asset, referenceMode),
      builtinTargetFields,
    ))
  if (!labelsByCombination.length) return targetFields
  const commonKeys = labelsByCombination.slice(1).reduce(
    (keys, labels) => {
      const current = new Set(labels.map(normalizedLabel))
      return new Set([...keys].filter((key) => current.has(key)))
    },
    new Set(labelsByCombination[0].map(normalizedLabel)),
  )
  labelsByCombination[0].filter((label) => commonKeys.has(normalizedLabel(label))).forEach(add)
  return targetFields
}

/**
 * @param {{
 *   presetId: string,
 *   templates: unknown,
 *   scope: { styles?: string[], assets?: string[], referenceModes?: string[] },
 *   builtinTargetFields?: string[],
 *   customTargetFields?: string[],
 * }} options
 */
export async function makeTemplateBinding({
  presetId,
  templates,
  scope,
  builtinTargetFields = [],
  customTargetFields: requestedCustomTargetFields = [],
}) {
  const commonCustomFields = routeTargetFieldsFromTemplateDrafts(templates, scope, builtinTargetFields)
    .filter((field) => !builtinTargetFields.some((builtin) => normalizedLabel(builtin) === normalizedLabel(field)))
  const commonByKey = new Map(commonCustomFields.map((field) => [normalizedLabel(field), field]))
  const customTargetFields = requestedCustomTargetFields.map((field) => commonByKey.get(normalizedLabel(field)))
  if (customTargetFields.some((field) => !field)) throw new Error("路由自定义字段没有覆盖当前完整 scope，请缩小路由适用范围")
  const scopes = await Promise.all(scopeCombinations(scope).map(async ({ style, asset, referenceMode }) => {
    const customFieldLabels = validCustomFieldLabels(
      readTemplateDraft(templates, style, asset, referenceMode),
      builtinTargetFields,
    )
    return {
      style,
      asset,
      referenceMode,
      customFieldLabels,
      schemaFingerprint: await customFieldSchemaFingerprint(customFieldLabels),
    }
  }))
  return { presetId, customTargetFields, scopes }
}

export function routeModulesReferencingField(modules, fieldLabel) {
  const target = normalizedLabel(fieldLabel)
  if (!target) return []
  return (Array.isArray(modules) ? modules : []).filter((module) =>
    Array.isArray(module?.operations)
    && module.operations.some((operation) =>
      operation?.op !== "replaceWith" && normalizedLabel(operation?.field) === target))
}
