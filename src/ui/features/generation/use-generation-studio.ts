import * as React from "react"

import { SHEETS } from "@/lib/asset-catalog"
import type { JsonRecord, Notify } from "@/lib/app-types"
import { useApiGeneration } from "@/features/generation/backends/use-api-generation"
import { useGenerationConfiguration } from "@/features/generation/configuration/use-generation-configuration"
import { useReferenceLibrary } from "@/features/generation/configuration/use-reference-library"
import { deriveGenerationCommandState } from "@/features/generation/controls/generation-command-state.mjs"
import { useGenerationActions } from "@/features/generation/controls/use-generation-actions"
import type { GenerationPromptSource } from "@/features/generation/generation-contracts"
import { useBuiltinGenerationRun } from "@/features/generation/progress/use-builtin-generation-run"

type Options = {
  active: boolean
  activeTask: JsonRecord | null
  notify: Notify
  projectId: string | null
  promptSource: GenerationPromptSource
  runTask: (action: string) => Promise<boolean>
}

export function useGenerationStudio({ notify, projectId, promptSource }: Options) {
  const configuration = useGenerationConfiguration({ notify, projectId, promptSource })
  const references = useReferenceLibrary({ configuration, notify, projectId })
  const runStatus = useBuiltinGenerationRun({ projectId })
  const api = useApiGeneration({
    backend: configuration.state.backend,
    notify,
    onBackendChange: configuration.setBackend,
    projectId,
  })
  const actions = useGenerationActions({
    configuration,
    notify,
    projectId,
    promptSource,
    references,
    runStatus,
  })
  const busy = configuration.state.projectId !== projectId
    || configuration.busy || references.busy || api.busy
    || actions.configurationBusy || actions.runBusy || runStatus.loading || Boolean(runStatus.error)
  const dirty = configuration.state.userEditRevision > 0
    && configuration.state.savedRevision !== configuration.state.draftRevision
  const commandState = deriveGenerationCommandState({
    busy,
    dirty,
    enabledSheetCount: configuration.state.enabledSheets.length,
    projectId,
    run: runStatus.status,
  } as any)

  const toggleSheet = React.useCallback((sheet: string, checked: boolean) => {
    const current = configuration.stateRef.current
    configuration.edit({
      enabledSheets: checked
        ? SHEETS.filter((item) => current.enabledSheets.includes(item) || item === sheet)
        : current.enabledSheets.filter((item) => item !== sheet),
    })
  }, [configuration])

  const setCustomFieldsBySheet = React.useCallback((value: React.SetStateAction<JsonRecord>) => {
    const current = configuration.stateRef.current.customFieldsBySheet
    configuration.edit({ customFieldsBySheet: typeof value === "function" ? value(current) : value })
  }, [configuration])

  return {
    actions,
    api,
    busy,
    commandState,
    configuration,
    references,
    refreshRunStatus: runStatus.refresh,
    runStatus: runStatus.status,
    runStatusError: runStatus.error,
    setCustomFieldsBySheet,
    toggleSheet,
  }
}

export type GenerationStudioController = ReturnType<typeof useGenerationStudio>
