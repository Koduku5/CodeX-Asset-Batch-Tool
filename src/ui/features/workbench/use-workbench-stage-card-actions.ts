import * as React from "react"

import { useExternalAssetWorkbookRegistration } from "@/features/workbench/external-asset-workbook-registration"
import type { JsonRecord, ToastState } from "@/features/workbench/workbench-types"

export function useWorkbenchStageCardActions({
  activeProjectId,
  notify,
  projectBusy,
  refreshProject,
  setBusyAction,
  runTask,
  setStudioOpen,
}: {
  activeProjectId: string | null
  notify: (message: string, tone?: ToastState["tone"]) => void
  projectBusy: boolean
  refreshProject: () => Promise<void>
  setBusyAction: (action: string | null) => void
  runTask: (action: string) => unknown
  setStudioOpen: (open: boolean, tab: "batch") => unknown
}) {
  const externalAssetWorkbookInputRef = React.useRef<HTMLInputElement>(null)
  const {
    clearValidationErrors,
    registerWorkbook,
    validationErrors,
  } = useExternalAssetWorkbookRegistration({
    activeProjectId,
    notify,
    projectBusy,
    refreshProject,
    setBusyAction,
  })

  const activateStage = React.useCallback((stage: JsonRecord) => {
    if (!activeProjectId) return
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
    if (stage.interaction === "configure-generation" || stage.id === "generation") {
      void setStudioOpen(true, "batch")
      return
    }
    if (typeof stage.action === "string") void runTask(stage.action)
  }, [activeProjectId, notify, projectBusy, runTask, setStudioOpen])

  const openExternalWorkbookPicker = React.useCallback(() => {
    if (!activeProjectId) return
    if (projectBusy) {
      notify("当前项目已有任务运行，请先暂停或等待完成后再注册资产表", "warning")
      return
    }
    externalAssetWorkbookInputRef.current?.click()
  }, [activeProjectId, notify, projectBusy])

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
