import { areJsonDtosEqual } from './json-dto-equality.mjs'

const SNAPSHOT_METADATA = new Set(['observedAt', 'pollAfterMs', 'pipeline', 'assetCounts'])
const PIPELINE_METADATA = new Set(['elapsedSeconds'])
const ASSET_COUNT_METADATA = new Set(['updatedAt'])
const CARD_SUMMARY = new Set(['statusSummary'])
const SUMMARY_METADATA = new Set(['observedAt'])

function areRecordsEqualExcept(left, right, ignored) {
  if (left === right) return true
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object'
    || Array.isArray(left) || Array.isArray(right)) return false
  const leftKeys = Object.keys(left).filter((key) => !ignored.has(key))
  const rightKeys = Object.keys(right).filter((key) => !ignored.has(key))
  return leftKeys.length === rightKeys.length
    && leftKeys.every((key) => Object.hasOwn(right, key) && areJsonDtosEqual(left[key], right[key]))
}

export function areWorkbenchSnapshotsSemanticallyEqual(left, right) {
  return areRecordsEqualExcept(left, right, SNAPSHOT_METADATA)
    && areRecordsEqualExcept(left?.pipeline, right?.pipeline, PIPELINE_METADATA)
    && areRecordsEqualExcept(left?.assetCounts, right?.assetCounts, ASSET_COUNT_METADATA)
}

export function areProjectCardsSemanticallyEqual(left, right) {
  if (left === right) return true
  return Array.isArray(left) && Array.isArray(right) && left.length === right.length
    && left.every((card, index) => {
      const candidate = right[index]
      return areRecordsEqualExcept(card, candidate, CARD_SUMMARY)
        && areRecordsEqualExcept(card?.statusSummary, candidate?.statusSummary, SUMMARY_METADATA)
    })
}

export function createWorkbenchFreshnessStore() {
  const values = new Map()
  const listeners = new Map()
  const notify = (projectId) => listeners.get(projectId)?.forEach((listener) => listener())
  const publish = (projectId, observedAt) => {
    if (!projectId) return
    const nextTime = typeof observedAt === 'string' ? Date.parse(observedAt) : NaN
    if (!Number.isFinite(nextTime)) return
    const previous = values.get(projectId)
    if (previous && nextTime <= Date.parse(previous)) return
    values.set(projectId, observedAt)
    notify(projectId)
  }
  const remove = (projectId) => {
    if (values.delete(projectId)) notify(projectId)
  }
  return {
    getSnapshot: (projectId) => projectId ? values.get(projectId) ?? null : null,
    publish,
    reconcileProjects(projects) {
      const present = new Set(projects.map((project) => project.projectId))
      projects.forEach((project) => publish(project.projectId, project.statusSummary?.observedAt))
      Array.from(values.keys()).forEach((projectId) => {
        if (!present.has(projectId)) remove(projectId)
      })
    },
    subscribe(projectId, listener) {
      if (!projectId) return () => {}
      const projectListeners = listeners.get(projectId) ?? new Set()
      projectListeners.add(listener)
      listeners.set(projectId, projectListeners)
      return () => {
        projectListeners.delete(listener)
        if (projectListeners.size === 0) listeners.delete(projectId)
      }
    },
  }
}
