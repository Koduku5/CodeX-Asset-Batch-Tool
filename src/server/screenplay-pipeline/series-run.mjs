import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { SeriesAssetLibrary, normalizeSeriesSettings, withSeriesPublication, assertSeriesSnapshotCompatible } from '../series-assets.mjs';
import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { publishJsonExclusive } from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import { screenplayPipelinePaths, fail } from './contracts.mjs';
import { jsonSha256 } from './episode-candidate-schema.mjs';
import { packCandidateEvidence } from './key-evidence.mjs';
import { runParallelAssetMatching } from './parallel-asset-matching.mjs';
import { readScreenplayAgentPrompt } from './agent-prompt-resource.mjs';
import { runProjectNarrative } from './narrative-project.mjs';
import { readScreenplayPipelineState } from './state-store.mjs';
import { MergePartitionStore } from './first-merge-partition-store.mjs';
import { IdentitySealStore } from './identity-seal-store.mjs';
import { readEpisodeCandidateResults } from './episode-candidate-store.mjs';
import { IdentityReviewDraftStore } from './identity-review-store.mjs';
import { readBoundedImmutableJson } from './immutable-json-store-support.mjs';
import { assertSafeTargetChain } from '../software-workspace/path-safety.mjs';

const rootFor = (project) => join(dirname(screenplayPipelinePaths(project.projectRoot).formalAssets), 'asset-matching');
const readOptional = async (path) => {
  try { return await readBoundedImmutableJson(path, { errorCode: 'ASSET_MATCHING_STATE_INVALID', label: '资产匹配记录' }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
};

export const readMergeAnalysisProgress = async (project, document, run) => {
  const progress = await readOptional(join(rootFor(project), 'progress.json'));
  if (!progress || progress.sourceFingerprint !== document.sourceFingerprint
    || jsonSha256(progress.runFence) !== jsonSha256(run?.runFence)
    || !['matching', 'importance'].includes(progress.phase)
    || !['running', 'completed', 'failed'].includes(progress.state)
    || !['completedForms', 'totalForms', 'requests'].every(key => Number.isSafeInteger(progress[key]) && progress[key] >= 0)
    || progress.completedForms > progress.totalForms) return null;
  return { ...progress, state: ['cancelled', 'paused', 'pausing'].includes(run.lifecycle) ? run.lifecycle : progress.state };
};

export const readSeriesChoices = async (project) => {
  if (!normalizeSeriesSettings(project.seriesAssets).enabled) return null;
  const frozen = await readOptional(join(rootFor(project), 'series-review-snapshot.json'))
    ?? await readOptional(join(rootFor(project), 'series-snapshot.json'));
  if (!frozen?.snapshot) return null;
  return { entities: frozen.snapshot.entities, visuals: frozen.snapshot.visuals };
};

export const readSeriesNumberingContext = async (project) => {
  const settings = normalizeSeriesSettings(project.seriesAssets);
  if (!settings.enabled) return {};
  const frozen = await readOptional(join(rootFor(project), 'series-review-snapshot.json'))
    ?? await readOptional(join(rootFor(project), 'series-snapshot.json'));
  if (!frozen?.snapshot || jsonSha256(frozen.settings) !== jsonSha256(settings)) {
    fail('SERIES_SNAPSHOT_INVALID', '本季封存编号需要一致的系列快照');
  }
  return { seasonNumber: settings.seasonNumber, snapshot: frozen.snapshot };
};

export const refreshSeriesReviewSnapshot = async (workspace, project) => {
  const settings = normalizeSeriesSettings(project.seriesAssets);
  if (!settings.enabled) fail('SERIES_DISABLED', '当前项目未开启跨季管理');
  const original = await readOptional(join(rootFor(project), 'series-snapshot.json'));
  if (!original?.settings.enabled || jsonSha256(settings) !== jsonSha256(original.settings)) fail('SERIES_SNAPSHOT_INVALID', '独立项目不能通过刷新自动迁移入库');
  const snapshot = await new SeriesAssetLibrary(workspace.workspaceRoot).read(settings.seriesId);
  await writeJsonFileAtomic(join(rootFor(project), 'series-review-snapshot.json'), { ...original, snapshot });
};

export const preflightSeriesSeal = async (workspace, project, sourceRevision) => {
  if (!normalizeSeriesSettings(project.seriesAssets).enabled) return;
  const frozen = await readOptional(join(rootFor(project), 'series-review-snapshot.json'))
    ?? await readOptional(join(rootFor(project), 'series-snapshot.json'));
  if (!frozen?.settings.enabled) return;
  const current = await new SeriesAssetLibrary(workspace.workspaceRoot).read(frozen.settings.seriesId);
  const sealed = await new IdentitySealStore(project.projectRoot).readCurrent();
  if (sealed && jsonSha256(sealed.sourceDraft) === jsonSha256(sourceRevision)
    && current.seasons.some((season) => season.projectId === project.projectId && season.sealId === sealed.sealId)) return;
  const draft = await new IdentityReviewDraftStore(project.projectRoot).readRevision(sourceRevision);
  for (const asset of draft.assets) {
    if (asset.identity) await validateSeriesIdentity(project, asset.identity, asset.category);
  }
  const { document } = await readScreenplayPipelineState(project.projectRoot, project.projectId);
  const candidates = (await readEpisodeCandidateResults(project.projectRoot, document)).flatMap((item) => item.candidates);
  assertSeriesSnapshotCompatible(current, frozen.snapshot, draft.assets.map((asset) => {
    const candidate = candidates.find((item) => item.candidateId === asset.identity?.identityCandidateId);
    return { ...asset.identity, entityName: candidate?.entity?.name ?? candidate?.proposedName,
      aliases: candidates.filter((item) => asset.candidateIds.includes(item.candidateId)).flatMap((item) => [
        { name: item.entity?.name ?? item.proposedName }, ...(item.entity?.aliases ?? [])]) };
  }));
};

export const withSeriesSeal = (workspace, project, operation) => {
  const settings = normalizeSeriesSettings(project.seriesAssets);
  return settings.enabled ? withSeriesPublication(workspace.workspaceRoot, settings.seriesId, operation) : operation();
};

export const validateSeriesIdentity = async (project, identity, category) => {
  if (!identity?.entityId && !identity?.visualId) return;
  const choices = await readSeriesChoices(project);
  if (!choices?.entities.some((entity) => entity.entityId === identity.entityId)) fail('SERIES_ENTITY_INVALID', '实体不属于本次运行的系列库');
  if (category && !choices.entities.some((entity) => entity.entityId === identity.entityId && entity.category === category)) fail('SERIES_ENTITY_INVALID', '历史实体类别与本季资产不一致');
  if (identity.decision === 'reuse' && !choices.visuals.some((visual) => visual.visualId === identity.visualId
    && visual.entityId === identity.entityId && visual.version === identity.visualVersion)) fail('SERIES_VISUAL_INVALID', '视觉或版本不属于所选实体');
  if (identity.referenceVisualId && !choices.visuals.some((visual) => visual.visualId === identity.referenceVisualId
    && visual.entityId === identity.entityId && visual.version === identity.referenceVisualVersion && !visual.retired)) {
    fail('SERIES_REFERENCE_INVALID', '参考造型或版本不属于所选实体的已确认来源');
  }
};

export const freezeSeriesRun = async (workspace, project, sourceFingerprint) => {
  const root = rootFor(project);
  await assertSafeTargetChain(project.projectRoot, root, '资产匹配记录');
  const path = join(root, 'series-snapshot.json');
  const existing = await readOptional(path);
  if (existing) {
    if (existing.sourceFingerprint !== sourceFingerprint) fail('SERIES_SNAPSHOT_INVALID', '系列快照与原文版本不一致');
    return existing;
  }
  const settings = normalizeSeriesSettings(project.seriesAssets);
  const snapshot = settings.enabled ? await new SeriesAssetLibrary(workspace.workspaceRoot).snapshot(settings) : null;
  const value = { sourceFingerprint, settings, snapshot };
  await mkdir(root, { recursive: true });
  try { await publishJsonExclusive(path, value); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  return readOptional(path);
};

export const executeParallelMerge = async ({ workspace, project, invocation, control, runTurn, maximumConcurrentTasks = 12, runtimeConfig = null }) => {
  const { document } = await readScreenplayPipelineState(project.projectRoot, project.projectId);
  const frozen = await freezeSeriesRun(workspace, project, document.sourceFingerprint);
  const root = rootFor(project);
  const checkpointRoot = join(root, 'decisions');
  await mkdir(checkpointRoot, { recursive: true });
  const commit = control?.commit ?? (async operation => { await control?.assertCanStart?.(); return operation(); });
  let progress = { phase: 'matching', state: 'running', completedForms: 0, totalForms: 0, requests: 0,
    sourceFingerprint: document.sourceFingerprint, runFence: invocation.runFence, startedAt: new Date().toISOString() };
  const report = async update => {
    progress = { ...progress, ...update, updatedAt: new Date().toISOString() };
    await commit(() => writeJsonFileAtomic(join(root, 'progress.json'), progress));
  };
  await report({});
  const result = await runParallelAssetMatching({ invocation, control, runTurn, maximumConcurrentTasks,
    prompt: invocation.prompt,
    runtimeConfig,
    coveragePrompt: await readScreenplayAgentPrompt({ sharedAssetsRoot: workspace.sharedAssetsRoot, task: 'association_coverage' }),
    snapshot: frozen.snapshot, document,
    readCheckpoint: (key) => readOptional(join(checkpointRoot, `${key}.json`)),
    writeCheckpoint: (key, result) => commit(() => writeJsonFileAtomic(join(checkpointRoot, `${key}.json`), result))
  });
  await writeJsonFileAtomic(join(root, 'metrics.json'), result.metrics);
  await report({ phase: 'importance', totalForms: result.operations.length, startedAt: new Date().toISOString() });
  try {
    await runProjectNarrative({ projectRoot: project.projectRoot, document, sharedAssetsRoot: workspace.sharedAssetsRoot,
      candidateResults: invocation.episodeCandidateResults, operations: result.operations, onProgress: report, commit,
      control: { ...control, inputFingerprint: invocation.inputFingerprint, runFence: invocation.runFence }, runtimeConfig, maximumConcurrentTasks,
      runTurn: (input, taskControl = control) => runTurn({ ...input, runtimeConfig }, taskControl), assertActive: () => control?.assertCanStart?.() });
    await report({ state: 'completed', completedForms: result.operations.length });
  } catch (error) {
    await report({ state: 'failed' }).catch(() => {});
    throw error;
  }
  return { operations: result.operations };
};

export const publishSeriesSeal = async ({ workspace, project, document, productionAssets = null }) => {
  // A disabled project must not touch the series library, even if it has an older binding.
  if (!normalizeSeriesSettings(project.seriesAssets).enabled) return null;
  const frozen = await readOptional(join(rootFor(project), 'series-review-snapshot.json'))
    ?? await readOptional(join(rootFor(project), 'series-snapshot.json'));
  if (!frozen?.settings.enabled) return null; // Enabling after a sealed standalone run is not automatic migration.
  if (jsonSha256(normalizeSeriesSettings(project.seriesAssets)) !== jsonSha256(frozen.settings)) return null;
  const seal = await new IdentitySealStore(project.projectRoot).readCurrent();
  if (!seal) return null;
  const partition = (await new MergePartitionStore(project.projectRoot).readCommittedChain()).at(-1);
  const results = await readEpisodeCandidateResults(project.projectRoot, document);
  const candidates = results.flatMap((result) => result.candidates);
  const byId = new Map(candidates.map((candidate) => [candidate.candidateId, candidate]));
  const packed = packCandidateEvidence(candidates);
  const draft = await new IdentityReviewDraftStore(project.projectRoot).readRevision(seal.sourceDraft);
  const evidence = Object.fromEntries(Object.entries(packed.evidence).map(([id, record]) => {
    const { textId, ...source } = record;
    return [id, { ...source, text: packed.texts[textId] }];
  }));
  const assets = seal.assets.map((asset) => {
    const group = partition.groups.find((group) => jsonSha256([...group.candidateIds].sort()) === jsonSha256([...asset.candidateIds].sort()));
    const approvedIdentity = draft.assets.find((item) => item.draftAssetId === asset.draftAssetId)?.identity ?? group?.identity;
    // Human split/merge changes invalidate the machine reuse suggestion; never guess a new mapping.
    if (!approvedIdentity || approvedIdentity.decision === 'pending') {
      return { ...asset, decision: 'pending' };
    }
    const identity = approvedIdentity;
    const candidate = byId.get(identity.identityCandidateId);
    const relatives = draft.assets.filter((item) => item.identity?.identityCandidateId === identity.identityCandidateId)
      .flatMap((item) => item.candidateIds.map((id) => byId.get(id)));
    const aliases = new Map();
    for (const relative of relatives) {
      if (relative.entity?.name && relative.entity.name !== candidate.entity?.name) {
        aliases.set(relative.entity.name, { name: relative.entity.name,
          evidenceIds: packed.candidates.find((item) => item.candidateId === relative.candidateId).entity.evidenceIds,
          scope: { projectId: project.projectId, seasonNumber: frozen.settings.seasonNumber } });
      }
      const packedEntity = packed.candidates.find((item) => item.candidateId === relative.candidateId)?.entity;
      for (const alias of packedEntity?.aliases ?? []) aliases.set(alias.name, { ...alias,
        scope: { projectId: project.projectId, seasonNumber: frozen.settings.seasonNumber } });
    }
    const production = productionAssets?.find((item) => item.assetId === asset.assetId && item.category === asset.category);
    if (productionAssets && !production) fail('SERIES_PUBLICATION_MISMATCH', '已核定制作内容与封存编号不一致');
    return { ...asset, ...(production ? { assetName: production.assetName,
      scriptSetting: production.scriptSetting, productionNotes: production.productionNotes } : {}),
      ...identity, entityKey: identity.identityCandidateId,
      entityName: candidate.entity?.name ?? candidate.proposedName,
      aliases: [...aliases.values()],
      evidenceIds: packed.candidates.filter((item) => asset.candidateIds.includes(item.candidateId)).flatMap((item) => item.evidenceIds) };
  });
  const library = new SeriesAssetLibrary(workspace.workspaceRoot);
  await library.archiveSource(frozen.settings.seriesId, document);
  const usage = await library.publish({
    settings: frozen.settings, snapshot: frozen.snapshot, projectId: project.projectId,
    sealId: seal.sealId, assets, evidence
  });
  await writeJsonFileAtomic(join(rootFor(project), 'season-usage.json'), {
    ...usage, pendingAssetIds: assets.filter((asset) => asset.decision === 'pending').map((asset) => asset.assetId)
  });
  return usage;
};
