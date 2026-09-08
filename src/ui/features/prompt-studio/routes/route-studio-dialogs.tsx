import * as React from "react"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import type { JsonRecord } from "@/lib/app-types"
import type { RouteModule } from "@/features/prompt-studio/presets/prompt-preset-model"
import { PresetManagementDialogs, type PresetManagementDialogStudio } from "@/features/prompt-studio/presets/preset-management-dialogs"

export type RouteDialogStudio = PresetManagementDialogStudio & {
  catalogStatus: JsonRecord | null
  module: RouteModule | null
  deleteBranch: () => Promise<void>
  deleteBranchOpen: boolean
  setDeleteBranchOpen: React.Dispatch<React.SetStateAction<boolean>>
}

export function RouteStudioDialogs({ studio }: { studio: RouteDialogStudio }) {
  const { catalogStatus, module, deleteBranch, deleteBranchOpen, setDeleteBranchOpen } = studio
  const formalBranch = (catalogStatus?.catalogSummary?.conditionModules ?? []).some((entry: RouteModule) => entry.id === module?.id)
  return <>
    <PresetManagementDialogs studio={studio} />
    <AlertDialog open={deleteBranchOpen} onOpenChange={setDeleteBranchOpen}><AlertDialogContent className="prompt-studio-modal"><AlertDialogHeader><AlertDialogTitle>删除“{module?.displayName}”？</AlertDialogTitle><AlertDialogDescription>{formalBranch ? "这是已写入正式注册表的分支，确认后会从正式提示词库删除。" : "这只会删除当前预设中的分支草稿。"}</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><AlertDialogCancel>取消</AlertDialogCancel><AlertDialogAction className="prompt-danger-button bg-destructive text-destructive-foreground hover:bg-destructive/90" onClick={() => void deleteBranch()}>确认删除</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog>
  </>
}
