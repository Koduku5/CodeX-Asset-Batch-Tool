import { productionDigest } from './production-workbench-storage.mjs';
import { projectProductionWorkbenchStatus } from './production-workbench-status.mjs';
import { readProductionWorkbenchPageCacheIndex } from './production-workbench-page-cache.mjs';

export function projectProductionWorkbenchIndex(data, state = null) {
  const status = projectProductionWorkbenchStatus(data, state);
  const casesByDraft = new Set((data.review?.cases ?? []).flatMap(item => item.draftAssetIds ?? []));
  const items = data.assets.map(asset => ({ key: asset.key, assetId: asset.assetId ?? null,
    draftAssetId: asset.draftAssetId ?? null, assetName: asset.assetName,
    entityId: asset.entityId, entityName: asset.entityName, category: asset.category,
    sourceOrder: asset.sourceOrder, isReuse: asset.isReuse,
    reviewState: asset.identity?.decision === 'pending' || casesByDraft.has(asset.draftAssetId) ? 'pending' : 'ready',
    productionState: data.production?.assetsByKey?.[asset.key]?.state ?? null }));
  const categoryCounts = Object.fromEntries([...new Set(items.map(item => item.category))].sort()
    .map(category => [category, items.filter(item => item.category === category).length]));
  const index = { version: 1, schemaVersion: 1, projectId: data.projectId,
    revision: productionDigest([data.revision, state?.revision, items.map(item => [item.key, item.assetName,
      item.category, item.sourceOrder, item.reviewState, item.productionState])]),
    sourceKind: data.sourceKind, assetCount: items.length, categoryCounts, items,
    review: { ...status.review, canUndo: data.review?.canUndo === true,
      cases: (data.review?.cases ?? []).map(item => ({ caseId: item.caseId,
        conflictTypes: [...(item.conflictTypes ?? [])], reason: item.reviewRationale ?? item.comparisonUnavailableReason ?? null,
        sideKeys: (item.sides ?? []).map(side => data.assets.find(asset => asset.draftAssetId === side.draftAssetId)?.key)
          .filter(Boolean), draftAssetIds: [...(item.draftAssetIds ?? [])] })) },
    production: status.production };
  return index;
}

export async function readProductionWorkbenchIndex(project) {
  const index = await readProductionWorkbenchPageCacheIndex(project);
  if (!index) return null;
  if (index.version !== 1 || index.schemaVersion !== 1 || index.projectId !== project.projectId
    || !Array.isArray(index.items) || index.items.length !== index.assetCount) return null;
  return index;
}
