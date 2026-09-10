import { join } from 'node:path';
import { readIdentityJson } from './asset-identity-storage.mjs';
import { readModernFormalIdentity } from './gallery/modern-formal-identity.mjs';
import { canonicalProjectRoot } from './gallery/path-safety.mjs';
import { resolveProjectScreenplayRoot } from './project-storage/layout.mjs';
import { IdentitySealStore } from './screenplay-pipeline/identity-seal-store.mjs';
import { screenplayStoragePaths } from '../../engine/scripts/lib/project-storage-layout.mjs';

// Modern publication already owns its series identities. Adapt that durable
// binding rather than replaying the old bootstrap sidecar as a new season.
export async function readReviewedSeriesProductionUsage(project) {
  const projectRoot = await canonicalProjectRoot(project.projectRoot);
  const cacheRoot = await resolveProjectScreenplayRoot(projectRoot);
  const storage = screenplayStoragePaths(cacheRoot);
  if ((await readIdentityJson(projectRoot, storage.externalAssetRegistration)).exists) return null;
  const modern = await readModernFormalIdentity({ id: project.projectId, projectRoot }, cacheRoot);
  if (!modern) return null;
  const seal = await new IdentitySealStore(projectRoot).readCurrent();
  const usage = (await readIdentityJson(projectRoot, join(cacheRoot, 'asset-matching/season-usage.json'))).value;
  if (!seal || !usage || usage.sealId !== seal.sealId || usage.projectId !== project.projectId
    || usage.assets.length !== modern.assets.length
    || modern.assets.some((asset) => !usage.assets.some((binding) => binding.assetId === asset.assetId
      && binding.entityId === asset.historicalEntityId && binding.visualId === asset.visualId))) {
    throw Object.assign(new Error('本季生产资料与已发布审核结果不一致，请完成封存恢复'), { code: 'SERIES_PUBLICATION_MISMATCH', status: 409 });
  }
  return { ...modern, sourceFingerprint: seal.sealId, reviewedSeal: true, pending: [] };
}

export function validateReviewedSeriesProduction(data, project, usage) {
  const season = data.seasons.find((entry) => entry.projectId === project.projectId && entry.sealId === usage.sourceFingerprint);
  if (!season || season.assets.length !== usage.assets.length) throw new Error('本季已封存的系列使用关系缺失');
  for (const asset of usage.assets) {
    const binding = season.assets.find((entry) => entry.assetId === asset.assetId);
    const visual = data.visuals.find((entry) => entry.visualId === binding?.visualId && entry.version === binding.visualVersion);
    // Older reviewed publications did not copy origin metadata onto visuals.
    // Origin follows the stable visual/entity across versions. The exact
    // current version is checked above; a later version does not change origin.
    const firstSeason = visual && [...data.seasons].filter((entry) => entry.assets.some((item) =>
      item.visualId === visual.visualId && item.entityId === visual.entityId))
      .sort((left, right) => left.seasonNumber - right.seasonNumber)[0];
    const firstBinding = firstSeason?.assets.find((item) => item.visualId === visual.visualId
      && item.entityId === visual.entityId);
    if (visual && firstBinding) {
      visual.sourceProjectId ??= firstSeason.projectId;
      visual.sourceSeasonNumber ??= firstSeason.seasonNumber;
      visual.sourceAssetId ??= firstBinding.assetId;
    }
    if (!visual || binding.entityId !== asset.historicalEntityId || binding.visualId !== asset.visualId
      || visual.entityId !== binding.entityId || asset.decision === 'reuse' && (
        visual.sourceProjectId !== asset.creationSource?.projectId
        || visual.sourceAssetId !== asset.firstFormalBinding?.assetId)
      || asset.decision === 'new' && (visual.sourceProjectId !== project.projectId || visual.sourceAssetId !== asset.assetId)) {
      throw Object.assign(new Error('本季编号没有对应的已确认系列视觉'), { code: 'SERIES_PUBLICATION_MISMATCH', status: 409 });
    }
    if (visual.sourceProjectId === project.projectId) {
      visual.retired = false;
      visual.productionNotes = asset.productionNotes;
      visual.name = asset.assetName;
      visual.scriptSetting = asset.scriptSetting;
      if (asset.defaultAssessment) {
        visual.defaultAssessment = structuredClone(asset.defaultAssessment);
        visual.isDefault = asset.defaultAssessment.status === 'default';
      }
    }
  }
  return season;
}
