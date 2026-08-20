import type { GenerationPromptSource } from "@/features/generation/generation-contracts"
import type { RoutePreset } from "@/features/prompt-studio/presets/prompt-preset-model"
import { normalizeTemplateFieldOrder } from "@/features/prompt-studio/fields/template-field-order.mjs"
import { readTemplateDraft } from "@/features/prompt-studio/templates/template-drafts.mjs"

const EMPTY_SOURCE: GenerationPromptSource = {
  presetId: "workspace",
  revisionKey: "workspace:0",
  hasTemplateFields: () => false,
  mergeTemplateFields: () => null,
}

export function createGenerationPromptSource(preset: RoutePreset | null): GenerationPromptSource {
  if (!preset) return EMPTY_SOURCE

  return {
    presetId: preset.id,
    revisionKey: `${preset.id}:${preset.revision}`,
    hasTemplateFields: ({ assetId, referenceMode, styleId }) =>
      Boolean(readTemplateDraft(preset.templates, styleId, assetId, referenceMode)),
    mergeTemplateFields: ({ assetId, formalFields, referenceMode, styleId }) => {
      const draft = readTemplateDraft(preset.templates, styleId, assetId, referenceMode)
      if (!draft) return null
      const formalLabels = new Set(formalFields.map((field) => String(field.label)))
      const promptFields = normalizeTemplateFieldOrder(formalFields, draft.promptFields)
      return {
        promptFields,
        customFieldLabels: promptFields
          .filter((field: { label?: unknown }) => !formalLabels.has(String(field.label)))
          .map((field: { label?: unknown }) => String(field.label)),
      }
    },
  }
}
