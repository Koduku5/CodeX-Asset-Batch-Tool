const validTime = (value, fallback) => Number.isFinite(value) ? value : fallback
const elapsedSeconds = (startedAtMs, endedAtMs) => Math.max(
  0,
  Math.floor((validTime(endedAtMs, startedAtMs) - startedAtMs) / 1000),
)

const putElapsed = (stagesByProject, projectId, stageId, seconds) => {
  const currentProject = stagesByProject[projectId] ?? {}
  if (currentProject[stageId] === seconds) return stagesByProject
  return {
    ...stagesByProject,
    [projectId]: {
      ...currentProject,
      [stageId]: seconds,
    },
  }
}

export const stageSegmentElapsed = (segment, nowMs) => (
  segment.baseElapsedSeconds + elapsedSeconds(segment.startedAtMs, nowMs)
)

export function reconcileStageTimingModel({
  stagesByProject,
  segmentsByProject,
  observations,
  endedAtByProject = {},
  nowMs,
}) {
  let nextStages = stagesByProject
  const nextSegments = { ...segmentsByProject }
  const changedProjectIds = new Set()
  const observationByProject = new Map(observations.map((item) => [item.projectId, item]))

  for (const [projectId, segment] of Object.entries(segmentsByProject)) {
    const observation = observationByProject.get(projectId)
    const unchanged = observation
      && observation.taskId === segment.taskId
      && observation.stageId === segment.stageId
    if (unchanged) continue

    const endedAtMs = Math.max(
      segment.startedAtMs,
      validTime(endedAtByProject[projectId], nowMs),
    )
    nextStages = putElapsed(
      nextStages,
      projectId,
      segment.stageId,
      stageSegmentElapsed(segment, endedAtMs),
    )
    delete nextSegments[projectId]
    changedProjectIds.add(projectId)
  }

  for (const observation of observations) {
    const current = nextSegments[observation.projectId]
    if (current
      && current.taskId === observation.taskId
      && current.stageId === observation.stageId) continue

    const baseElapsedSeconds = nextStages[observation.projectId]?.[observation.stageId] ?? 0
    nextSegments[observation.projectId] = {
      projectId: observation.projectId,
      taskId: observation.taskId,
      stageId: observation.stageId,
      startedAtMs: Math.min(nowMs, validTime(observation.startedAtMs, nowMs)),
      baseElapsedSeconds,
    }
  }

  return {
    stagesByProject: nextStages,
    segmentsByProject: nextSegments,
    changedProjectIds: [...changedProjectIds],
  }
}

export function checkpointStageTimingModel({ stagesByProject, segmentsByProject, nowMs }) {
  let nextStages = stagesByProject
  const nextSegments = {}
  const changedProjectIds = []

  for (const [projectId, segment] of Object.entries(segmentsByProject)) {
    const seconds = stageSegmentElapsed(segment, nowMs)
    const consumedSeconds = seconds - segment.baseElapsedSeconds
    nextStages = putElapsed(nextStages, projectId, segment.stageId, seconds)
    nextSegments[projectId] = {
      ...segment,
      startedAtMs: segment.startedAtMs + (consumedSeconds * 1000),
      baseElapsedSeconds: seconds,
    }
    changedProjectIds.push(projectId)
  }

  return { stagesByProject: nextStages, segmentsByProject: nextSegments, changedProjectIds }
}

export function materializeProjectStageTimings({
  stagesByProject,
  segmentsByProject,
  projectId,
  nowMs,
}) {
  const stages = { ...(stagesByProject[projectId] ?? {}) }
  const segment = segmentsByProject[projectId]
  if (segment) stages[segment.stageId] = stageSegmentElapsed(segment, nowMs)
  return stages
}
