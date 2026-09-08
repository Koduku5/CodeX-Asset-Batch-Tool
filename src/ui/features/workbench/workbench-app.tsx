import * as React from "react"
import { Images, ListChecks } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { JsonRecord } from "@/lib/app-types"
import { cn } from "@/lib/utils"
import { useBuiltinGenerationRun } from "@/features/generation/progress/use-builtin-generation-run"
import { PendingAssetDialog } from "@/features/pending-assets/pending-asset-dialog"
import { ExternalAssetWorkbookRegistrationControls } from "@/features/workbench/external-asset-workbook-registration"
import { galleryAdapter, workspaceAdapter } from "@/features/workbench/workbench-adapters"
import { useWorkbenchAssetCompletion } from "@/features/workbench/use-workbench-asset-completion"
import { useWorkbenchCodex } from "@/features/workbench/use-workbench-codex"
import { useWorkbenchPipelineActions } from "@/features/workbench/use-workbench-pipeline-actions"
import { useWorkbenchProjects } from "@/features/workbench/use-workbench-projects"
import { upstreamPipelineActionIsDisabled } from "@/features/workbench/upstream-pipeline-gate.mjs"
import { useWorkbenchShell, WorkbenchToast } from "@/features/workbench/workbench-shell"
import { useWorkbenchStageCardActions } from "@/features/workbench/use-workbench-stage-card-actions"
import { useWorkbenchStageTimings } from "@/features/workbench/use-workbench-stage-timings"
import { useWorkbenchTasks } from "@/features/workbench/use-workbench-tasks"
import { WorkbenchAssetDashboard } from "@/features/workbench/workbench-asset-dashboard"
import { AssetImportanceProvider } from "@/features/workbench/asset-importance-panel"
import { ProductionWorkbench } from "@/features/workbench/production-workbench"
import { useProductionPipelineStatus } from "./use-production-pipeline-status"
import { productionPipelineStages, stageOpensProductionWorkbench } from "./production-pipeline-presentation.mjs"
import { WorkbenchCommandInspector } from "@/features/workbench/workbench-command-inspector"
import { WorkbenchCommandSidebar } from "@/features/workbench/workbench-command-sidebar"
import { WorkbenchDestinationSurfaces } from "@/features/workbench/workbench-destination-surfaces"
import { WorkbenchGenerationDock } from "@/features/workbench/workbench-generation-dock"
import { WorkbenchImportFocus } from "@/features/workbench/workbench-import-focus"
import { externalAssetWorkbookEntryIsEnabled } from "@/features/workbench/workbench-import-focus-gate.mjs"
import { WorkbenchMonitorBackground } from "@/features/workbench/workbench-monitor-background"
import { useWorkbenchNavigation } from "@/features/workbench/use-workbench-navigation"
import { WorkbenchMotion } from "@/features/workbench/workbench-motion"
import { WorkbenchPipelineOverview } from "@/features/workbench/workbench-pipeline-overview"
import { WorkbenchProjectHeading } from "@/features/workbench/workbench-primitives"
import { WorkbenchProjectDialogs } from "@/features/workbench/workbench-project-dialogs"
import { useMultiSeasonProjects } from "@/features/workbench/use-multi-season-projects"
import { MultiSeasonProjectDialogs, MultiSeasonOverview } from "@/features/workbench/multi-season-project-dialogs"
import { PendingAssetBanner } from "@/features/workbench/pending-asset-banner"
import { WorkbenchRuntimeControls } from "@/features/workbench/workbench-runtime-controls"
import { ScreenplayPipelinePanel } from "@/features/workbench/screenplay-pipeline-panel"
import { useWorkbenchQuickImports } from "@/features/workbench/use-workbench-quick-imports"
import { useWorkbenchScreenplayRuntime } from "@/features/workbench/use-workbench-screenplay-runtime"
import { deriveActivePipelineState, derivePipelinePresentation, deriveVisibleWorkbenchTask } from "@/features/workbench/workbench-view-model"
import { builtinGenerationRunProgress } from "@/services/task-progress.mjs"
export default function App() {
  const {
    closeStudio, drawerMounted, drawerOpen, drawerTab,
    motionMode, notify, reducedMotion, setDrawerTab,
    setStudioOpen, setToast, toast, toggleMotion,
  } = useWorkbenchShell()
  const [pendingAssetDialogOpen, setPendingAssetDialogOpen] = React.useState(false)
  const [queueWorkbenchOpen, setQueueWorkbenchOpen] = React.useState(false)
  const queueWorkbenchTrigger = React.useRef<HTMLButtonElement>(null)
  const [busyAction, setBusyAction] = React.useState<string | null>(null)
  const [inspectorOpen, setInspectorOpen] = React.useState(false)
  const promptedPendingStates = React.useRef(new Set<string>())

  const {
    activeProject, activeProjectId, createProject, createProjectFromScreenplay,
    deleteCurrentProject, deleteProjectOpen, deletionProject, fileInputRef, focusProjectFromKey,
    newProjectName, newProjectOpen, openDirectory, projectButtonRefs, openProjectRename,
    projects, projectsLoading, readProjectSelectionIntent, refreshActiveProjectState,
    refreshProjects, renameCurrentProject, renameProjectName, renameProjectOpen,
    selectProject, setDeleteProjectOpen, setNewProjectName, setNewProjectOpen,
    setRenameProjectName, setRenameProjectOpen, snapshot, snapshotAvailable, snapshotStale,
  } = useWorkbenchProjects({ drawerOpen, notify, setBusyAction })
  const {
    activeProjectHasRunningTask, activeTask, activeTaskActuallyRunning, copyTaskLog,
    dismissedFailureTaskIds, pauseCurrentTask, recordProjectTask, removeProjectTask,
    setDismissedFailureTaskIds, tasks, watchTask,
  } = useWorkbenchTasks({ activeProjectId, notify, refreshProjects, setBusyAction })
  const builtinGenerationRun = useBuiltinGenerationRun({ projectId: activeProjectId })
  const builtinRunProgress = builtinGenerationRunProgress(builtinGenerationRun.status)
  const builtinGenerationActive = builtinRunProgress?.active === true

  const {
    activePipelineStageId, activeTaskStageId, generationObservation, pauseTaskAllowed,
    pauseTaskId, pipelineActuallyRunning, projectBusy, rawPipelinePhase,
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
    getProjectStageTimings, removeProjectStageTimings, resetProjectStageTimings, stageTimingDisplay,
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
    authorize: authorizeCodex, checkStatus: checkCodexStatus,
    codexAuthorizing, codexChecking, codexStatus, connected: codexConnected, openCodexDesktop,
    refreshRuntimeConfig: refreshCodexRuntimeConfig, runtimeConfig: codexRuntimeConfig,
    runtimeConfigLocked: codexRuntimeConfigLocked, runtimeConfigSaving: codexRuntimeConfigSaving,
    updateRuntimeConfig: updateCodexRuntimeConfig,
  } = useWorkbenchCodex({ activeProjectHasRunningTask: projectBusy, notify })

  React.useEffect(() => {
    void checkCodexStatus({ quiet: true })
    void refreshCodexRuntimeConfig()
  }, [checkCodexStatus, refreshCodexRuntimeConfig])

  React.useEffect(() => {
    setPendingAssetDialogOpen(false)
  }, [activeTask?.taskId])
  React.useEffect(() => { setQueueWorkbenchOpen(false) }, [activeProjectId])

  const {
    destination, setDestination, generationDockOpen, setGenerationDockOpen,
    destinationButtonRefs, galleryReturnFocusRef, closePromptStudio, openDestination,
  } = useWorkbenchNavigation({ activeProjectId, closeStudio, setStudioOpen })

  const removeDeletedProjectState = React.useCallback((projectId: string) => {
    removeProjectTask(projectId)
    removeProjectStageTimings(projectId)
  }, [removeProjectStageTimings, removeProjectTask])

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
  const screenplayState = (snapshot?.screenplay as JsonRecord | undefined)?.state
  const externalAssetWorkbookEntryEnabled = externalAssetWorkbookEntryIsEnabled({
    projectAvailable: Boolean(activeProject),
    snapshotAvailable,
    snapshotStale,
    screenplayState: typeof screenplayState === "string" ? screenplayState : null,
  })
  const {
    activateStage: activatePipelineStage,
    clearValidationErrors,
    externalAssetWorkbookInputRef,
    onExternalWorkbookInputChange,
    openExternalWorkbookPicker: openExternalAssetWorkbookPicker,
    validationErrors: externalAssetWorkbookValidationErrors,
  } = useWorkbenchStageCardActions({
    activeProjectId,
    externalAssetWorkbookEntryEnabled,
    readProjectSelectionIntent,
    notify,
    projectBusy,
    refreshProject: refreshActiveProjectState,
    setBusyAction,
    runTask,
    openGenerationDock: () => setGenerationDockOpen(true),
    openProductionWorkbench: () => setQueueWorkbenchOpen(true),
  })
  const {
    activeProjectIsIsolated,
    currentStageLabel,
    displayPipelineStages: observedPipelineStages,
    pendingAssetCount,
    pendingAssetsReady,
    screenplaySource,
    showSummaryProgressPercent,
    showVisualSpecsCard,
    startTaskAction,
    startTaskAllowed,
    startTaskIntent,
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
  const productionStatus = useProductionPipelineStatus(activeProjectId, queueWorkbenchOpen)
  const displayPipelineStages = productionPipelineStages(observedPipelineStages, productionStatus.data, productionStatus)
  const visibleTask = deriveVisibleWorkbenchTask({ snapshot, activeTask })
  const assetCompletion = useWorkbenchAssetCompletion({
    adapter: galleryAdapter,
    projectId: activeProjectId,
    snapshot: snapshot as JsonRecord | null,
  })
  const screenplayRuntime = useWorkbenchScreenplayRuntime({
    activeProjectId,
    activeTask,
    builtinGenerationRun: builtinGenerationRun.status,
    snapshot: snapshot as JsonRecord | null,
    activateFallbackStage: activatePipelineStage,
  })
  const assetCompletionStatus = assetCompletion.status === "error"
    ? "error"
    : activeProjectId && assetCompletion.resolvedProjectId !== activeProjectId
      ? "loading"
      : assetCompletion.status

  React.useEffect(() => {
    if (!activeProjectId || drawerOpen) return
    if (pendingAssetCount === 0) {
      promptedPendingStates.current.delete(activeProjectId)
      return
    }
    if (!pendingAssetsReady || monitoredProjectBusy || promptedPendingStates.current.has(activeProjectId)) return
    promptedPendingStates.current.add(activeProjectId)
    setPendingAssetDialogOpen(true)
  }, [activeProjectId, drawerOpen, monitoredProjectBusy, pendingAssetCount, pendingAssetsReady])

  const multi = useMultiSeasonProjects({ activeProjectId, projects, projectBusy: monitoredProjectBusy,
    refreshProjects, selectProject, openDestination, notify })
  const parentSelected = Boolean(multi.selectedGroupId && multi.activeGroup)
  const showWorkspace = !parentSelected && !multi.pending
  const deleteTarget = parentSelected ? multi.activeGroup!.name
    : multi.activeSeason ? `${multi.activeGroup!.name} / 第 ${multi.activeSeason.seasonNumber} 季` : activeProject?.displayName ?? ''

  const galleryOpen = destination === "gallery" || destination === "trash"
  const quickImports = useWorkbenchQuickImports({
    activeProjectId, destinationButtonRefs, openDestination, setDestination, setGenerationDockOpen,
    setStudioOpen,
  })
  React.useEffect(() => {
    if (drawerOpen && destination !== "prompt") {
      setDestination("prompt")
      return
    }
    if (!drawerOpen && destination === "prompt") setDestination("monitor")
  }, [destination, drawerOpen])

  const promptStudioClassName = cn(
    "prompt-studio-stage command-destination-surface relative z-10 h-full min-h-0 flex-1 rounded-none border-0 bg-background shadow-none",
    !drawerOpen && "pointer-events-none",
  )

  return (
    <AssetImportanceProvider projectId={activeProjectId} busy={projectBusy}>
    <WorkbenchMotion reduced={reducedMotion}>
      <div className="command-root">
        {quickImports.inputElements}
        <section className="command-shell">
          <WorkbenchCommandSidebar
            activeProjectId={activeProjectId}
            multi={multi}
            deleteDisabled={(!parentSelected && !activeProject) || multi.deleteBlocked || multi.mutationBlocked || Boolean(busyAction)}
            destination={destination}
            destinationButtonRefs={destinationButtonRefs}
            fileInputRef={fileInputRef}
            onCreate={() => setNewProjectOpen(true)}
            onDelete={(projectId) => setDeleteProjectOpen(true, projectId)}
            onImportScreenplay={(file) => void createProjectFromScreenplay(file).then((id) => { if (id) void multi.navigate(id) })}
            onDirectory={(projectId, kind) => {
              void multi.navigate(projectId).then((selected) => { if (selected) return workspaceAdapter.openProjectDirectory({ projectId, kind }) })
                .catch((error: Error) => notify(error.message, 'warning'))
            }}
            onRename={openProjectRename}
            projects={projects}
            projectsLoading={projectsLoading}
            renameDisabled={(!parentSelected && !activeProject) || (!parentSelected && monitoredProjectBusy) || multi.mutationBlocked || Boolean(busyAction) || Boolean(multi.activeGroup?.deleting)}
            navigate={(projectId, next) => void multi.navigate(projectId, next)}
          />

          {parentSelected && !multi.pending && <MultiSeasonOverview group={multi.activeGroup!} projects={projects} add={multi.add} navigate={(id) => void multi.navigate(id)} />}
          {multi.pending && <main className="command-main" role="status">正在切换工作区…</main>}
          {showWorkspace && destination === "monitor" && <div className="command-monitor-workspace">
          <WorkbenchMonitorBackground motionLevel={motionMode} reduced={reducedMotion} />
          <main className="command-main">
            <div className="command-main-inner">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <WorkbenchProjectHeading projectName={multi.title} />
              </div>

              <ScreenplayPipelinePanel
                ref={screenplayRuntime.pipelineRef}
                projectId={activeProjectId}
                screenplayAvailable={screenplayRuntime.available}
                stages={displayPipelineStages}
                notify={notify}
                onProjectRefresh={refreshActiveProjectState}
                onTaskControlChange={screenplayRuntime.setTaskControl}
                onProgressChange={screenplayRuntime.setProgress}
                onOpenProductionWorkbench={() => setQueueWorkbenchOpen(true)}
                headless
              />

              <WorkbenchAssetDashboard
                assetCompletion={assetCompletion.value}
                assetStatus={assetCompletionStatus}
                batch={screenplayRuntime.displayedBatch}
                projectId={activeProjectId}
                reducedMotion={reducedMotion}
                actions={<>
                  <Button ref={queueWorkbenchTrigger} variant="ghost" className="command-asset-workspace-action" disabled={!activeProjectId} onClick={() => setQueueWorkbenchOpen(true)}><ListChecks /><span>出图队列检查编辑</span></Button>
                  <Button ref={(node) => { if (node) destinationButtonRefs.current.set("gallery", node); else destinationButtonRefs.current.delete("gallery") }} variant="ghost" className="command-asset-workspace-action" disabled={!activeProjectId} onClick={() => openDestination("gallery")}><Images /><span>图库</span></Button>
                </>}
              />

              <PendingAssetBanner
                count={pendingAssetCount}
                projectAvailable={Boolean(activeProject)}
                open={() => setPendingAssetDialogOpen(true)}
              />

              <WorkbenchPipelineOverview
                studio={{
                  activeProjectAvailable: Boolean(activeProject),
                  projectBusy: monitoredProjectBusy || Boolean(
                    screenplayRuntime.taskControl?.busy
                    || screenplayRuntime.taskControl?.running
                    || screenplayRuntime.taskControl?.intent === "recover"
                  ),
                  pauseTaskAllowed,
                  activeProjectId,
                  pipelineActuallyRunning: monitoredPipelineActuallyRunning,
                  activePipelineStageId: monitoredPipelineStageId,
                  busyAction,
                  currentStageLabel,
                  displayPipelineStages,
                  cancel: screenplayRuntime.controlsActive
                    ? () => void screenplayRuntime.pipelineRef.current?.cancel()
                    : undefined,
                  pause: () => {
                    if (screenplayRuntime.controlsActive) {
                      void screenplayRuntime.pipelineRef.current?.pause()
                      return
                    }
                    void pauseCurrentTask(pauseTaskId)
                  },
                  pendingAssetsReady,
                  screenplaySource,
                  showSummaryProgressPercent,
                  showVisualSpecsCard,
                  stageTimingDisplay,
                  start: () => {
                    if (screenplayRuntime.controlsActive) {
                      void screenplayRuntime.pipelineRef.current?.startOrContinue()
                      return
                    }
                    if (startTaskAction) void runTask(startTaskAction)
                  },
                  startTaskAction,
                  startTaskAllowed,
                  startTaskIntent,
                  summaryProgress,
                  visualSpecsTask,
                  screenplayTaskControl: screenplayRuntime.controlsActive ? screenplayRuntime.taskControl ?? undefined : undefined,
                  idleEntry: productionStatus.data?.assets.length ? {
                    label: productionStatus.data.production?.lock?.state === "published" ? "配置出图" : "出图队列检查编辑",
                    activate: () => {
                      if (productionStatus.data?.production?.lock?.state === "published") setGenerationDockOpen(true)
                      else setQueueWorkbenchOpen(true)
                    },
                  } : undefined,
                  activateStage: (stage: JsonRecord) => {
                    if (stageOpensProductionWorkbench(stage)) setQueueWorkbenchOpen(true)
                    else screenplayRuntime.activateStage(stage)
                  },
                }}
              />

              <WorkbenchImportFocus
                externalAssetWorkbookEntryEnabled={externalAssetWorkbookEntryEnabled}
                projectAvailable={Boolean(activeProject)}
                onExternalWorkbook={openExternalAssetWorkbookPicker}
                onPreset={quickImports.openPresetImportPicker}
                onImage={quickImports.openImageImportPicker}
              />
            </div>
          </main>

          <WorkbenchGenerationDock
            activeTask={visibleTask} disabled={!activeProject} inspectorOpen={inspectorOpen} notify={notify}
            onOpenChange={setGenerationDockOpen} open={generationDockOpen} projectId={activeProjectId} runTask={runTask}
            reduced={reducedMotion}
            runtimeControls={(
              <WorkbenchRuntimeControls
                className="generation-dock-runtime"
                connected={codexConnected}
                locked={codexRuntimeConfigLocked}
                runtimeConfig={codexRuntimeConfig}
                saving={codexRuntimeConfigSaving}
                updateRuntimeConfig={(next) => void updateCodexRuntimeConfig(next)}
              />
            )}
          />

          <WorkbenchCommandInspector
            activeTask={visibleTask}
            authorize={() => void authorizeCodex()}
            authorizing={codexAuthorizing}
            check={() => void checkCodexStatus()}
            checking={codexChecking}
            connected={codexConnected}
            copyLog={() => void copyTaskLog()}
            dismissFailure={() => {
              if (visibleTask) setDismissedFailureTaskIds((ids) => [...new Set([...ids, String(visibleTask.taskId)])])
            }}
            failureDismissed={visibleTask ? dismissedFailureTaskIds.includes(String(visibleTask.taskId)) : false}
            message={codexStatus?.message} notify={notify} openCodexDesktop={() => void openCodexDesktop()}
            state={typeof codexStatus?.state === "string" ? codexStatus.state : undefined}
            motionMode={motionMode}
            onOpenChange={setInspectorOpen}
            open={inspectorOpen}
            retryAllowed={Boolean(
              visibleTask?.status === "failed"
              && startTaskAction
              && !upstreamPipelineActionIsDisabled(startTaskAction)
              && startTaskAllowed
              && !monitoredProjectBusy
              && !pendingAssetsReady
            )}
            retryBusy={Boolean(startTaskAction && busyAction === startTaskAction)}
            retryFailure={() => {
              if (startTaskAction) void runTask(startTaskAction)
            }}
            toggleMotion={toggleMotion}
          />
          </div>}

        {showWorkspace && <WorkbenchDestinationSurfaces
          key={activeProjectId}
          activeProjectId={activeProjectId}
          activeProjectName={multi.title || null}
          seriesEnabled={Boolean(multi.activeSeason)}
          projectBusy={monitoredProjectBusy}
          destination={destination}
          drawerMounted={drawerMounted}
          drawerOpen={drawerOpen}
          drawerTab={drawerTab}
          galleryOpen={galleryOpen}
          galleryReturnFocusRef={galleryReturnFocusRef}
          notify={notify}
          onGalleryStateChange={assetCompletion.adoptGalleryState} onGalleryStateInvalidated={assetCompletion.refresh}
          onPromptClose={closePromptStudio}
          promptStudioClassName={promptStudioClassName}
          setDestination={setDestination}
          setDrawerTab={setDrawerTab}
          presetImportRequest={quickImports.presetImportRequest}
          onPresetImportRequestHandled={quickImports.onPresetImportRequestHandled}
          imageImportRequest={quickImports.imageImportRequest}
          onImageImportRequestHandled={quickImports.onImageImportRequestHandled}
        />}
        </section>

        <ExternalAssetWorkbookRegistrationControls
          inputRef={externalAssetWorkbookInputRef}
          onChange={onExternalWorkbookInputChange}
          validationErrors={externalAssetWorkbookValidationErrors}
          onValidationDialogOpenChange={(open) => { if (!open) clearValidationErrors() }}
        />
        <PendingAssetDialog
          open={showWorkspace && pendingAssetDialogOpen}
          onOpenChange={setPendingAssetDialogOpen}
          projectId={activeProjectId}
          projectBusy={projectBusy}
          onCommitted={() => {
            void refreshActiveProjectState()
            void assetCompletion.refresh()
          }}
          notify={notify}
        />
        <ProductionWorkbench projectId={activeProjectId} projectName={multi.title || null} open={showWorkspace && queueWorkbenchOpen} onOpenChange={setQueueWorkbenchOpen} returnFocusRef={queueWorkbenchTrigger} onPublished={() => { void refreshActiveProjectState().then(() => screenplayRuntime.pipelineRef.current?.refreshStatus()) }} />
        <WorkbenchProjectDialogs
          studio={{
            busyAction,
            create: {
              open: newProjectOpen,
              name: newProjectName,
              setOpen: setNewProjectOpen,
              setName: setNewProjectName,
              submit: () => void createProject().then((id) => { if (id) void multi.navigate(id) }),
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
              projectName: deletionProject?.projectId === activeProjectId ? deleteTarget : deletionProject?.displayName ?? '',
              projectIsIsolated: deletionProject?.storageMode === 'isolated-project',
              projectHasRunningTask: deletionProject?.projectId === activeProjectId ? projectBusy : Boolean(deletionProject && ['running', 'queued', 'pausing', 'recovering', 'unknown'].includes(String(deletionProject.statusSummary.state))),
              setOpen: setDeleteProjectOpen,
              submit: () => void deleteCurrentProject({ onDeleted: removeDeletedProjectState }),
            },
          }}
        />
        <MultiSeasonProjectDialogs dialog={multi.dialog} setDialog={multi.setDialog} dialogTrigger={multi.dialogTrigger} groups={multi.groups} projects={projects}
          busy={multi.busy} submitted={multi.submitted} error={multi.dialogError} submit={multi.submit} />
        <WorkbenchToast toast={toast} close={() => setToast(null)} />
      </div>
    </WorkbenchMotion>
    </AssetImportanceProvider>
  )
}
