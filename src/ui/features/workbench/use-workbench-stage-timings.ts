import * as React from "react"

import {
  checkpointStageTimingModel,
  materializeProjectStageTimings,
  reconcileStageTimingModel,
} from "@/services/stage-timing-model.mjs"
import { createStageTimingSaveCoordinator } from "@/services/stage-timing-persistence.mjs"
import { createStageTimingClock } from "@/services/stage-timing-clock.mjs"
import {
  controlAdapter,
  workspaceAdapter,
} from "@/features/workbench/workbench-adapters"
import { TASK_STAGE_BY_ACTION } from "@/features/workbench/workbench-constants"
import { safeMessage } from "@/features/workbench/workbench-utils"
import {
  type JsonRecord,
  type ProjectCard,
  type ToastState,
} from "@/features/workbench/workbench-types"

type StageTimings = Record<string, number>
type StageElapsedSeconds = Record<string, StageTimings>
type ActiveStageTiming = {
  projectId: string
  taskId: string
  stageId: string
  startedAtMs: number
  baseElapsedSeconds: number
}
type ActiveStageTimings = Record<string, ActiveStageTiming>
type StageObservation = { taskId: string; stageId: string }
type GenerationObservation = { sessionId: string; stageId: string; startedAt: string | null }
type Notify = (message: string, tone?: ToastState["tone"]) => void
type ProjectStageTimingDisplay = {
  activeStageElapsedSeconds: number | null
  projectElapsedSeconds: number | undefined
  stageElapsedSeconds: StageTimings
}
export type StageTimingDisplay = {
  getSnapshot: () => number
  isDynamic: (projectId: string | null) => boolean
  materialize: (projectId: string | null, activeStageId: string | null | undefined, nowMs: number) => ProjectStageTimingDisplay
  subscribe: (listener: () => void) => () => void
}

type WorkbenchStageTimingOptions = {
  activeProjectId: string | null
  activeTask: JsonRecord | null
  activeTaskActuallyRunning: boolean
  activeTaskStageId: string | null | undefined
  generationObservation: GenerationObservation | null
  notify: Notify
  projects: ProjectCard[]
  tasks: Record<string, JsonRecord>
}

const CHECKPOINT_INTERVAL_MS = 15_000
const BACKGROUND_SNAPSHOT_INTERVAL_MS = 1_500
const LOAD_RETRY_INTERVAL_MS = 5_000

const timestampMs = (value: unknown) => {
  const parsed = Date.parse(String(value ?? ""))
  return Number.isFinite(parsed) ? parsed : null
}

const taskActuallyRunning = (task: JsonRecord | null | undefined) => (
  ["running", "pausing"].includes(String(task?.status)) && timestampMs(task?.startedAt) !== null
)

const taskHasDynamicStage = (task: JsonRecord) => (
  task.action === "run-full-pipeline" || task.action === "build-scoped-workbook"
)

const taskStageFromSnapshot = (task: JsonRecord, snapshot: JsonRecord) => {
  if (taskHasDynamicStage(task)) {
    const phase = String(snapshot?.pipeline?.phase ?? "")
    return phase === "waiting-generation" || phase === "complete" ? "excel" : phase || null
  }
  return TASK_STAGE_BY_ACTION[String(task.action)] ?? null
}

export function useProjectStageTimingDisplay(
  stageTimingDisplay: StageTimingDisplay,
  projectId: string | null,
  activeStageId?: string | null,
) {
  const dynamic = stageTimingDisplay.isDynamic(projectId)
  const subscribe = React.useCallback((listener: () => void) => (
    dynamic ? stageTimingDisplay.subscribe(listener) : () => {}
  ), [dynamic, stageTimingDisplay])
  const getSnapshot = React.useCallback(
    () => dynamic ? stageTimingDisplay.getSnapshot() : 0,
    [dynamic, stageTimingDisplay],
  )
  const nowMs = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  return stageTimingDisplay.materialize(projectId, activeStageId, nowMs)
}

