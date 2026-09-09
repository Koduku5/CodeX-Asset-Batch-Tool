import * as React from "react"

import {
  type ScreenplayPipelineHandle,
  type ScreenplayPipelinePanelProps,
  type ScreenplayPipelineTaskControl,
} from "@/features/workbench/screenplay-pipeline-model"
import { ScreenplayPipelineRuntime } from "@/features/workbench/screenplay-pipeline-runtime"
import { useScreenplayPipelineActions } from "@/features/workbench/use-screenplay-pipeline-actions"
import { useScreenplayPipelineController } from "@/features/workbench/use-screenplay-pipeline-controller"
import { useScreenplayPipelinePresentation } from "@/features/workbench/use-screenplay-pipeline-presentation"

export type { ScreenplayPipelineHandle, ScreenplayPipelineTaskControl }

export const ScreenplayPipelinePanel = React.forwardRef<
  ScreenplayPipelineHandle,
  ScreenplayPipelinePanelProps
>(function ScreenplayPipelinePanel({
  projectId,
  productionWorkbench,
  screenplayAvailable,
  stages = [],
  notify,
  onProjectRefresh,
  onOpenProductionWorkbench,
  onTaskControlChange,
  onProgressChange,
  headless = false,
}, ref) {
  const controller = useScreenplayPipelineController({
    projectId,
    productionWorkbench,
    screenplayAvailable,
    stages,
    notify,
    onProjectRefresh,
    onOpenProductionWorkbench,
  })
  const actions = useScreenplayPipelineActions(controller)

  React.useImperativeHandle(ref, () => ({
    refreshStatus: async () => { await controller.refreshStatus(true) },
    activateStage: actions.activateStage,
    cancel: actions.cancel,
    pause: actions.pause,
    startOrContinue: actions.startOrContinue,
  }))

  useScreenplayPipelinePresentation({
    controller,
    onTaskControlChange,
    onProgressChange,
  })

  if (!projectId || !screenplayAvailable) return null
  return <ScreenplayPipelineRuntime controller={controller} actions={actions} headless={headless} />
})
