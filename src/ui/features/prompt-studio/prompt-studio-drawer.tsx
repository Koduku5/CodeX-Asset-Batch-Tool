import * as React from "react"
import { FileText, Route, TestTube2, WandSparkles, X } from "lucide-react"

import { Button } from "@/components/ui/button"
import { FeaturePageSkeleton } from "@/components/ui/feature-primitives"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { createGenerationPromptSource } from "@/features/prompt-studio/generation-prompt-source"
import {
  PromptPresetContext,
  type PromptPresetContextValue,
} from "@/features/prompt-studio/presets/prompt-preset-context"
import { usePromptPresetState } from "@/features/prompt-studio/presets/use-prompt-preset-state"
import type { JsonRecord, Notify } from "@/lib/app-types"
import { cn } from "@/lib/utils"

type DrawerProps = {
  activeTask: JsonRecord | null
  className?: string
  notify: Notify
  onClose: () => void
  open: boolean
  projectId: string | null
  projectName: string | null
  runTask: (action: string) => Promise<boolean>
  setTab: (tab: string) => void
  tab: string
}

const MODES = [
  { id: "batch", label: "本次批量", description: "出图范围与参考图", icon: WandSparkles },
  { id: "templates", label: "基础提示词", description: "查看通用字段", icon: FileText },
  { id: "routes", label: "路由 / 分支", description: "维护判断与追加词", icon: Route },
  { id: "validation", label: "单项检查", description: "解析并预览 Prompt", icon: TestTube2 },
] as const

const LazyGenerationWorkspace = React.lazy(() =>
  import("@/features/generation/generation-workspace")
    .then(({ GenerationWorkspace }) => ({ default: GenerationWorkspace })))
const LazyTemplateStudio = React.lazy(() =>
  import("@/features/prompt-studio/templates/template-studio")
    .then(({ TemplateStudio }) => ({ default: TemplateStudio })))
const LazyRouteStudio = React.lazy(() =>
  import("@/features/prompt-studio/routes/route-studio")
    .then(({ RouteStudio }) => ({ default: RouteStudio })))
const LazyValidationStudio = React.lazy(() =>
  import("@/features/prompt-studio/validation/validation-studio")
    .then(({ ValidationStudio }) => ({ default: ValidationStudio })))

export const MemoPromptStudioDrawer = React.memo(PromptStudioDrawer)

