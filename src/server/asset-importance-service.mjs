import { join } from 'node:path';
import { readdir } from 'node:fs/promises';
import { readCurrentFormalAssets } from './screenplay-pipeline/current-formal-assets.mjs';
import { IdentitySealStore } from './screenplay-pipeline/identity-seal-store.mjs';
import { IdentityReviewDraftStore } from './screenplay-pipeline/identity-review-store.mjs';
import { readEpisodeCandidateResults } from './screenplay-pipeline/episode-candidate-store.mjs';
import { MergePartitionStore } from './screenplay-pipeline/first-merge-partition-store.mjs';
import { readNarrativeCatalog, readNarrativeJson, narrativeBinding, narrativeRoot, runProjectNarrative } from './screenplay-pipeline/narrative-project.mjs';
import { screenplayPipelinePaths, fail } from './screenplay-pipeline/contracts.mjs';
import { createCurrentFormalAssetsDocument } from '../../engine/scripts/lib/formal-assets-contract.mjs';
import { compareAssetImportance, emptyImportance, effectiveImportanceLevel, IMPORTANCE_LEVELS, IMPORTANCE_STATUSES } from '../../engine/scripts/lib/asset-importance.mjs';
import { transactionalCommitJson } from '../../engine/scripts/lib/pipeline-runtime/transaction-protocol.mjs';
import { projectOwnerPath, currentScreenplayStoragePaths } from '../../engine/scripts/lib/project-storage-layout.mjs';

const enginePaths = (root) => currentScreenplayStoragePaths(projectOwnerPath(root, 'screenplay'));
const categoryFiles = { characters: '角色记录.json', creatures: '生物记录.json', extras: '群演记录.json', scenes: '场景记录.json', props: '道具记录.json' };
async function currentSourceFingerprint(root, catalog) {
  if (!catalog) return null;
  const progress = await readNarrativeJson(enginePaths(root).readingProgress);
  return catalog.engineRunId ? progress?.sourceSha256 ?? null : progress?.sourceFingerprint ?? null;
}

export async function engineImportanceRecordUpdates(root, summaries) {
  const paths = enginePaths(root);
  const updates = new Map();
  const files = Object.values(categoryFiles).map((file) => join(paths.cumulativeRecords, file));
  const episodes = await readdir(paths.episodeResults).catch((error) => { if (error.code === 'ENOENT') return []; throw error; });
  files.push(...episodes.filter((name) => /^第\d+集\.json$/u.test(name)).map((name) => join(paths.episodeResults, name)));
  for (const file of files) {
    const value = await readNarrativeJson(file);
    if (!value) continue;
    let changed = false;
    const rows = Array.isArray(value) ? value : Object.values(value.assets ?? {}).flat();
    for (const row of rows) if (summaries.has(row.assetId)) {
      row.importance = summaries.get(row.assetId); changed = true;
    }
    if (changed) updates.set(file, value);
  }
  return updates;
}

