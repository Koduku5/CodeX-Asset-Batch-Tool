import type { JsonRecord, Notify } from "@/lib/app-types"

export type GenerationPromptMergeInput = {
  assetId: string
  formalFields: JsonRecord[]
  referenceCount: number
  referenceMode: string
  styleId: string
}

export type GenerationPromptMergeResult = {
  customFieldLabels: string[]
  promptFields: JsonRecord[]
}

/**
 * Read-only port between Prompt Studio authoring state and Generation.
 * Generation deliberately knows nothing about preset storage or template drafts.
 */
export type GenerationPromptSource = {
  hasTemplateFields: (input: Omit<GenerationPromptMergeInput, "formalFields">) => boolean
  mergeTemplateFields: (
    input: GenerationPromptMergeInput,
  ) => GenerationPromptMergeResult | null | Promise<GenerationPromptMergeResult | null>
  presetId: string
  revisionKey: string
}

export type GenerationWorkspaceProps = {
  active: boolean
  activeTask: JsonRecord | null
  notify: Notify
  projectId: string | null
  promptSource: GenerationPromptSource
  runTask: (action: string) => Promise<boolean>
}

export type GenerationBusyState = {
  api: boolean
  configuration: boolean
  handoff: boolean
  queue: boolean
  references: boolean
}
