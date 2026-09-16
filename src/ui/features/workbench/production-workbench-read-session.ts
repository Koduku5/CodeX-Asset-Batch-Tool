import type {
  ProductionLockDelta,
  ProductionSaveDelta,
  ProductionWorkbenchChangeSet,
  ProductionWorkbenchIndexData,
  ProductionWorkbenchStatusData,
  ProductionWorkbenchWorldData,
  WorkbenchProduction,
} from "./production-workbench-types"

export type ProductionWorkbenchReadSnapshot = {
  schemaVersion: 1
  projectId: string
  revision: string
  sourceKind: string
  index: ProductionWorkbenchIndexData
  production?: WorkbenchProduction
  worldOverview: ProductionWorkbenchWorldData["worldOverview"]
}

type ProductionWorkbenchReadEvent =
  | { type: "read-completed"; index: ProductionWorkbenchIndexData; world: ProductionWorkbenchWorldData | null }
  | { type: "index-refreshed"; index: ProductionWorkbenchIndexData }
  | { type: "status-observed"; status: ProductionWorkbenchStatusData }
  | { type: "production-saved"; delta: ProductionSaveDelta }
  | { type: "production-locked"; delta: ProductionLockDelta }
  | { type: "review-changed"; changeSet: ProductionWorkbenchChangeSet }

const sameProject = (projectId: string, otherProjectId: string) => {
  if (projectId !== otherProjectId) throw new Error("出图队列读取资料不属于同一项目")
}

const productionFrom = (index: ProductionWorkbenchIndexData, world: ProductionWorkbenchWorldData | null) => {
  if (!index.production) return undefined
  return {
    ...index.production,
    canGenerate: index.production.canGenerate === true,
    canRetry: index.production.canRetry === true,
    blockedReason: index.production.blockedReason ?? null,
    world: world?.world ?? {
      text: "",
      genre: "",
      state: index.production.world.state,
      canEdit: false,
      error: null,
    },
    assetsByKey: Object.fromEntries(index.items.map(item => [item.key, {
      state: item.productionState ?? "missing",
      canEdit: !item.isReuse,
      error: null,
    }])),
  } as WorkbenchProduction
}

const fromRead = (index: ProductionWorkbenchIndexData, world: ProductionWorkbenchWorldData | null) => {
  if (world) sameProject(index.projectId, world.projectId)
  return {
    schemaVersion: 1,
    projectId: index.projectId,
    revision: index.revision,
    sourceKind: index.sourceKind,
    index,
    production: productionFrom(index, world),
    worldOverview: world?.worldOverview ?? null,
  } satisfies ProductionWorkbenchReadSnapshot
}

const worldFrom = (snapshot: ProductionWorkbenchReadSnapshot, revision: string): ProductionWorkbenchWorldData => ({
  schemaVersion: 1,
  projectId: snapshot.projectId,
  revision,
  world: snapshot.production?.world ?? null,
  worldOverview: snapshot.worldOverview,
})

const withIndex = (snapshot: ProductionWorkbenchReadSnapshot, index: ProductionWorkbenchIndexData) => {
  sameProject(snapshot.projectId, index.projectId)
  return fromRead(index, worldFrom(snapshot, index.revision))
}

const mergeByKey = <T extends { key: string }>(current: T[], removedKeys: string[], upserts: T[]) => {
  const removed = new Set(removedKeys)
  const replacements = new Map(upserts.map(item => [item.key, item]))
  const merged = current.flatMap(item => removed.has(item.key) ? [] : [replacements.get(item.key) ?? item])
  for (const item of upserts) if (!merged.some(existing => existing.key === item.key)) merged.push(item)
  return merged
}

export function reduceProductionWorkbenchReadSession(
  snapshot: ProductionWorkbenchReadSnapshot | null,
  event: ProductionWorkbenchReadEvent,
): ProductionWorkbenchReadSnapshot {
  if (event.type === "read-completed") return fromRead(event.index, event.world)
  if (!snapshot) throw new Error("出图队列读取会话尚未建立")

  if (event.type === "index-refreshed") return withIndex(snapshot, event.index)
  if (event.type === "production-locked") {
    sameProject(snapshot.projectId, event.delta.projectId)
    const next = fromRead(event.delta.index, event.delta.world)
    return next.production
      ? { ...next, production: { ...next.production, lock: event.delta.lock } }
      : next
  }
  if (event.type === "status-observed") {
    sameProject(snapshot.projectId, event.status.projectId)
    if (!snapshot.production || !event.status.active || !event.status.production) return snapshot
    return { ...snapshot, production: {
      ...snapshot.production,
      phase: event.status.production.phase,
      revision: event.status.production.revision,
      progress: event.status.production.progress,
      error: event.status.production.error,
      world: { ...snapshot.production.world, state: event.status.production.world.state },
      lock: event.status.production.lock ? {
        ...snapshot.production.lock,
        ...event.status.production.lock,
        result: snapshot.production.lock?.result ?? null,
      } : snapshot.production.lock,
    } }
  }
  if (event.type === "production-saved") {
    sameProject(snapshot.projectId, event.delta.projectId)
    if (!snapshot.production) return snapshot
    const production = { ...snapshot.production, ...event.delta.production }
    if (event.delta.kind === "world" && event.delta.production.world) {
      return { ...snapshot, production: { ...production, world: event.delta.production.world },
        worldOverview: { text: event.delta.production.world.text, revision: event.delta.production.revision } }
    }
    const status = event.delta.workspace?.production?.status
    if (!event.delta.workspace || !status) return { ...snapshot, production }
    const key = event.delta.workspace.key
    return { ...snapshot,
      index: { ...snapshot.index, items: snapshot.index.items.map(item => item.key === key
        ? { ...item, productionState: status.state } : item) },
      production: { ...production, assetsByKey: { ...snapshot.production.assetsByKey, [key]: status } } }
  }
  if (event.type === "review-changed") {
    sameProject(snapshot.projectId, event.changeSet.projectId)
    const change = event.changeSet.index
    return withIndex(snapshot, { ...snapshot.index,
      revision: change.revision,
      sourceKind: change.sourceKind,
      assetCount: change.assetCount,
      categoryCounts: change.categoryCounts,
      review: change.review,
      production: change.production,
      items: mergeByKey(snapshot.index.items, change.removedKeys, change.upserts)
        .sort((left, right) => left.sourceOrder - right.sourceOrder),
    })
  }
  return snapshot
}
