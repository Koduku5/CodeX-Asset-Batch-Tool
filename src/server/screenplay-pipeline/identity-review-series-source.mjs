import { dirname, join } from 'node:path';
import { screenplayPipelinePaths, fail } from './contracts.mjs';
import { readBoundedImmutableJson } from './immutable-json-store-support.mjs';
import { assertSafeTargetChain } from '../software-workspace/path-safety.mjs';
import { projectHistoricalSnapshot } from './historical-retrieval.mjs';

export async function readReviewSeriesSource(projectRoot, document) {
  const root = join(dirname(screenplayPipelinePaths(projectRoot).formalAssets), 'asset-matching');
  for (const name of ['series-review-snapshot.json', 'series-snapshot.json']) {
    const path = join(root, name);
    await assertSafeTargetChain(projectRoot, path, '审核系列来源');
    try {
      const value = await readBoundedImmutableJson(path, { errorCode: 'SERIES_SNAPSHOT_INVALID', label: '审核系列来源' });
      if (value.sourceFingerprint !== document.sourceFingerprint) fail('SERIES_SNAPSHOT_INVALID', '系列来源与当前剧本版本不一致');
      return value.retrievalSnapshot ?? (value.settings?.enabled ? projectHistoricalSnapshot(value.snapshot, value.settings) : value.snapshot);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return null;
}

export function assertReviewSeriesIdentity(identity, category, choices) {
  if (!identity?.entityId && !identity?.visualId) return;
  if (!choices?.entities.some((item) => item.entityId === identity.entityId && item.category === category)) {
    fail('SERIES_ENTITY_INVALID', '实体不属于当前已确认的系列来源');
  }
  if (identity.decision === 'reuse' && !choices.visuals.some((item) => item.visualId === identity.visualId
    && item.version === identity.visualVersion && item.entityId === identity.entityId && !item.retired)) {
    fail('SERIES_VISUAL_INVALID', '复用视觉或版本不属于所选实体');
  }
  if (identity.referenceVisualId && !choices.visuals.some((item) => item.visualId === identity.referenceVisualId
    && item.version === identity.referenceVisualVersion && item.entityId === identity.entityId && !item.retired)) {
    fail('SERIES_REFERENCE_INVALID', '参考造型或版本不属于所选实体的已确认来源');
  }
}
