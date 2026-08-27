import * as React from "react"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  createExternalAssetRegistrationTargetGuard,
  executeExternalAssetWorkbookRegistration,
} from "@/features/workbench/external-asset-workbook-registration-operation.mjs"
import { controlAdapter } from "@/features/workbench/workbench-adapters"
import { type ToastState } from "@/features/workbench/workbench-types"
import { safeMessage } from "@/features/workbench/workbench-utils"

export type WorkbookValidationError = {
  sheetName: string
  rowNumber: number
  field: string
  reason: string
}

const validationErrorsFrom = (value: unknown): WorkbookValidationError[] => {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return []
    const candidate = item as Record<string, unknown>
    const rowNumber = candidate.rowNumber
    if (typeof candidate.sheetName !== "string" || typeof candidate.field !== "string" || typeof candidate.reason !== "string"
      || typeof rowNumber !== "number" || !Number.isInteger(rowNumber) || rowNumber < 0) return []
    return [{
      sheetName: candidate.sheetName,
      rowNumber,
      field: candidate.field,
      reason: candidate.reason,
    }]
  })
}

export function useExternalAssetWorkbookRegistration({
  activeProjectId,
  readProjectSelectionIntent,
  notify,
  projectBusy,
  refreshProject,
  setBusyAction,
  onRegistered,
}: {
  activeProjectId: string | null
  readProjectSelectionIntent: () => number
  notify: (message: string, tone?: ToastState["tone"]) => void
  projectBusy: boolean
  refreshProject: () => Promise<void>
  setBusyAction: (action: string | null) => void
  onRegistered: () => void
}) {
  const [validationErrors, setValidationErrors] = React.useState<WorkbookValidationError[]>([])
  const activeProjectIdRef = React.useRef(activeProjectId)
  activeProjectIdRef.current = activeProjectId

  const registerWorkbook = React.useCallback(async (file: File) => {
    if (!activeProjectId) return false
    const registrationProjectId = activeProjectId
    const registrationSelectionIntent = readProjectSelectionIntent()
    const registrationTargetIsCurrent = createExternalAssetRegistrationTargetGuard({
      projectId: registrationProjectId,
      selectionIntent: registrationSelectionIntent,
      readActiveProjectId: () => activeProjectIdRef.current,
      readSelectionIntent: readProjectSelectionIntent,
    })
    if (projectBusy) {
      notify("当前项目已有任务运行，请先暂停或等待完成后再注册资产表", "warning")
      return false
    }
    setValidationErrors([])
    setBusyAction("register-external-asset-workbook")
    try {
      const { result, configurationOpened } = await executeExternalAssetWorkbookRegistration({
        registerWorkbook: () => controlAdapter.registerExternalAssetWorkbook({ projectId: registrationProjectId, file }),
        refreshProject,
        onRegistered,
        isProjectCurrent: registrationTargetIsCurrent,
      })
      notify(configurationOpened
        ? `已注册 ${result.registration.assetCount} 条外部资产；已进入 Prompt 配置`
        : `已为原项目注册 ${result.registration.assetCount} 条外部资产；项目选择状态已变化，未打开 Prompt 配置`, configurationOpened ? undefined : "warning")
      return true
    } catch (error) {
      const details = validationErrorsFrom((error as { details?: unknown })?.details)
      if (details.length) {
        setValidationErrors(details)
        notify(`资产表校验失败，共 ${details.length} 处，请修正后重新注册`, "error")
      } else {
        notify(safeMessage(error, "注册资产表失败"), "error")
      }
      return false
    } finally {
      setBusyAction(null)
    }
  }, [activeProjectId, notify, onRegistered, projectBusy, readProjectSelectionIntent, refreshProject, setBusyAction])

  return {
    registerWorkbook,
    validationErrors,
    clearValidationErrors: () => setValidationErrors([]),
  }
}

export function ExternalAssetWorkbookValidationDialog({
  errors,
  onOpenChange,
}: {
  errors: WorkbookValidationError[]
  onOpenChange: (open: boolean) => void
}) {
  const open = errors.length > 0
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>资产表未通过校验</DialogTitle>
          <DialogDescription>请修正以下所有问题后，在主监听页点击“导入”中的“外部资产表”并重新注册。</DialogDescription>
        </DialogHeader>
        <ScrollArea className="max-h-[52dvh] rounded-lg border" viewportClassName="p-1">
          <div className="divide-y">
            {errors.map((item, index) => (
              <div key={`${item.sheetName}-${item.rowNumber}-${item.field}-${index}`} className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 px-3 py-2.5 text-xs">
                <span className="font-semibold text-foreground">{item.sheetName}{item.rowNumber > 0 ? ` 第 ${item.rowNumber} 行` : ""}</span>
                <span className="text-muted-foreground">{item.field}</span>
                <span className="col-span-2 text-muted-foreground">{item.reason}</span>
              </div>
            ))}
          </div>
        </ScrollArea>
        <DialogFooter>
          <Button type="button" onClick={() => onOpenChange(false)}>知道了</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function ExternalAssetWorkbookRegistrationControls({
  inputRef,
  onChange,
  validationErrors,
  onValidationDialogOpenChange,
}: {
  inputRef: React.RefObject<HTMLInputElement | null>
  onChange: React.ChangeEventHandler<HTMLInputElement>
  validationErrors: WorkbookValidationError[]
  onValidationDialogOpenChange: (open: boolean) => void
}) {
  return (
    <>
      <input
        ref={inputRef}
        type="file"
        accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        className="sr-only"
        onChange={onChange}
      />
      <ExternalAssetWorkbookValidationDialog
        errors={validationErrors}
        onOpenChange={onValidationDialogOpenChange}
      />
    </>
  )
}
