import { AlertTriangle, Copy, Download, LoaderCircle, Route, Trash2 } from "lucide-react"

import { Button } from "@/components/ui/button"
import { EmptyState } from "@/components/ui/feature-primitives"
import { ScrollArea } from "@/components/ui/scroll-area"
import type { Notify } from "@/lib/app-types"
import { RoutePresetsPanel } from "@/features/prompt-studio/presets/route-presets-panel"
import { RouteClassificationWorkspace } from "@/features/prompt-studio/routes/route-classification-workspace"
import { RouteModuleList } from "@/features/prompt-studio/routes/route-module-list"
import { RouteModuleSettings } from "@/features/prompt-studio/routes/route-module-settings"
import { RouteOperationsWorkspace } from "@/features/prompt-studio/routes/route-operations-workspace"
import { RouteStudioDialogs } from "@/features/prompt-studio/routes/route-studio-dialogs"
import { useRouteStudio } from "@/features/prompt-studio/routes/use-route-studio"

export function RouteStudio({ active, notify }: { active: boolean; notify: Notify }) {
  const controller = useRouteStudio({ active, notify })
  const {
    activeFormalConflict, busy, catalogStatus, classificationStudio, commitModule, dialogStudio, duplicateBranch,
    exportCurrentBranch, module, moduleListStudio, presetsPanelStudio, preview, resolvePreview,
    resolveFormalConflict, saveFormal, setDeleteBranchOpen, targetFields, validateBranch,
  } = controller

  return (
    <div className="grid h-full min-h-0 grid-rows-[auto_minmax(0,1fr)]">
      <RoutePresetsPanel studio={presetsPanelStudio} />
      <div className="grid min-h-0 grid-cols-[210px_minmax(0,1fr)]">
        <RouteModuleList studio={moduleListStudio} />
        <ScrollArea className="h-full">
          {module ? (
            <div className="space-y-5 p-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div><h3 className="text-base font-semibold">{module.displayName}</h3><p className="mt-1 font-mono text-[10px] text-muted-foreground">唯一编号：{module.id}</p></div>
                <div className="flex gap-2"><Button variant="outline" size="sm" onClick={duplicateBranch}><Copy />复制当前分支来改</Button><Button variant="outline" size="sm" onClick={() => void exportCurrentBranch()}><Download />导出当前分支</Button><Button variant="destructive" size="sm" onClick={() => setDeleteBranchOpen(true)}><Trash2 />删除</Button></div>
              </div>

              {activeFormalConflict && (
                <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-warning/40 bg-warning/5 px-3 py-2 text-xs text-warning-foreground">
                  <AlertTriangle className="size-4 shrink-0" />
                  <p className="min-w-0 flex-1">
                    {activeFormalConflict.registered
                      ? "正式分支已被其他操作更新。本地草稿不会自动套用新版本指纹，请明确选择后再写入。"
                      : "该正式分支已在其他操作中删除。请明确保留为新草稿，或移除本地旧草稿。"}
                  </p>
                  <Button size="sm" variant="outline" onClick={() => resolveFormalConflict(false)}>
                    {activeFormalConflict.registered ? "载入正式版本" : "移除旧草稿"}
                  </Button>
                  <Button size="sm" onClick={() => resolveFormalConflict(true)}>
                    {activeFormalConflict.registered ? "保留草稿并重新确认" : "保留为新草稿"}
                  </Button>
                </div>
              )}

              <RouteModuleSettings module={module} commitModule={commitModule} />
              <RouteOperationsWorkspace
                busy={busy}
                commitModule={commitModule}
                module={module}
                preview={preview}
                resolvePreview={resolvePreview}
                targetFields={targetFields}
              />
              <RouteClassificationWorkspace
                busy={busy}
                module={module}
                notify={notify}
                studio={classificationStudio}
              />
              <div className="sticky bottom-0 -mx-5 flex justify-end gap-2 border-t bg-background px-5 py-4"><Button variant="outline" onClick={validateBranch}>校验分支</Button><Button onClick={() => void saveFormal()} disabled={busy || !catalogStatus || catalogStatus.readOnly || Boolean(activeFormalConflict)}>{busy && <LoaderCircle className="animate-spin" />}写入正式提示词库</Button></div>
            </div>
          ) : <div className="grid h-full place-items-center p-8"><EmptyState icon={Route}>新建或导入一个路由分支后开始编辑</EmptyState></div>}
        </ScrollArea>
      </div>
      <RouteStudioDialogs studio={dialogStudio} />
    </div>
  )
}
