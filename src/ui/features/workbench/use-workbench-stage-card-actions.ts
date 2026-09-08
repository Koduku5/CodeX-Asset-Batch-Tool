import * as React from "react"

import { useExternalAssetWorkbookRegistration } from "@/features/workbench/external-asset-workbook-registration"
import { upstreamPipelineStageIsDisabled } from "@/features/workbench/upstream-pipeline-gate.mjs"
import { stageOpensProductionWorkbench } from "./production-pipeline-presentation.mjs"
import type { JsonRecord, ToastState } from "@/features/workbench/workbench-types"

export function useWorkbenchStageCardActions({
  activeProjectId,
  externalAssetWorkbookEntryEnabled,
  readProjectSelectionIntent,
  notify,
  projectBusy,
  refreshProject,
  setBusyAction,
  runTask,
  openGenerationDock,
  openProductionWorkbench,
}: {
  activeProjectId: string | null
  externalAssetWorkbookEntryEnabled: boolean
  readProjectSelectionIntent: () => number
  notify: (message: string, tone?: ToastState["tone"]) => void
  projectBusy: boolean
  refreshProject: () => Promise<void>
  setBusyAction: (action: string | null) => void
  runTask: (action: string) => unknown
  openGenerationDock: () => void
  openProductionWorkbench: () => void
}) {
  const externalAssetWorkbookInputRef = React.useRef<HTMLInputElement>(null)
  const {
    clearValidationErrors,
    registerWorkbook,
    validationErrors,
  } = useExternalAssetWorkbookRegistration({
    activeProjectId,
    readProjectSelectionIntent,
    notify,
    projectBusy,
    refreshProject,
    setBusyAction,
    onRegistered: openProductionWorkbench,
  })

  const activateStage = React.useCallback((stage: JsonRecord) => {
    if (!activeProjectId) return
    if (stageOpensProductionWorkbench(stage)) {
      openProductionWorkbench()
      return
    }
    if (projectBusy) {
      notify("当前项目已有任务运行，请先暂停或等待完成后再操作", "warning")
      return
    }
    if (stage.state === "skipped") {
      notify("当前项目已使用外部资产表路径；前置流水线阶段已跳过", "warning")
      return
    }
    if (stage.state === "registered") {
      notify("当前已注册外部资产表，请点击资产出图重新完成配置", "warning")
      return
    }
    if (upstreamPipelineStageIsDisabled(stage)) {
      notify("请先导入内部剧本，再从制作流程开始处理", "warning")
      return
    }
    if (stage.interaction === "configure-generation" || stage.id === "generation") {
      openGenerationDock()
      return
    }
    if (typeof stage.action === "string") void runTask(stage.action)
  }, [activeProjectId, notify, openGenerationDock, openProductionWorkbench, projectBusy, runTask])

  const openExternalWorkbookPicker = React.useCallback(() => {
    if (!activeProjectId) return
    if (!externalAssetWorkbookEntryEnabled) return
    if (projectBusy) {
      notify("当前项目已有任务运行，请先暂停或等待完成后再注册资产表", "warning")
      return
    }
    externalAssetWorkbookInputRef.current?.click()
  }, [activeProjectId, externalAssetWorkbookEntryEnabled, notify, projectBusy])

  const onExternalWorkbookInputChange = React.useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0]
    event.currentTarget.value = ""
    if (file) void registerWorkbook(file)
  }, [registerWorkbook])

  return {
    activateStage,
    clearValidationErrors,
    externalAssetWorkbookInputRef,
    onExternalWorkbookInputChange,
    openExternalWorkbookPicker,
    validationErrors,
  }
}