export async function readAssetImportance(projectRoot, { level, status, sort = 'importance', assetId } = {}) {
  if ((level && ![...IMPORTANCE_LEVELS, 'unrated'].includes(level)) || (status && !IMPORTANCE_STATUSES.includes(status))
    || !['importance', 'source'].includes(sort)) fail('IMPORTANCE_QUERY_INVALID', '重要性筛选或排序参数无效');
  const [formal, seal, catalog] = await Promise.all([
    readCurrentFormalAssets(projectRoot), new IdentitySealStore(projectRoot).readCurrent(), readNarrativeCatalog(projectRoot)
  ]);
  const draft = !seal && !formal ? await new IdentityReviewDraftStore(projectRoot).readCurrent() : null;
  const currentFingerprint = await currentSourceFingerprint(projectRoot, catalog);
  const sourceAssets = formal?.document.assets ?? seal?.assets ?? draft?.assets ?? catalog?.publishedAssets ?? [];
  const assets = sourceAssets.map((asset, index) => {
    const sealed = seal?.assets.find((item) => item.assetId === asset.assetId)
      ?? catalog?.publishedAssets?.find((item) => item.assetId === asset.assetId) ?? asset;
    const binding = sealed.candidateIds ? narrativeBinding(sealed.candidateIds) : null;
    const record = binding ? catalog?.assets[binding] : null;
    return { assetId: asset.assetId ?? asset.draftAssetId, assetName: asset.assetName, category: asset.category,
      appearanceCount: asset.appearanceCount ?? sealed.appearanceCount ?? null, sourceOrder: asset.sourceOrder ?? index + 1,
      appearanceCountLabel: catalog || seal ? '出场集数' : '出场统计（外部表）',
      binding, importance: { ...(record?.importance ?? asset.importance ?? emptyImportance()),
        stale: Boolean((record?.importance ?? asset.importance)?.stale || (currentFingerprint && currentFingerprint !== catalog?.sourceFingerprint)) },
      evidence: (catalog?.evidence ?? []).filter((item) => record?.evidenceIds.includes(item.evidenceId)) };
  });
  const filtered = assets.filter((item) => (!assetId || item.assetId === assetId) && (!status || item.importance.status === status)
    && (!level || (effectiveImportanceLevel(item.importance) ?? 'unrated') === level));
  const scope = await readNarrativeJson(enginePaths(projectRoot).workbookScope);
  return { sourceFingerprint: catalog?.sourceFingerprint ?? null, revision: catalog?.inputHash ?? formal?.sha256 ?? null,
    excelNeedsRefresh: Boolean(formal && scope && scope.sourceFingerprint !== formal.sha256),
    coveredEpisodes: catalog?.coveredEpisodes ?? [], failures: catalog?.failures ?? [],
    assets: filtered.sort(sort === 'source' ? (a, b) => a.sourceOrder - b.sourceOrder : compareAssetImportance) };
}


export async function retryAssetImportance({ project, document, runTurn, assertActive, sharedAssetsRoot,
  commit = (operation) => operation() }) {
  const chain = await new MergePartitionStore(project.projectRoot).readCommittedChain();
  const partition = chain.at(-1);
  if (!partition) fail('IMPORTANCE_MERGE_REQUIRED', '请先完成跨集归并');
  const draft = await new IdentityReviewDraftStore(project.projectRoot).readCurrent();
  const groups = draft?.assets ?? partition.groups;
  const operations = groups.map((group) => ({ ...group, ...group.identity,
    identityCandidateId: group.identity?.identityCandidateId ?? group.candidateIds[0],
    referenceCandidateId: group.identity?.referenceCandidateId ?? group.candidateIds[0],
    reviewReasons: group.identity?.decision === 'pending' ? ['identity'] : [] }));
  const catalog = await runProjectNarrative({ projectRoot: project.projectRoot, document,
    candidateResults: await readEpisodeCandidateResults(project.projectRoot, document), operations,
    runTurn, assertActive, sharedAssetsRoot, retryFailed: true, publish: false });
  const [formal, seal] = await Promise.all([
    readCurrentFormalAssets(project.projectRoot), new IdentitySealStore(project.projectRoot).readCurrent()
  ]);
  const updates = new Map([[join(narrativeRoot(project.projectRoot), 'current.json'), catalog]]);
  if (formal && seal) {
    const assets = formal.document.assets.map((asset) => {
      const binding = seal.assets.find((item) => item.assetId === asset.assetId)?.candidateIds;
      return binding && catalog.assets[narrativeBinding(binding)]
        ? { ...asset, importance: catalog.assets[narrativeBinding(binding)].importance } : asset;
    });
    await assertActive?.();
    const document = createCurrentFormalAssetsDocument(assets);
    updates.set(screenplayPipelinePaths(project.projectRoot).formalAssets, document);
  }
  await assertActive?.();
  await commit(() => transactionalCommitJson(projectOwnerPath(project.projectRoot, 'screenplay'), 'asset-importance-retry', updates));
  return readAssetImportance(project.projectRoot);
}
