import { AlertTriangle, Copy, Download, Route, Trash2 } from "lucide-react"

import { Button } from "@/components/ui/button"
import { EmptyState } from "@/components/ui/feature-primitives"
import { ScrollArea } from "@/components/ui/scroll-area"
import { RoutePresetsPanel } from "@/features/prompt-studio/presets/route-presets-panel"
import { RouteClassificationWorkspace } from "@/features/prompt-studio/routes/route-classification-workspace"
import { RouteModuleList } from "@/features/prompt-studio/routes/route-module-list"
import { RouteModuleSettings } from "@/features/prompt-studio/routes/route-module-settings"
import { RouteOperationsWorkspace } from "@/features/prompt-studio/routes/route-operations-workspace"
import { RouteStudioDialogs } from "@/features/prompt-studio/routes/route-studio-dialogs"
import { useRouteStudio } from "@/features/prompt-studio/routes/use-route-studio"
import type { FileSelectionRequest, Notify } from "@/lib/app-types"

export function RouteStudio({
  active,
  notify,
  presetImportRequest,
  onPresetImportRequestHandled,
}: {
  active: boolean
  notify: Notify
  presetImportRequest?: FileSelectionRequest | null
  onPresetImportRequestHandled?: (requestId: number) => void
}) {
  const controller = useRouteStudio({
    active,
    notify,
    presetImportRequest,
    onPresetImportRequestHandled,
  })
  const {
    activeFormalConflict, busy, catalogStatus, classificationStudio, commitModule, dialogStudio, duplicateBranch,
    exportCurrentBranch, module, moduleListStudio, presetsPanelStudio, preview, resolvePreview,
    resolveFormalConflict, saveFormal, setDeleteBranchOpen, targetFields,
  } = controller

  return (
    <div className="prompt-secondary-theme prompt-route-workspace relative h-full min-h-0 overflow-hidden">
      <div className="prompt-route-layout grid h-full min-h-0 grid-cols-[232px_minmax(0,1fr)] gap-3 px-3 pt-[4.1875rem] pb-[4.1875rem]">
        <RouteModuleList
          enableBusy={busy}
          enableDisabled={busy || !module || !catalogStatus || catalogStatus.readOnly || Boolean(activeFormalConflict)}
          onEnableCurrentBranch={() => void saveFormal()}
          studio={moduleListStudio}
        />
        <section aria-label="当前路由分支工作区" className="prompt-route-editor min-w-0 overflow-hidden">
        <ScrollArea className="h-full" viewportClassName="[&>div]:!block">
          {module ? (
            <div className="space-y-3 pb-1">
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
            </div>
          ) : <div className="grid h-full place-items-center p-8"><EmptyState icon={Route}>新建或导入一个路由分支后开始编辑</EmptyState></div>}
        </ScrollArea>
        </section>
      </div>
      {module && (
        <div aria-label="当前分支管理操作" className="absolute top-3 right-3 z-30 flex items-center justify-end gap-2">
          <Button variant="outline" size="sm" aria-label="复制当前分支来改" onClick={duplicateBranch}><Copy /><span className="hidden 2xl:inline">复制当前分支来改</span></Button>
          <Button variant="outline" size="sm" aria-label="导出当前分支" onClick={() => void exportCurrentBranch()}><Download /><span className="hidden 2xl:inline">导出当前分支</span></Button>
          <Button variant="destructive" size="sm" aria-label="删除当前分支" onClick={() => setDeleteBranchOpen(true)}><Trash2 /><span className="hidden 2xl:inline">删除</span></Button>
        </div>
      )}
      <RoutePresetsPanel studio={presetsPanelStudio} />
      <RouteStudioDialogs studio={dialogStudio} />
    </div>
  )
}
