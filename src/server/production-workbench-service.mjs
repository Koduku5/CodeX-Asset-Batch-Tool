import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { readCurrentFormalAssets } from './screenplay-pipeline/current-formal-assets.mjs';
import { IdentityReviewDraftStore } from './screenplay-pipeline/identity-review-store.mjs';
import { IdentitySealStore } from './screenplay-pipeline/identity-seal-store.mjs';
import { MergePartitionStore } from './screenplay-pipeline/first-merge-partition-store.mjs';
import { WorldOverviewStore } from './screenplay-pipeline/world-overview-store.mjs';
import { inspectScreenplayPipelineState } from './screenplay-pipeline/state-store.mjs';
import { readEpisodeCandidateResults } from './screenplay-pipeline/episode-candidate-store.mjs';
import { readNarrativeCatalog } from './screenplay-pipeline/narrative-project.mjs';
import { readImportedIdentity, readIdentityJson } from './asset-identity-storage.mjs';
import { canonicalProjectRoot } from './gallery/path-safety.mjs';
import { resolveProjectScreenplayRoot } from './project-storage/layout.mjs';
import { screenplayStoragePaths } from '../../engine/scripts/lib/project-storage-layout.mjs';
import { emptyImportance } from '../../engine/scripts/lib/asset-importance.mjs';
import { workbenchEvidence } from './production-workbench-evidence.mjs';
import { projectWorkbenchReview, unavailableWorkbenchReview } from './production-workbench-review.mjs';
import { reviewedFormalReference } from './gallery/modern-formal-identity.mjs';
import { readProductionContentView } from './production-workbench-content.mjs';
import { requireSeriesRetrievalSnapshot } from './screenplay-pipeline/historical-retrieval.mjs';

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const stableEntity = (projectId, key) => `entity-${digest([projectId, key]).slice(0, 32)}`;
const baseAsset = (asset, index) => ({ key: asset.draftAssetId ?? asset.assetId,
  assetId: asset.assetId ?? null, draftAssetId: asset.draftAssetId ?? null,
  assetName: asset.assetName, category: asset.category, sourceOrder: asset.sourceOrder ?? index + 1,
  scriptSetting: asset.scriptSetting ?? '', productionNotes: asset.productionNotes ?? '' });

async function readExternal(project, formal) {
  const imported = await readImportedIdentity(project);
  return formal.document.assets.map((asset, index) => {
    const row = imported?.value.rows.find((item) => item.assetId === asset.assetId);
    const entity = row?.status === 'confirmed' ? imported.value.entities.find((item) => item.entityId === row.entityId) : null;
    return { ...baseAsset(asset, index), candidateIds: [], candidates: [], identity: null, entityId: entity?.entityId ?? stableEntity(project.projectId, asset.assetId),
      entityName: entity?.subjectName ?? asset.assetName, isReuse: false,
      aliases: [], occurrences: [], scriptEvidence: [], importanceEvidence: [], importance: asset.importance ?? emptyImportance(),
      evidenceUnavailableReason: '外部资产表未提供可核验的剧本证据，不关联此前分析的同名或同编号条目。' };
  });
}

async function readSource(project, draft, seal) {
  try {
    const state = await inspectScreenplayPipelineState(project.projectRoot, project.projectId);
    if (!state) return { candidates: [], document: null, reason: '尚无可核验的规范化剧本。' };
    const partitionStore = new MergePartitionStore(project.projectRoot);
    const reference = seal?.sourcePartition ?? draft?.sourcePartition;
    const partition = reference ? await partitionStore.readRevision(reference.revisionId) : await partitionStore.readCurrent();
    if (partition && (partition.sourceFingerprint !== state.document.sourceFingerprint
      || reference && partition.partitionHash !== reference.partitionHash)) {
      return { candidates: [], document: state.document, reason: '资产归并记录与当前剧本版本不一致，暂不关联原文证据。' };
    }
    const results = await readEpisodeCandidateResults(project.projectRoot, state.document);
    const candidates = results.flatMap((item) => item.candidates);
    return { candidates, episodeResultCount: results.length, document: state.document, partition, reason: null };
  } catch (error) {
    if (!['EPISODE_CANDIDATE_STATE_INVALID', 'SCREENPLAY_STATE_INVALID'].includes(error.code)) throw error;
    return { candidates: [], document: null, reason: '已保存候选的原文或位置校验失败，暂不显示未核验的证据。' };
  }
}