export function PromptStudioDrawer({
  activeTask,
  className,
  notify,
  onClose,
  open,
  projectId,
  projectName,
  runTask,
  setTab,
  tab,
}: DrawerProps) {
  const {
    presets,
    setPresets,
    activePresetId,
    setActivePresetId,
    persistenceStatus,
    recoverPersistenceWithCurrentState,
    retryPersistence,
  } = usePromptPresetState()
  const [visitedTabs, setVisitedTabs] = React.useState<Record<string, true>>(() => ({ [tab]: true }))
  React.useEffect(() => {
    setVisitedTabs((current) => current[tab] ? current : { ...current, [tab]: true })
  }, [tab])
  const selectTab = React.useCallback((value: string) => {
    setVisitedTabs((current) => current[value] ? current : { ...current, [value]: true })
    setTab(value)
  }, [setTab])
  const activePreset = presets.find((preset) => preset.id === activePresetId) ?? presets[0] ?? null
  const presetContext = React.useMemo<PromptPresetContextValue>(() => ({
    presets,
    setPresets,
    activePresetId: activePreset?.id ?? activePresetId,
    setActivePresetId,
    activePreset,
  }), [activePreset, activePresetId, presets, setActivePresetId, setPresets])
  const promptSource = React.useMemo(() => createGenerationPromptSource(activePreset), [activePreset])

  return (
    <PromptPresetContext.Provider value={presetContext}>
      <aside
        id="prompt-studio-drawer"
        role="dialog"
        aria-modal={open}
        aria-hidden={!open}
        data-open={open ? "true" : "false"}
        inert={!open}
        aria-label="Prompt Studio 工作区"
        tabIndex={-1}
        className={cn("flex min-w-0 flex-col overflow-visible bg-background outline-none", className)}
      >
        <div className="flex h-16 shrink-0 items-center justify-between gap-4 border-b px-5">
          <div className="min-w-0">
            <div className="flex items-center gap-2"><WandSparkles className="size-4 text-primary" /><h2 className="truncate text-sm font-semibold">Prompt Studio</h2></div>
            <p className="mt-0.5 truncate text-[11px] text-muted-foreground">{projectName ?? "未选择项目"} · 开发者调试版</p>
          </div>
          <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label="关闭 Prompt Studio"><X /></Button>
        </div>
        {persistenceStatus.kind !== "saved" && (
          <div
            role={persistenceStatus.kind === "error" || persistenceStatus.kind === "recovery-error" ? "alert" : "status"}
            aria-live="polite"
            className={cn(
              "flex shrink-0 items-center justify-between gap-3 border-b px-5 py-2 text-xs",
              persistenceStatus.kind === "error" || persistenceStatus.kind === "recovery-error"
                ? "border-destructive/30 bg-destructive/5 text-destructive"
                : "bg-muted/40 text-muted-foreground",
            )}
          >
            <span className="min-w-0 flex-1">{persistenceStatus.message}</span>
            {(persistenceStatus.kind === "error" || persistenceStatus.kind === "recovery-error") && (
              <div className="flex shrink-0 items-center gap-2">
                <Button variant="outline" size="sm" onClick={retryPersistence}>重试</Button>
                {persistenceStatus.kind === "recovery-error" && (
                  <Button size="sm" onClick={recoverPersistenceWithCurrentState}>用当前状态恢复</Button>
                )}
              </div>
            )}
          </div>
        )}
        <Tabs value={tab} onValueChange={selectTab} orientation="vertical" className="relative min-h-0 flex-1 gap-0 overflow-visible">
          <TabsList className="absolute top-4 -left-3 z-50 h-auto w-12 -translate-x-full justify-start gap-2 overflow-visible rounded-none bg-transparent p-0 shadow-none">
            {MODES.map(({ id, label, description, icon: Icon }, index) => (
              <div key={id} className="group/nav-item relative h-12 w-12 flex-none">
                <TabsTrigger
                  value={id}
                  aria-label={`${label}：${description}`}
                  className="absolute inset-y-0 right-0 h-12 min-h-12 w-12 justify-end gap-2 overflow-hidden rounded-xl border bg-popover px-2 py-2 text-right whitespace-normal shadow-panel transition-[width,color,box-shadow,background-color,border-color] duration-200 ease-standard sm:group-hover/nav-item:z-20 sm:group-hover/nav-item:w-52 sm:group-focus-within/nav-item:z-20 sm:group-focus-within/nav-item:w-52"
                >
                  <span className="min-w-0 max-w-0 overflow-hidden opacity-0 transition-[max-width,opacity] duration-200 sm:group-hover/nav-item:max-w-36 sm:group-hover/nav-item:opacity-100 sm:group-focus-within/nav-item:max-w-36 sm:group-focus-within/nav-item:opacity-100">
                    <span className="block truncate text-xs font-semibold">{label}</span>
                    <span className="mt-0.5 block truncate text-[10px] font-normal text-muted-foreground">0{index + 1} · {description}</span>
                  </span>
                  <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground"><Icon className="size-4" /></span>
                </TabsTrigger>
              </div>
            ))}
          </TabsList>
          <TabsContent value="batch" forceMount className="h-full min-h-0 overflow-hidden data-[state=inactive]:hidden">
            {visitedTabs.batch && <React.Suspense fallback={<FeaturePageSkeleton />}>
              <LazyGenerationWorkspace
                active={open && tab === "batch"}
                activeTask={activeTask}
                projectId={projectId}
                runTask={runTask}
                notify={notify}
                promptSource={promptSource}
              />
            </React.Suspense>}
          </TabsContent>
          <TabsContent value="templates" forceMount className="h-full min-h-0 overflow-hidden data-[state=inactive]:hidden">
            {visitedTabs.templates && <React.Suspense fallback={<FeaturePageSkeleton />}><LazyTemplateStudio notify={notify} /></React.Suspense>}
          </TabsContent>
          <TabsContent value="routes" forceMount className="h-full min-h-0 overflow-hidden data-[state=inactive]:hidden">
            {visitedTabs.routes && <React.Suspense fallback={<FeaturePageSkeleton />}><LazyRouteStudio active={open && tab === "routes"} notify={notify} /></React.Suspense>}
          </TabsContent>
          <TabsContent value="validation" forceMount className="h-full min-h-0 overflow-hidden data-[state=inactive]:hidden">
            {visitedTabs.validation && <React.Suspense fallback={<FeaturePageSkeleton />}><LazyValidationStudio projectName={projectName} notify={notify} /></React.Suspense>}
          </TabsContent>
        </Tabs>
      </aside>
    </PromptPresetContext.Provider>
  )
}
