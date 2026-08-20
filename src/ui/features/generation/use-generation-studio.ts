import * as React from "react"

import { SHEETS } from "@/lib/asset-catalog"
import type { JsonRecord, Notify } from "@/lib/app-types"
import { useApiGeneration } from "@/features/generation/backends/use-api-generation"
import { useGenerationConfiguration } from "@/features/generation/configuration/use-generation-configuration"
import { useReferenceLibrary } from "@/features/generation/configuration/use-reference-library"
import {
  deriveGenerationCommandState,
  readyQueueCanRestorePreparedSnapshot,
} from "@/features/generation/controls/generation-command-state.mjs"
import { useGenerationActions } from "@/features/generation/controls/use-generation-actions"
import type { GenerationPromptSource } from "@/features/generation/generation-contracts"
import { useImagegenStatus } from "@/features/generation/progress/use-imagegen-status"

type Options = {
  active: boolean
  activeTask: JsonRecord | null
  notify: Notify
  projectId: string | null
  promptSource: GenerationPromptSource
  runTask: (action: string) => Promise<boolean>
}

export function useGenerationStudio({ active, activeTask, notify, projectId, promptSource, runTask }: Options) {
  const configuration = useGenerationConfiguration({ notify, projectId, promptSource })
  const references = useReferenceLibrary({ configuration, notify, projectId })
  const imagegenStatus = useImagegenStatus({ active, projectId })
  const api = useApiGeneration({
    backend: configuration.state.backend,
    notify,
    onBackendChange: configuration.setBackend,
    projectId,
  })
  const actions = useGenerationActions({
    activeTask, configuration, imagegenStatus, notify, projectId, promptSource, references, runTask,
  })
  const busy = configuration.state.projectId !== projectId
    || configuration.busy || references.busy || api.busy
    || actions.configurationBusy || actions.queueBusy || actions.handoffBusy || actions.discardQueueBusy
  const canRestorePreparedQueue = readyQueueCanRestorePreparedSnapshot({
    configurationReady: !configuration.busy && !references.busy,
    handoff: imagegenStatus.handoff,
    state: configuration.state,
  } as any)
  React.useEffect(() => {
    const snapshot = configuration.stateRef.current
    if (!canRestorePreparedQueue || snapshot.preparedRevision === snapshot.draftRevision) return
    configuration.dispatch({
      type: "PREPARE_CONFIRMED",
      projectId: snapshot.projectId,
      revision: snapshot.draftRevision,
    })
  }, [canRestorePreparedQueue, configuration.dispatch, configuration.stateRef])
  const prepared = configuration.state.preparedRevision === configuration.state.draftRevision
  const commandState = deriveGenerationCommandState({
    busy,
    enabledSheetCount: configuration.state.enabledSheets.length,
    handoff: imagegenStatus.handoff,
    prepared,
    projectId,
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
    handoff: imagegenStatus.handoff,
    references,
    setCustomFieldsBySheet,
    toggleSheet,
  }
}

export type GenerationStudioController = ReturnType<typeof useGenerationStudio>
