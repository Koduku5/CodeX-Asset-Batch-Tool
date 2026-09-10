import * as React from "react"

import type { JsonRecord } from "@/lib/app-types"
import type { CurrentBatchPresentation } from "@/features/workbench/workbench-command-center-types"
import type {
  ScreenplayPipelineHandle,
  ScreenplayPipelineTaskControl,
} from "@/features/workbench/screenplay-pipeline-panel"
import { deriveCurrentBatchPresentation, selectCurrentBatchPresentation } from "@/services/current-batch-presentation.mjs"

export function useWorkbenchScreenplayRuntime({
  activeProjectId,
  activeTask,
  builtinGenerationRun,
  snapshot,
  activateFallbackStage,
}: {
  activeProjectId: string | null
  activeTask: JsonRecord | null
  builtinGenerationRun: JsonRecord | null
  snapshot: JsonRecord | null
  activateFallbackStage: (stage: JsonRecord) => void
}) {
  const [taskControl, setTaskControl] = React.useState<ScreenplayPipelineTaskControl | null>(null)
  const [progress, setProgress] = React.useState<CurrentBatchPresentation | null>(null)
  const pipelineRef = React.useRef<ScreenplayPipelineHandle>(null)
  const available = Boolean(snapshot?.screenplay && Number((snapshot.screenplay as JsonRecord).count) > 0)

  React.useEffect(() => {
    setTaskControl(null)
    setProgress(null)
  }, [activeProjectId])

  const currentBatch = deriveCurrentBatchPresentation({
    activeTask,
    run: builtinGenerationRun,
  }) as CurrentBatchPresentation
  const displayedBatch = selectCurrentBatchPresentation({ generation: currentBatch, screenplay: progress,
    projectStatusPending: Boolean(activeProjectId && !snapshot),
  })
  const controlsActive = available && currentBatch.phase === "idle"
  const activateStage = React.useCallback((stage: JsonRecord) => {
    if (available && stage.id !== "generation") {
      void pipelineRef.current?.activateStage(String(stage.id))
      return
    }
    activateFallbackStage(stage)
  }, [activateFallbackStage, available])

  return {
    available,
    taskControl,
    setTaskControl,
    progress,
    setProgress,
    pipelineRef,
    displayedBatch,
    controlsActive,
    activateStage,
  }
}
