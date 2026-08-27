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

export type GenerationQuarantineAction =
  | "recheck_quarantined_result"
  | "discard_quarantined_result"

export type GenerationQuarantinedResult = {
  version: 1
  claimId: string
  executionId: string
  lane: "generation" | "gallery-revision" | "gallery-derivation"
  assetKey: string
  reasonCode: string
  message: string
  generatedImagePath: string | null
  pngSha256: string | null
  threadId: string | null
  turnId: string | null
  itemId: string | null
  createdAt: string
  availableActions: GenerationQuarantineAction[]
}

export type GenerationQuarantineActionKind =
  | "recheck"
  | "discard-requeue"
  | "discard-close"

export type GenerationQuarantineActionState = {
  action: GenerationQuarantineActionKind | null
  busy: boolean
  error: string
}
