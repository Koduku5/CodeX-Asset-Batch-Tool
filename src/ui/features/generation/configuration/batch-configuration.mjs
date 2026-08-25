export async function buildBuiltinBatchConfiguration({
  assets,
  builtinConcurrency,
  completionPolicy = "incremental",
  customFieldsBySheet,
  enabledSheets,
  generationLimit,
  promptSource,
  referenceModeBySheet,
  references,
  resolvePrompt,
  selectedReferenceIdsBySheet,
  sheets,
  style,
}) {
  const assetIdBySheet = new Map(assets.map((entry) => [entry.label, entry.id]))
  const selectedBySheet = new Map(sheets.map((sheet) => [sheet, new Set(selectedReferenceIdsBySheet[sheet] ?? [])]))
  const referenceIdsBySheet = Object.fromEntries(sheets.map((sheet) => [sheet, []]))
  for (const entry of references) {
    const selected = selectedBySheet.get(entry.sheetName)
    if (entry.styleId === style && selected?.has(entry.referenceId) && referenceModeBySheet[entry.sheetName] !== "none") {
      referenceIdsBySheet[entry.sheetName].push(entry.referenceId)
    }
  }
  const normalizedReferenceModeBySheet = Object.fromEntries(sheets.map((sheet) => [
    sheet,
    referenceIdsBySheet[sheet].length ? referenceModeBySheet[sheet] : "style",
  ]))

  for (const sheet of enabledSheets) {
    const count = referenceIdsBySheet[sheet].length
    const mode = normalizedReferenceModeBySheet[sheet]
    if (mode === "visual-consistency" && count < 2) {
      throw new Error(`【${sheet}】视觉一致至少需要选择两张参考图`)
    }
    if (mode === "custom" && count > 0) {
      const custom = customFieldsBySheet[sheet]
      if (!custom?.inputImages?.trim() || !custom?.primaryRequest?.trim()) {
        throw new Error(`【${sheet}】自定义参考图方式必须填写 Input images 和 Primary request`)
      }
    }
  }

  const promptOverridesBySheet = Object.fromEntries(await Promise.all(sheets.map(async (sheet) => {
    // Disabled categories still keep complete wire keys, but no longer perform needless Catalog I/O.
    if (!enabledSheets.includes(sheet)) return [sheet, null]
    const assetId = assetIdBySheet.get(sheet) ?? ""
    const count = referenceIdsBySheet[sheet].length
    const mode = count ? normalizedReferenceModeBySheet[sheet] : "none"
    const scope = { assetId, referenceCount: count, referenceMode: mode, styleId: style }
    const hasCustomFields = mode === "custom" && count > 0
    if (!hasCustomFields && !promptSource.hasTemplateFields(scope)) return [sheet, null]
    const resolved = await resolvePrompt({ style, asset: assetId, referenceMode: mode, referenceCount: count })
    const merged = await promptSource.mergeTemplateFields({
      ...scope,
      formalFields: resolved.promptFields,
    })
    if (!merged && !hasCustomFields) return [sheet, null]
    const promptFields = (merged?.promptFields ?? resolved.promptFields).map((field) => ({
      ...field,
      value: hasCustomFields && field.label === "Input images"
        ? customFieldsBySheet[sheet].inputImages
        : hasCustomFields && field.label === "Primary request"
          ? customFieldsBySheet[sheet].primaryRequest
          : field.value,
    }))
    return [sheet, {
      routeMode: count ? "reference" : "default",
      promptText: promptFields.map((field) => `${field.label}: ${field.value}`).join("\n"),
      ...(merged?.customFieldLabels?.length ? { customFieldLabels: merged.customFieldLabels } : {}),
    }]
  })))

  const generationLimitText = String(generationLimit).trim()
  const normalizedGenerationLimit = Number(generationLimitText)
  if (!/^(?:0|[1-9]\d*)$/u.test(generationLimitText)
    || !Number.isSafeInteger(normalizedGenerationLimit) || normalizedGenerationLimit > 100_000) {
    throw new Error("出图限制数量必须为全部或 1 至 100000 的整数")
  }
  if (!["incremental", "rebuild"].includes(completionPolicy)) {
    throw new Error("批次生成策略无效")
  }

  return {
    version: 3,
    completionPolicy,
    promptPresetId: promptSource.presetId,
    styleId: style,
    generationLimit: normalizedGenerationLimit,
    builtinConcurrency: Number(builtinConcurrency),
    enabledSheets,
    referenceModeBySheet: normalizedReferenceModeBySheet,
    referenceIdsBySheet,
    promptOverridesBySheet,
  }
}
