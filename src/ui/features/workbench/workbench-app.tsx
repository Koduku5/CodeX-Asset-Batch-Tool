import * as React from "react"
import { Activity, ChevronLeft, Database } from "lucide-react"

import { Button } from "@/components/ui/button"
import type { JsonRecord } from "@/lib/app-types"
import { cn } from "@/lib/utils"
import { PendingAssetDialog } from "@/features/pending-assets/pending-asset-dialog"
import { WorkbenchPipelineOverview } from "@/features/workbench/workbench-pipeline-overview"
import { WorkbenchProjectPanel } from "@/features/workbench/workbench-project-panel"
import { WorkbenchProjectActions } from "@/features/workbench/workbench-project-actions"
import { AssetOverview, PendingAssetBanner, PromptStudioLauncher } from "@/features/workbench/workbench-project-summary"
import { WorkbenchProjectDialogs } from "@/features/workbench/workbench-project-dialogs"
import { CodexStatusCard, WorkbenchStatusBar } from "@/features/workbench/workbench-status-bar"
import { WorkbenchTaskActivity } from "@/features/workbench/workbench-task-activity"
import { useWorkbenchShell, WorkbenchToast } from "@/features/workbench/workbench-shell"
import {
  deriveActivePipelineState,
  derivePipelinePresentation,
  deriveVisibleWorkbenchTask,
} from "@/features/workbench/workbench-view-model"
import { useWorkbenchCodex } from "@/features/workbench/use-workbench-codex"
import { useWorkbenchProjects } from "@/features/workbench/use-workbench-projects"
import { useWorkbenchPipelineActions } from "@/features/workbench/use-workbench-pipeline-actions"
import {
  ExternalAssetWorkbookRegistrationControls,
} from "@/features/workbench/external-asset-workbook-registration"
import { useWorkbenchStageCardActions } from "@/features/workbench/use-workbench-stage-card-actions"
import { useWorkbenchStageTimings } from "@/features/workbench/use-workbench-stage-timings"
import { useWorkbenchTasks } from "@/features/workbench/use-workbench-tasks"
import { useBuiltinGenerationRun } from "@/features/generation/progress/use-builtin-generation-run"
import { builtinGenerationRunProgress } from "@/services/task-progress.mjs"

import { galleryAdapter } from "@/features/workbench/workbench-adapters"
import {
  LazyPromptStudioDrawer,
  PromptStudioErrorBoundary,
  PromptStudioLoadingStage,
} from "@/features/prompt-studio/prompt-studio-loader"

