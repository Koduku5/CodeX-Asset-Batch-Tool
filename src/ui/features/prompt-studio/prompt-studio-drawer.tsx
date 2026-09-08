import * as React from "react"
import { ArrowLeft, X } from "lucide-react"

import { Button } from "@/components/ui/button"
import { FeaturePageSkeleton } from "@/components/ui/feature-primitives"
import { SegmentedFilter } from "@/components/ui/segmented-filter"
import { Tabs, TabsContent } from "@/components/ui/tabs"
import {
  PromptPresetContext,
  type PromptPresetContextValue,
} from "@/features/prompt-studio/presets/prompt-preset-context"
import { usePromptPresetState } from "@/features/prompt-studio/presets/use-prompt-preset-state"
import type { FileSelectionRequest, Notify } from "@/lib/app-types"
import { cn } from "@/lib/utils"
import { canConsumePresetImportRequest } from "@/services/preset-import-state.mjs"

type DrawerProps = {
  className?: string
  notify: Notify
  onClose: () => void
  open: boolean
  projectName: string | null
  setTab: (tab: string) => void
  tab: string
  embedded?: boolean
  presetImportRequest?: FileSelectionRequest | null
  onPresetImportRequestHandled?: (requestId: number) => void
}

const MODES = [
  { value: "templates", label: "基础提示词" },
  { value: "routes", label: "路由分支" },
  { value: "derivation-presets", label: "衍生预设" },
  { value: "validation", label: "单项检查" },
] as const

const LazyTemplateStudio = React.lazy(() =>
  import("@/features/prompt-studio/templates/template-studio")
    .then(({ TemplateStudio }) => ({ default: TemplateStudio })))
const LazyRouteStudio = React.lazy(() =>
  import("@/features/prompt-studio/routes/route-studio")
    .then(({ RouteStudio }) => ({ default: RouteStudio })))
const LazyValidationStudio = React.lazy(() =>
  import("@/features/prompt-studio/validation/validation-studio")
    .then(({ ValidationStudio }) => ({ default: ValidationStudio })))
const LazyDerivationPresetsStudio = React.lazy(() =>
  import("@/features/prompt-studio/presets/derivation-presets-studio")
    .then(({ DerivationPresetsStudio }) => ({ default: DerivationPresetsStudio })))

export const MemoPromptStudioDrawer = React.memo(PromptStudioDrawer)

export function PromptStudioDrawer({
  className,
  notify,
  onClose,
  open,
  projectName,
  setTab,
  tab,
  embedded = false,
  presetImportRequest = null,
  onPresetImportRequestHandled,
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
  const normalizedTab = MODES.some((mode) => mode.value === tab) ? tab : "templates"
  const [visitedTabs, setVisitedTabs] = React.useState<Record<string, true>>(() => ({ [normalizedTab]: true }))
  React.useEffect(() => {
    if (normalizedTab !== tab) setTab(normalizedTab)
    setVisitedTabs((current) => current[normalizedTab] ? current : { ...current, [normalizedTab]: true })
  }, [normalizedTab, setTab, tab])
  React.useEffect(() => {
    if (!open || !presetImportRequest) return
    setVisitedTabs((current) => current["derivation-presets"] ? current : { ...current, ["derivation-presets"]: true })
    if (normalizedTab !== "derivation-presets") setTab("derivation-presets")
  }, [normalizedTab, open, presetImportRequest, setTab])
  const selectTab = React.useCallback((value: string) => {
    setVisitedTabs((current) => current[value] ? current : { ...current, [value]: true })
    setTab(value)
  }, [setTab])
  const activePreset = presets.find((preset) => preset.id === activePresetId) ?? presets[0] ?? null
  const consumablePresetImportRequest = canConsumePresetImportRequest(persistenceStatus.kind)
    ? presetImportRequest
    : null
  const presetContext = React.useMemo<PromptPresetContextValue>(() => ({
    presets,
    setPresets,
    activePresetId: activePreset?.id ?? activePresetId,
    setActivePresetId,
    activePreset,
  }), [activePreset, activePresetId, presets, setActivePresetId, setPresets])
  return (
    <PromptPresetContext.Provider value={presetContext}>
      <aside
        id="prompt-studio-drawer"
        data-active-tab={normalizedTab}
        role={embedded ? "region" : "dialog"}
        aria-modal={embedded ? false : open}
        aria-hidden={!open}
        data-open={open ? "true" : "false"}
        inert={!open}
        aria-label="Prompt Studio 工作区"
        tabIndex={-1}
        className={cn("studio-control-theme flex min-w-0 flex-col overflow-visible bg-background outline-none", className)}
      >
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
        <Tabs value={normalizedTab} onValueChange={selectTab} className="relative min-h-0 flex-1 gap-0 overflow-visible">
          <div className="pointer-events-none absolute inset-x-0 top-3 z-30 flex min-w-0 items-start justify-center px-4">
            <Button variant="outline" size="sm" className="prompt-return-monitor pointer-events-auto absolute left-3 top-1" onClick={onClose}><ArrowLeft />返回监听</Button>
            <SegmentedFilter
              ariaLabel="Prompt Studio 工作区"
              className="pointer-events-auto"
              options={MODES}
              value={normalizedTab as (typeof MODES)[number]["value"]}
              onValueChange={selectTab}
            />
            {!embedded && (
              <Button
                variant="ghost"
                size="icon-sm"
                className="pointer-events-auto absolute top-3 right-4"
                onClick={onClose}
                aria-label="关闭 Prompt Studio"
              >
                <X />
              </Button>
            )}
          </div>
          <TabsContent value="templates" forceMount className="h-full min-h-0 overflow-hidden data-[state=inactive]:hidden">
            {visitedTabs.templates && <React.Suspense fallback={<FeaturePageSkeleton />}><LazyTemplateStudio notify={notify} /></React.Suspense>}
          </TabsContent>
          <TabsContent value="routes" forceMount className="h-full min-h-0 overflow-hidden data-[state=inactive]:hidden">
            {visitedTabs.routes && <React.Suspense fallback={<FeaturePageSkeleton />}><LazyRouteStudio
              active={open && normalizedTab === "routes"}
              notify={notify}
            /></React.Suspense>}
          </TabsContent>
          <TabsContent value="validation" forceMount className="h-full min-h-0 overflow-hidden data-[state=inactive]:hidden">
            {visitedTabs.validation && <React.Suspense fallback={<FeaturePageSkeleton />}><LazyValidationStudio projectName={projectName} notify={notify} /></React.Suspense>}
          </TabsContent>
          <TabsContent value="derivation-presets" forceMount className="h-full min-h-0 overflow-hidden data-[state=inactive]:hidden">
            {visitedTabs["derivation-presets"] && <React.Suspense fallback={<FeaturePageSkeleton />}><LazyDerivationPresetsStudio
              active={open && normalizedTab === "derivation-presets"}
              notify={notify}
              presetImportRequest={consumablePresetImportRequest}
              onPresetImportRequestHandled={onPresetImportRequestHandled}
            /></React.Suspense>}
          </TabsContent>
        </Tabs>
      </aside>
    </PromptPresetContext.Provider>
  )
}