export function useWorkbenchStageTimings({
  activeProjectId,
  activeTask,
  activeTaskActuallyRunning,
  activeTaskStageId,
  generationObservation,
  notify,
  projects,
  tasks,
}: WorkbenchStageTimingOptions) {
  const [clock] = React.useState(() => createStageTimingClock())
  const [stageElapsedSeconds, setStageElapsedSeconds] = React.useState<StageElapsedSeconds>({})
  const [backgroundStages, setBackgroundStages] = React.useState<Record<string, StageObservation>>({})
  const [loadRetryVersion, setLoadRetryVersion] = React.useState(0)
  const stageElapsedRef = React.useRef<StageElapsedSeconds>({})
  const activeStageTimingsRef = React.useRef<ActiveStageTimings>({})
  const loadedProjectIds = React.useRef(new Set<string>())
  const loadPromises = React.useRef(new Map<string, Promise<StageTimings>>())
  const loadRetryAfter = React.useRef(new Map<string, number>())
  const loadRetryTimers = React.useRef(new Map<string, number>())
  const loadWarningProjectIds = React.useRef(new Set<string>())
  const saveWarningProjectIds = React.useRef(new Set<string>())
  const firstObservedAt = React.useRef(new Map<string, number>())
  const knownStages = React.useRef(new Map<string, StageObservation>())
  const notifyRef = React.useRef(notify)

  notifyRef.current = notify

  const saveCoordinatorRef = React.useRef<ReturnType<typeof createStageTimingSaveCoordinator> | null>(null)
  if (!saveCoordinatorRef.current) {
    saveCoordinatorRef.current = createStageTimingSaveCoordinator({
      adapter: controlAdapter,
      onSaved(projectId: string) {
        saveWarningProjectIds.current.delete(projectId)
      },
      onError(projectId: string, error: unknown) {
        if (saveWarningProjectIds.current.has(projectId)) return
        saveWarningProjectIds.current.add(projectId)
        notifyRef.current(safeMessage(error, "阶段用时保存失败"), "warning")
      },
    })
  }

  const commitStages = React.useCallback((next: StageElapsedSeconds) => {
    if (next === stageElapsedRef.current) return
    stageElapsedRef.current = next
    setStageElapsedSeconds(next)
  }, [])

  const loadStageTimings = React.useCallback((projectId: string) => {
    const existing = loadPromises.current.get(projectId)
    if (existing) return existing
    const current = controlAdapter.getStageTimings({ projectId }).then((result) => {
      const stages = { ...result.stages }
      loadedProjectIds.current.add(projectId)
      loadRetryAfter.current.delete(projectId)
      const retryTimer = loadRetryTimers.current.get(projectId)
      if (retryTimer !== undefined) window.clearTimeout(retryTimer)
      loadRetryTimers.current.delete(projectId)
      loadWarningProjectIds.current.delete(projectId)
      saveCoordinatorRef.current?.seed(projectId, stages)
      commitStages({ ...stageElapsedRef.current, [projectId]: stages })
      return stages
    }).finally(() => {
      if (loadPromises.current.get(projectId) === current) loadPromises.current.delete(projectId)
    })
    loadPromises.current.set(projectId, current)
    return current
  }, [commitStages])

  const getProjectStageTimings = React.useCallback((projectId: string) => (
    loadedProjectIds.current.has(projectId)
      ? Promise.resolve(stageElapsedRef.current[projectId] ?? {})
      : loadStageTimings(projectId)
  ), [loadStageTimings])

  const resetProjectStageTimings = React.useCallback((projectId: string) => {
    const nextSegments = { ...activeStageTimingsRef.current }
    delete nextSegments[projectId]
    activeStageTimingsRef.current = nextSegments
    commitStages({ ...stageElapsedRef.current, [projectId]: {} })
  }, [commitStages])

  const removeProjectStageTimings = React.useCallback((projectId: string) => {
    loadedProjectIds.current.delete(projectId)
    loadPromises.current.delete(projectId)
    loadRetryAfter.current.delete(projectId)
    const retryTimer = loadRetryTimers.current.get(projectId)
    if (retryTimer !== undefined) window.clearTimeout(retryTimer)
    loadRetryTimers.current.delete(projectId)
    loadWarningProjectIds.current.delete(projectId)
    saveWarningProjectIds.current.delete(projectId)
    saveCoordinatorRef.current?.remove(projectId)
    knownStages.current.delete(projectId)
    const nextSegments = { ...activeStageTimingsRef.current }
    delete nextSegments[projectId]
    activeStageTimingsRef.current = nextSegments
    const nextStages = { ...stageElapsedRef.current }
    delete nextStages[projectId]
    commitStages(nextStages)
  }, [commitStages])

  const runningTaskEntries = Object.entries(tasks).filter(([, task]) => taskActuallyRunning(task))
  const runningTaskKey = runningTaskEntries
    .map(([projectId, task]) => `${projectId}:${String(task.taskId)}`)
    .sort()
    .join("|")
  const generationObservations = new Map<string, GenerationObservation>(projects
    .filter((project) => project.statusSummary?.state === "active" && project.statusSummary?.phase)
    .map((project) => [project.projectId, {
      sessionId: `snapshot:${project.statusSummary!.phase}`,
      stageId: String(project.statusSummary!.phase),
      startedAt: null,
    }]))
  if (activeProjectId && generationObservation) generationObservations.set(activeProjectId, generationObservation)
  const generationObservationEntries = [...generationObservations.entries()]
  const generationObservationKey = generationObservationEntries
    .map(([projectId, observation]) => `${projectId}:${observation.sessionId}:${observation.stageId}`)
    .sort()
    .join("|")
  const activeExecutionKey = [runningTaskKey, generationObservationKey].filter(Boolean).join("|")

  React.useEffect(() => {
    const projectIds = new Set(runningTaskEntries.map(([projectId]) => projectId))
    generationObservationEntries.forEach(([projectId]) => projectIds.add(projectId))
    if (activeProjectId) projectIds.add(activeProjectId)
    for (const projectId of projectIds) {
      if (loadedProjectIds.current.has(projectId) || loadPromises.current.has(projectId)) continue
      if ((loadRetryAfter.current.get(projectId) ?? 0) > Date.now()) continue
      void loadStageTimings(projectId).catch((error) => {
        loadRetryAfter.current.set(projectId, Date.now() + LOAD_RETRY_INTERVAL_MS)
        if (!loadRetryTimers.current.has(projectId)) {
          const timer = window.setTimeout(() => {
            loadRetryTimers.current.delete(projectId)
            setLoadRetryVersion((version) => version + 1)
          }, LOAD_RETRY_INTERVAL_MS)
          loadRetryTimers.current.set(projectId, timer)
        }
        if (!loadWarningProjectIds.current.has(projectId)) {
          loadWarningProjectIds.current.add(projectId)
          notifyRef.current(safeMessage(error, "阶段用时读取失败"), "warning")
        }
      })
    }
  }, [activeProjectId, generationObservationKey, loadRetryVersion, loadStageTimings, runningTaskKey])

  const backgroundTaskEntries = runningTaskEntries.filter(([projectId, task]) => (
    projectId !== activeProjectId && taskHasDynamicStage(task)
  ))
  const backgroundTaskKey = backgroundTaskEntries
    .map(([projectId, task]) => `${projectId}:${String(task.taskId)}:${String(task.action)}`)
    .sort()
    .join("|")

  React.useEffect(() => {
    let cancelled = false
    let timer = 0
    const selected = [...backgroundTaskEntries]
    const selectedProjects = new Set(selected.map(([projectId]) => projectId))

    setBackgroundStages((current) => {
      const next = Object.fromEntries(
        Object.entries(current).filter(([projectId]) => selectedProjects.has(projectId)),
      )
      return Object.keys(next).length === Object.keys(current).length ? current : next
    })

    const poll = async () => {
      const results = await Promise.allSettled(selected.map(async ([projectId, task]) => {
        const result = await workspaceAdapter.getSnapshot({ projectId })
        return { projectId, task, stageId: taskStageFromSnapshot(task, result.snapshot) }
      }))
      if (cancelled) return
      setBackgroundStages((current) => {
        const next = { ...current }
        let changed = false
        for (const result of results) {
          if (result.status !== "fulfilled" || !result.value.stageId) continue
          const observation = {
            taskId: String(result.value.task.taskId),
            stageId: result.value.stageId,
          }
          const previous = next[result.value.projectId]
          if (previous?.taskId !== observation.taskId || previous.stageId !== observation.stageId) {
            next[result.value.projectId] = observation
            changed = true
          }
          knownStages.current.set(result.value.projectId, observation)
        }
        return changed ? next : current
      })
      if (!cancelled && selected.length) timer = window.setTimeout(poll, BACKGROUND_SNAPSHOT_INTERVAL_MS)
    }

    if (selected.length) timer = window.setTimeout(poll, 0)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [activeProjectId, backgroundTaskKey])

  React.useEffect(() => {
    const nowMs = Date.now()
    const observations: Array<{
      projectId: string
      taskId: string
      stageId: string
      startedAtMs: number
    }> = []
    const endedAtByProject: Record<string, number> = {}

    for (const [projectId, task] of Object.entries(tasks)) {
      if (generationObservations.has(projectId)) continue
      if (!taskActuallyRunning(task)) {
        const finishedAtMs = timestampMs(task?.finishedAt)
        const activeSegment = activeStageTimingsRef.current[projectId]
        if (finishedAtMs !== null && activeSegment?.taskId === String(task?.taskId)) {
          endedAtByProject[projectId] = finishedAtMs
        }
        continue
      }

      const taskId = String(task.taskId)
      const activeObservation = projectId === activeProjectId && activeTaskActuallyRunning && activeTaskStageId
        ? { taskId, stageId: String(activeTaskStageId) }
        : null
      const directStageId = taskHasDynamicStage(task) ? null : TASK_STAGE_BY_ACTION[String(task.action)] ?? null
      const directObservation = directStageId ? { taskId, stageId: directStageId } : null
      const observed = activeObservation
        ?? directObservation
        ?? (backgroundStages[projectId]?.taskId === taskId ? backgroundStages[projectId] : null)
        ?? (knownStages.current.get(projectId)?.taskId === taskId ? knownStages.current.get(projectId)! : null)
      if (!observed?.stageId) continue
      knownStages.current.set(projectId, observed)

      const observationKey = `${projectId}:${taskId}:${observed.stageId}`
      if (!firstObservedAt.current.has(observationKey)) firstObservedAt.current.set(observationKey, nowMs)
      if (!loadedProjectIds.current.has(projectId)) continue

      let startedAtMs = firstObservedAt.current.get(observationKey) ?? nowMs
      const taskStartedAtMs = timestampMs(task.startedAt)
      const savedStages = stageElapsedRef.current[projectId] ?? {}
      const isSingleStageAction = task.action !== "run-full-pipeline" && task.action !== "build-scoped-workbook"
      const isUncountedFirstStage = observed.stageId === "split"
        && Object.values(savedStages).every((seconds) => seconds === 0)
      if (taskStartedAtMs !== null && (isSingleStageAction || isUncountedFirstStage)) {
        startedAtMs = Math.min(startedAtMs, taskStartedAtMs)
      }
      observations.push({ projectId, taskId, stageId: observed.stageId, startedAtMs })
    }

    for (const [projectId, observation] of generationObservationEntries) {
      if (!loadedProjectIds.current.has(projectId)) continue
      observations.push({
        projectId,
        taskId: observation.sessionId,
        stageId: observation.stageId,
        startedAtMs: timestampMs(observation.startedAt) ?? nowMs,
      })
    }

    const reconciled = reconcileStageTimingModel({
      stagesByProject: stageElapsedRef.current,
      segmentsByProject: activeStageTimingsRef.current,
      observations,
      endedAtByProject,
      nowMs,
    })
    activeStageTimingsRef.current = reconciled.segmentsByProject
    commitStages(reconciled.stagesByProject)
    for (const projectId of reconciled.changedProjectIds) {
      if (loadedProjectIds.current.has(projectId)) {
        void saveCoordinatorRef.current?.request(projectId, reconciled.stagesByProject[projectId] ?? {})
      }
    }
  }, [
    activeProjectId,
    activeTask?.taskId,
    activeTaskActuallyRunning,
    activeTaskStageId,
    backgroundStages,
    commitStages,
    generationObservationKey,
    generationObservation?.sessionId,
    generationObservation?.stageId,
    generationObservation?.startedAt,
    stageElapsedSeconds,
    tasks,
  ])

  const checkpointAll = React.useCallback((nowMs: number) => {
    const checkpoint = checkpointStageTimingModel({
      stagesByProject: stageElapsedRef.current,
      segmentsByProject: activeStageTimingsRef.current,
      nowMs,
    })
    activeStageTimingsRef.current = checkpoint.segmentsByProject
    commitStages(checkpoint.stagesByProject)
    for (const projectId of checkpoint.changedProjectIds) {
      if (loadedProjectIds.current.has(projectId)) {
        void saveCoordinatorRef.current?.request(projectId, checkpoint.stagesByProject[projectId] ?? {})
      }
    }
  }, [commitStages])

  React.useEffect(() => {
    if (!activeExecutionKey) return
    let lastCheckpointAt = 0
    const unsubscribe = clock.subscribe(() => {
      const nowMs = clock.getSnapshot()
      if (nowMs - lastCheckpointAt >= CHECKPOINT_INTERVAL_MS) {
        checkpointAll(nowMs)
        lastCheckpointAt = nowMs
      }
    })
    lastCheckpointAt = clock.getSnapshot()
    return unsubscribe
  }, [activeExecutionKey, checkpointAll, clock])

  React.useEffect(() => {
    const checkpointIfHidden = () => {
      if (document.visibilityState === "hidden") checkpointAll(Date.now())
    }
    const checkpointOnPageHide = () => checkpointAll(Date.now())
    document.addEventListener("visibilitychange", checkpointIfHidden)
    window.addEventListener("pagehide", checkpointOnPageHide)
    return () => {
      document.removeEventListener("visibilitychange", checkpointIfHidden)
      window.removeEventListener("pagehide", checkpointOnPageHide)
    }
  }, [checkpointAll])

  React.useEffect(() => () => {
    for (const timer of loadRetryTimers.current.values()) window.clearTimeout(timer)
  }, [])

  React.useEffect(() => {
    for (const [projectId, stages] of Object.entries(stageElapsedSeconds)) {
      if (!loadedProjectIds.current.has(projectId)) continue
      void saveCoordinatorRef.current?.request(projectId, stages)
    }
  }, [stageElapsedSeconds])

  const materializeStageTimingDisplay = React.useCallback((
    projectId: string | null,
    activeStageId: string | null | undefined,
    nowMs: number,
  ): ProjectStageTimingDisplay => {
    const activeProjectId = projectId
    const projectStageElapsedSeconds = activeProjectId
      ? materializeProjectStageTimings({
          stagesByProject: stageElapsedRef.current,
          segmentsByProject: activeStageTimingsRef.current,
          projectId: activeProjectId,
          nowMs,
        }) as StageTimings
      : {}
    const projectElapsedSeconds = activeProjectId && loadedProjectIds.current.has(activeProjectId)
      ? Object.values(projectStageElapsedSeconds ?? {}).reduce((total, seconds) => total + seconds, 0)
      : undefined
    return {
      activeStageElapsedSeconds: activeProjectId && activeStageId ? projectStageElapsedSeconds[String(activeStageId)] ?? null : null,
      projectElapsedSeconds,
      stageElapsedSeconds: projectStageElapsedSeconds,
    }
  }, [])

  const stageTimingDisplay = React.useMemo<StageTimingDisplay>(() => {
    const dynamicProjectIds = new Set(runningTaskEntries.map(([projectId]) => projectId))
    generationObservationEntries.forEach(([projectId]) => dynamicProjectIds.add(projectId))
    return {
      getSnapshot: clock.getSnapshot,
      isDynamic: (projectId) => Boolean(projectId && dynamicProjectIds.has(projectId)),
      materialize: materializeStageTimingDisplay,
      subscribe: clock.subscribe,
    }
  }, [activeExecutionKey, clock, generationObservationKey, materializeStageTimingDisplay])

  return {
    getProjectStageTimings,
    removeProjectStageTimings,
    resetProjectStageTimings,
    stageTimingDisplay,
  }
}