export default function App() {
  const {
    batchStudioButtonRef,
    closeStudio,
    drawerMounted,
    drawerOpen,
    drawerTab,
    motionMode,
    notify,
    resolvedTheme,
    setDrawerTab,
    setStudioOpen,
    setToast,
    toast,
    toggleMotion,
    toggleTheme,
  } = useWorkbenchShell()
  const [pendingAssetDialogOpen, setPendingAssetDialogOpen] = React.useState(false)
  const [busyAction, setBusyAction] = React.useState<string | null>(null)
  const promptedPendingStates = React.useRef(new Set<string>())

  const {
    activeProject,
    activeProjectId,
    createProject,
    createProjectFromScreenplay,
    deleteCurrentProject,
    deleteProjectOpen,
    desktopHost,
    fileInputRef,
    focusProjectFromKey,
    newProjectName,
    newProjectOpen,
    openDirectory,
    projectButtonRefs,
    projects,
    projectsLoading,
    refreshActiveProjectState,
    refreshProjects,
    renameCurrentProject,
    renameProjectName,
    renameProjectOpen,
    selectProject,
    setDeleteProjectOpen,
    setNewProjectName,
    setNewProjectOpen,
    setRenameProjectName,
    setRenameProjectOpen,
    snapshot,
    snapshotAvailable,
    snapshotStale,
    freshnessStore,
  } = useWorkbenchProjects({ drawerOpen, notify, setBusyAction })

  const {
    activeProjectHasRunningTask,
    activeTask,
    activeTaskActuallyRunning,
    copyTaskLog,
    dismissedFailureTaskIds,
    pauseCurrentTask,
    recordProjectTask,
    removeProjectTask,
    setDismissedFailureTaskIds,
    setTaskLogOpen,
    taskLogOpen,
    tasks,
    watchTask,
  } = useWorkbenchTasks({ activeProjectId, notify, refreshProjects, setBusyAction })
  const builtinGenerationRun = useBuiltinGenerationRun({ projectId: activeProjectId })
  const builtinRunProgress = builtinGenerationRunProgress(builtinGenerationRun.status)
  const builtinGenerationActive = builtinRunProgress?.active === true

  const {
    activePipelineStageId,
    activeTaskStageId,
    generationObservation,
    pauseTaskAllowed,
    pauseTaskId,
    pipelineActuallyRunning,
    projectBusy,
    rawPipelinePhase,
  } = deriveActivePipelineState({
    snapshot,
    activeProject,
    activeTask,
    activeProjectHasRunningTask,
    activeTaskActuallyRunning,
    snapshotAvailable,
    snapshotStale,
  })
  const monitoredPipelineStageId = builtinGenerationActive ? "generation" : activePipelineStageId
  const monitoredPipelineActuallyRunning = pipelineActuallyRunning || builtinGenerationActive
  const monitoredProjectBusy = projectBusy || builtinGenerationActive

  const {
    getProjectStageTimings,
    removeProjectStageTimings,
    resetProjectStageTimings,
    stageTimingDisplay,
  } = useWorkbenchStageTimings({
    activeProjectId,
    activeTask,
    activeTaskActuallyRunning,
    activeTaskStageId,
    generationObservation,
    notify,
    projects,
    tasks,
  })

  const {
    authorize: authorizeCodex,
    checkStatus: checkCodexStatus,
    codexAuthorizing,
    codexChecking,
    codexStatus,
    connected: codexConnected,
    refreshRuntimeConfig: refreshCodexRuntimeConfig,
    runtimeConfig: codexRuntimeConfig,
    runtimeConfigLocked: codexRuntimeConfigLocked,
    runtimeConfigSaving: codexRuntimeConfigSaving,
    updateRuntimeConfig: updateCodexRuntimeConfig,
  } = useWorkbenchCodex({ activeProjectHasRunningTask: projectBusy, notify })

  const removeDeletedProjectState = React.useCallback((projectId: string) => {
    removeProjectTask(projectId)
    removeProjectStageTimings(projectId)
  }, [removeProjectStageTimings, removeProjectTask])

  React.useEffect(() => {
    void checkCodexStatus({ quiet: true })
    void refreshCodexRuntimeConfig()
  }, [checkCodexStatus, refreshCodexRuntimeConfig])

  React.useEffect(() => {
    setPendingAssetDialogOpen(false)
  }, [activeTask?.taskId])

  const { runTask } = useWorkbenchPipelineActions({
    activeProject,
    activeProjectId,
    activeTask,
    getProjectStageTimings,
    notify,
    projectBusy: monitoredProjectBusy,
    recordProjectTask,
    resetProjectStageTimings,
    setBusyAction,
    snapshot,
    watchTask,
  })
  const {
    activateStage: activatePipelineStage,
    clearValidationErrors,
    externalAssetWorkbookInputRef,
    onExternalWorkbookInputChange,
    openExternalWorkbookPicker: openExternalAssetWorkbookPicker,
    validationErrors: externalAssetWorkbookValidationErrors,
  } = useWorkbenchStageCardActions({
    activeProjectId, notify, projectBusy, refreshProject: refreshActiveProjectState,
    setBusyAction, runTask, setStudioOpen,
  })
  const {
    activeProjectIsIsolated,
    batchCounts,
    currentStageLabel,
    displayPipelineStages,
    pendingAssetCount,
    pendingAssetsReady,
    screenplaySource,
    showSummaryProgressPercent,
    showVisualSpecsCard,
    startTaskAction,
    startTaskAllowed,
    startTaskIntent,
    summary,
    summaryProgress,
    visualSpecsTask,
  } = derivePipelinePresentation({
    snapshot,
    activeProject,
    activeTask,
    builtinGenerationRun: builtinGenerationRun.status,
    pipelineActuallyRunning: monitoredPipelineActuallyRunning,
    activePipelineStageId: monitoredPipelineStageId,
    rawPipelinePhase,
    snapshotAvailable,
    snapshotStale,
  })
  const visibleTask = deriveVisibleWorkbenchTask({ snapshot, activeTask })

  React.useEffect(() => {
    if (!activeProjectId) return
    if (drawerOpen) return
    if (pendingAssetCount === 0) {
      promptedPendingStates.current.delete(activeProjectId)
      return
    }
    if (!pendingAssetsReady || monitoredProjectBusy || promptedPendingStates.current.has(activeProjectId)) return
    promptedPendingStates.current.add(activeProjectId)
    setPendingAssetDialogOpen(true)
  }, [activeProjectId, drawerOpen, pendingAssetCount, pendingAssetsReady, monitoredProjectBusy])

  const promptStudioClassName = cn("prompt-studio-stage fixed right-3 bottom-3 z-40 rounded-2xl border shadow-overlay", "top-10 left-12 sm:top-14 sm:left-56 lg:left-60", !drawerOpen && "pointer-events-none")

  return (
    <div className={cn("relative isolate flex h-dvh min-w-0 overflow-hidden text-foreground transition-colors duration-150", drawerOpen ? "bg-muted/70" : "bg-background")}>
      <section
        inert={drawerOpen}
        className={cn(
          "relative h-dvh min-w-0 flex-1 overflow-hidden bg-background",
          drawerOpen && "rounded-2xl shadow-panel",
        )}
      >
        <div className="flex h-full min-h-0 flex-col bg-muted/25">
          <WorkbenchStatusBar
            summary={summary}
            activeProjectId={activeProjectId}
            freshnessStore={freshnessStore}
            stageTimingDisplay={stageTimingDisplay}
            motionMode={motionMode}
            resolvedTheme={resolvedTheme}
            toggleMotion={toggleMotion}
            toggleTheme={toggleTheme}
          />

          <main className="min-h-0 min-w-0 flex-1 overflow-y-auto">
            <div className="mx-auto w-full max-w-6xl space-y-4 p-4 sm:p-5">
              <header className="relative flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <CodexStatusCard
                    checking={codexChecking}
                    connected={codexConnected}
                    message={codexStatus?.message}
                    authorizing={codexAuthorizing}
                    authorize={() => void authorizeCodex()}
                    check={() => void checkCodexStatus()}
                    notify={notify}
                    runtimeConfig={codexRuntimeConfig}
                    runtimeConfigLocked={codexRuntimeConfigLocked}
                    runtimeConfigSaving={codexRuntimeConfigSaving}
                    updateRuntimeConfig={(next) => void updateCodexRuntimeConfig(next)}
                  />
                  <div className="min-w-0">
                    <div className="mb-1 flex items-center gap-2 text-xs text-muted-foreground"><Activity className="size-3.5" />生产监听</div>
                    <h1 className="truncate text-2xl font-semibold tracking-tight">{activeProject?.displayName ?? "选择一个项目"}</h1>
                    <p className="mt-1 text-xs text-muted-foreground">当前项目独立使用目录、Cache、输出、队列与锁。</p>
                  </div>
                <WorkbenchProjectActions
                  adapter={galleryAdapter} notify={notify}
                  openDirectory={openDirectory}
                  projectId={activeProjectId} projectName={activeProject?.displayName ?? null}
                  projectsLoading={projectsLoading} refreshProjects={refreshProjects}
                />
              </header>

                <WorkbenchProjectPanel
                  studio={{
                    activeProject,
                  projectBusy: monitoredProjectBusy,
                  activeProjectId,
                  activeProjectIsIsolated,
                  busyAction,
                  createFromScreenplay: (file) => void createProjectFromScreenplay(file),
                  fileInputRef,
                  focusFromKey: focusProjectFromKey,
                  openCreate: () => setNewProjectOpen(true),
                  openDelete: () => setDeleteProjectOpen(true),
                  openRename: (name) => {
                    setRenameProjectName(name)
                    setRenameProjectOpen(true)
                  },
                  projectButtonRefs,
                  projects,
                  projectsLoading,
                  selectProject: (projectId) => void selectProject(projectId),
                  tasks,
                }}
              />

              <WorkbenchPipelineOverview
                studio={{
                  activeProjectAvailable: Boolean(activeProject),
                  projectBusy: monitoredProjectBusy,
                  pauseTaskAllowed,
                  activeProjectId,
                  pipelineActuallyRunning: monitoredPipelineActuallyRunning,
                  activePipelineStageId: monitoredPipelineStageId,
                  busyAction,
                  currentStageLabel,
                  displayPipelineStages,
                  pause: () => void pauseCurrentTask(pauseTaskId),
                  pendingAssetsReady,
                  screenplaySource,
                  showSummaryProgressPercent,
                  showVisualSpecsCard,
                  stageTimingDisplay,
                  start: () => {
                    if (startTaskAction) void runTask(startTaskAction)
                  },
                  startTaskAction,
                  startTaskAllowed,
                  startTaskIntent,
                  summaryProgress,
                  visualSpecsTask,
                  activateStage: activatePipelineStage,
                  registerExternalWorkbook: openExternalAssetWorkbookPicker,
                }}
              />
              <ExternalAssetWorkbookRegistrationControls
                inputRef={externalAssetWorkbookInputRef}
                onChange={onExternalWorkbookInputChange}
                validationErrors={externalAssetWorkbookValidationErrors}
                onValidationDialogOpenChange={(open) => { if (!open) clearValidationErrors() }}
              />

              <PendingAssetBanner
                count={pendingAssetCount}
                projectAvailable={Boolean(activeProject)}
                open={() => setPendingAssetDialogOpen(true)}
              />

              <AssetOverview assetCounts={snapshot?.assetCounts as JsonRecord | null | undefined} />

              <PromptStudioLauncher
                buttonRef={batchStudioButtonRef}
                drawerOpen={drawerOpen}
                activeProject={Boolean(activeProject)}
                pendingAssetCount={pendingAssetCount}
                snapshot={snapshot}
                batchCounts={batchCounts}
                toggle={() => void setStudioOpen(!drawerOpen, activeProject ? "batch" : "templates")}
              />

              <WorkbenchTaskActivity
                studio={{
                  activeTask: visibleTask,
                  copyLog: () => void copyTaskLog(),
                  dismissFailure: () => {
                    if (visibleTask) {
                      setDismissedFailureTaskIds((ids) => [...new Set([...ids, String(visibleTask.taskId)])])
                    }
                  },
                  failureDismissed: visibleTask
                    ? dismissedFailureTaskIds.includes(String(visibleTask.taskId))
                    : false,
                  open: taskLogOpen,
                  retryAllowed: Boolean(
                    visibleTask?.status === "failed"
                    && startTaskAction
                    && startTaskAllowed
                    && !monitoredProjectBusy
                    && !pendingAssetsReady
                  ),
                  retryBusy: Boolean(startTaskAction && busyAction === startTaskAction),
                  retryFailure: () => {
                    if (startTaskAction) void runTask(startTaskAction)
                  },
                  setOpen: setTaskLogOpen,
                }}
              />

              <div className="flex items-center gap-2 rounded-lg border border-info/25 bg-info/8 px-3 py-2 text-[11px] text-muted-foreground"><Database className="size-3.5 text-info" /><span>项目隔离已启用；切换项目不会混用 Cache、输出、队列或锁。</span></div>
            </div>
          </main>
        </div>
      </section>

      {drawerMounted && (
        <button
          type="button"
          className={cn(
            "group fixed inset-0 z-30 bg-black/10 text-foreground transition-opacity duration-150 ease-standard motion-reduce:transition-none focus-visible:outline-none",
            drawerOpen ? "opacity-100" : "pointer-events-none opacity-0",
          )}
          aria-label="返回主监听窗口"
          aria-hidden={!drawerOpen}
          tabIndex={-1}
          onClick={closeStudio}
        >
          <span className="absolute left-2 top-1/2 flex w-12 -translate-y-1/2 flex-col items-center gap-0.5 rounded-xl border bg-card/95 px-1 py-2 shadow-panel transition-transform group-hover:-translate-x-0.5 group-focus-visible:ring-2 group-focus-visible:ring-ring sm:left-3">
            <ChevronLeft className="size-4" />
            <span className="text-[9px] font-medium leading-tight">返回<br />监听</span>
          </span>
        </button>
      )}
      {drawerMounted && (
        <PromptStudioErrorBoundary
          className={promptStudioClassName}
          open={drawerOpen}
          onClose={closeStudio}
          resetKey={`${activeProjectId ?? "none"}:${drawerOpen ? "open" : "closed"}`}
        >
          <React.Suspense fallback={<PromptStudioLoadingStage className={promptStudioClassName} open={drawerOpen} />}>
            <LazyPromptStudioDrawer
              className={promptStudioClassName}
              open={drawerOpen}
              projectId={activeProject?.projectId ?? null}
              projectName={activeProject?.displayName ?? null}
              activeTask={visibleTask}
              tab={drawerTab}
              setTab={setDrawerTab}
              runTask={runTask}
              notify={notify}
              onClose={closeStudio}
            />
          </React.Suspense>
        </PromptStudioErrorBoundary>
      )}

      <PendingAssetDialog
        open={pendingAssetDialogOpen}
        onOpenChange={setPendingAssetDialogOpen}
        projectId={activeProjectId}
        projectBusy={projectBusy}
        onCommitted={refreshActiveProjectState}
        notify={notify}
      />
      <WorkbenchProjectDialogs
        studio={{
          busyAction,
          create: {
            open: newProjectOpen,
            name: newProjectName,
            setOpen: setNewProjectOpen,
            setName: setNewProjectName,
            submit: () => void createProject(),
          },
          rename: {
            open: renameProjectOpen,
            name: renameProjectName,
            setOpen: setRenameProjectOpen,
            setName: setRenameProjectName,
            submit: () => void renameCurrentProject(),
          },
          remove: {
            open: deleteProjectOpen,
            projectName: activeProject?.displayName ?? "",
            projectIsIsolated: activeProjectIsIsolated,
            projectHasRunningTask: projectBusy,
            setOpen: setDeleteProjectOpen,
            submit: () => void deleteCurrentProject({
              onDeleted: removeDeletedProjectState,
            }),
          },
        }}
      />

      <WorkbenchToast toast={toast} close={() => setToast(null)} />
    </div>
  )
}
