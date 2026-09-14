import { basename } from 'node:path';
import { readProductionWorkbenchSource } from './production-workbench-service.mjs';
import { fail } from './screenplay-pipeline/contracts.mjs';
import { compareAssetImportance, effectiveImportanceLevel, IMPORTANCE_LEVELS, IMPORTANCE_STATUSES } from '../../engine/scripts/lib/asset-importance.mjs';

export async function readAssetImportance(projectRoot, { level, status, sort = 'importance', assetId } = {}) {
  if ((level && ![...IMPORTANCE_LEVELS, 'unrated'].includes(level)) || (status && !IMPORTANCE_STATUSES.includes(status))
    || !['importance', 'source'].includes(sort)) fail('IMPORTANCE_QUERY_INVALID', '重要性筛选或排序参数无效');
  const data = await readProductionWorkbenchSource({ projectId: basename(projectRoot), projectRoot });
  const assets = data.assets.map((asset, index) => ({ assetId: asset.assetId ?? asset.draftAssetId,
    assetName: asset.assetName, category: asset.category, sourceOrder: asset.sourceOrder ?? index + 1,
    appearanceCount: asset.importance.computation?.visualEpisodes ?? new Set(asset.occurrences.map(fact => fact.episodeIndex)).size,
    appearanceCountLabel: '出场集数', binding: asset.key, importance: asset.importance, evidence: asset.importanceEvidence }));
  const filtered = assets.filter(item => (!assetId || item.assetId === assetId) && (!status || item.importance.status === status)
    && (!level || (effectiveImportanceLevel(item.importance) ?? 'unrated') === level));
  return { sourceFingerprint: data.sourceFingerprint, revision: data.revision, excelNeedsRefresh: false,
    coveredEpisodes: [...new Set(data.assets.flatMap(asset => asset.occurrences.map(fact => fact.episodeIndex)))],
    failures: Object.values(data.directoryImportance?.requests ?? {}).filter(request => request.status === 'failed').map(request => request.error),
    assets: filtered.sort(sort === 'source' ? (a, b) => a.sourceOrder - b.sourceOrder : compareAssetImportance) };

}