// A complete merge can be inspected before the user starts human review.
// This projection never creates a review draft or advances a pipeline stage.
const partitionAssets = (partition, byCandidate) => (partition?.groups ?? []).map((group) => ({
  draftAssetId: `draft-${group.groupId}`, category: group.category, candidateIds: group.candidateIds,
  assetName: byCandidate.get(group.referenceCandidateId)?.proposedName ?? '来源候选不可用', identity: group.identity,
  ...(group.defaultAssessment ? { defaultAssessment: structuredClone(group.defaultAssessment) } : {}),
  scriptSetting: [...new Set(group.candidateIds.map((id) => byCandidate.get(id)?.scriptSetting).filter(Boolean))].join('\n\n')
}));

export async function readProductionWorkbenchSource(inputProject, { workspaceRoot } = {}) {
  const project = { ...inputProject, projectRoot: await canonicalProjectRoot(inputProject.projectRoot) };
  const cacheRoot = await resolveProjectScreenplayRoot(project.projectRoot);
  const storage = screenplayStoragePaths(cacheRoot);
  // Inspect production authority first: an external import may intentionally
  // coexist with an abandoned, even invalid, internal analysis.
  const formal = await readCurrentFormalAssets(project.projectRoot);
  const external = await readIdentityJson(project.projectRoot, storage.externalAssetRegistration);
  if (external.exists && !formal) throw Object.assign(new Error('外部资产表登记对应的正式清单缺失，请恢复该清单。'),
    { code: 'FORMAL_ASSETS_STATE_INVALID', status: 409 });
  if (external.exists && formal) {
    const assets = await readExternal(project, formal);
    return { schemaVersion: 1, projectId: project.projectId, sourceKind: 'external',
      externalRegistration: external.value,
      revision: formal.sha256, formalRevision: formal.sha256, sourceFingerprint: null,
      assets, worldOverview: null, review: unavailableWorkbenchReview() };
  }
  const seal = await new IdentitySealStore(project.projectRoot).readCurrent();
  const draftStore = new IdentityReviewDraftStore(project.projectRoot);
  const draft = seal ? await draftStore.readRevision(seal.sourceDraft) : await draftStore.readCurrent();
  const source = await readSource(project, draft, seal);
  const byCandidate = new Map(source.candidates.map((item) => [item.candidateId, item]));
  const unsealed = draft?.assets ?? partitionAssets(source.partition, byCandidate);
  const rows = formal?.document.assets ?? seal?.assets ?? unsealed;
  const matchingRoot = join(cacheRoot, 'asset-matching');
  const savedFrozen = (await readIdentityJson(project.projectRoot, join(matchingRoot, 'series-review-snapshot.json'))).value
    ?? (await readIdentityJson(project.projectRoot, join(matchingRoot, 'series-snapshot.json'))).value;
  const frozen = savedFrozen?.sourceFingerprint === source.document?.sourceFingerprint
    ? { ...savedFrozen, snapshot: requireSeriesRetrievalSnapshot(savedFrozen) } : null;
  const seasonUsage = (await readIdentityJson(project.projectRoot, join(matchingRoot, 'season-usage.json'))).value;
  const catalog = source.document ? await readNarrativeCatalog(project.projectRoot) : null;
  const projectedAssets = rows.map((asset, index) => {
    const sealed = seal?.assets.find((item) => item.assetId === asset.assetId && item.category === asset.category);
    const reviewed = unsealed.find((item) => item.draftAssetId === (asset.draftAssetId ?? sealed?.draftAssetId));
    const candidateIds = reviewed?.candidateIds ?? sealed?.candidateIds ?? asset.candidateIds ?? [];
    const candidates = candidateIds.map((id) => byCandidate.get(id)).filter(Boolean);
    const identity = reviewed?.identity ?? asset.identity;
    const owner = byCandidate.get(identity?.identityCandidateId ?? candidateIds[0]);
    const binding = seasonUsage?.sealId === seal?.sealId
      ? seasonUsage?.assets.find((item) => item.assetId === asset.assetId) : null;
    const entityId = binding?.entityId || identity?.entityId || stableEntity(project.projectId,
      owner?.entity?.localId ?? identity?.identityCandidateId ?? asset.draftAssetId ?? asset.assetId);
    const isReuse = identity?.decision === 'reuse';
    const historical = isReuse && frozen && frozen.sourceFingerprint === source.document?.sourceFingerprint
      ? frozen.snapshot?.visuals.find((item) => item.visualId === identity.visualId
        && item.entityId === identity.entityId && item.version === identity.visualVersion) : null;
    const defaultAssessment = isReuse ? historical?.defaultAssessment : reviewed?.defaultAssessment;
    const reason = source.reason ?? (!candidateIds.length ? '当前生产条目没有已确认的剧本候选关联。'
      : candidates.length !== candidateIds.length ? '条目的部分来源候选缺失，暂不显示不完整的证据。' : null);
    return { ...baseAsset({ ...asset, draftAssetId: asset.draftAssetId ?? sealed?.draftAssetId }, index), entityId,
      candidateIds, identity: identity ?? null,
      ...(defaultAssessment ? { defaultAssessment } : {}),
      ...reviewedFormalReference(identity, frozen?.snapshot),
      candidates: candidates.map((candidate) => ({ candidateId: candidate.candidateId, assetName: candidate.proposedName,
        category: candidate.category, scriptSetting: candidate.scriptSetting,
        ...workbenchEvidence({ asset: { candidateIds: [candidate.candidateId] }, candidates: [candidate],
          document: source.document, catalog: null, unavailableReason: reason }) })),
      entityName: frozen?.snapshot?.entities.find((item) => item.entityId === entityId)?.name
        ?? owner?.entity?.name ?? owner?.proposedName ?? asset.assetName,
      isReuse, ...(historical ? { assetName: historical.name, scriptSetting: historical.scriptSetting ?? '',
        productionNotes: historical.productionNotes ?? asset.productionNotes ?? '' } : {}),
      ...workbenchEvidence({ asset: { ...asset, candidateIds, importanceStale: reviewed?.importanceStale }, candidates, document: source.document, catalog,
        unavailableReason: reason }) };
  });
  const assets = projectWorkbenchPersonFacts(projectedAssets, source.candidates, source.document, source.reason);
  const world = await new WorldOverviewStore(project.projectRoot).readCurrent();
  const worldOverview = world && world.sourceFingerprint === source.document?.sourceFingerprint
    && world.sourceSeal.sealId === seal?.sealId && world.sourceSeal.sealHash === seal?.sealHash
    ? { text: world.content, genre: world.genre, revision: world.worldHash } : null;
  return { schemaVersion: 1, projectId: project.projectId,
    sourceFingerprint: source.document?.sourceFingerprint ?? null, formalRevision: formal?.sha256 ?? null,
    sourceKind: formal ? 'formal' : seal ? 'seal' : rows.length ? 'draft' : 'empty',
    revision: rows.length ? digest([formal?.sha256, seal?.sealHash, draft?.draftHash, source.partition?.partitionHash,
      catalog?.inputHash, worldOverview?.revision]) : null, assets, worldOverview,
    review: await projectWorkbenchReview({ draft, unsealed, source, assets, frozen, catalog, sealed: Boolean(seal || formal), workspaceRoot }) };
}

export async function readProductionWorkbench(project, options = {}) {
  const source = await readProductionWorkbenchSource(project, options);
  return (await readProductionContentView(project, source)).data;
}
import { projectWorkbenchPersonFacts } from './production-workbench-person-facts.mjs';
