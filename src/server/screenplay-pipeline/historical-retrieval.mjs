import { SeriesAssetLibrary, normalizeSeriesSettings } from '../series-assets.mjs';
import { IdentitySealStore } from './identity-seal-store.mjs';
import { IdentityReviewDraftStore } from './identity-review-store.mjs';
import { MergePartitionStore } from './first-merge-partition-store.mjs';
import { readEpisodeCandidateResults } from './episode-candidate-store.mjs';
import { packCandidateEvidence, readEvidenceContext } from './key-evidence.mjs';
import { jsonSha256 } from './episode-candidate-schema.mjs';
import { fail } from './contracts.mjs';

const unique = values => [...new Set(values)];
const originSeason = (snapshot, visual) => visual.sourceSeasonNumber ?? Math.min(...(snapshot.seasons ?? [])
  .filter(season => season.assets.some(asset => asset.visualId === visual.visualId && asset.entityId === visual.entityId))
  .map(season => season.seasonNumber));
const sourceSeasons = snapshot => {
  const result = new Map();
  for (const entity of snapshot.entities ?? []) for (const fact of [...(entity.aliases ?? []),
    ...(entity.identityFacts ?? []), ...(entity.relationships ?? []), ...(entity.evidenceScopes ?? [])]) {
    if (!fact?.scope?.seasonNumber) continue;
    for (const id of fact.evidenceIds ?? []) {
      const fingerprint = snapshot.evidence?.[id]?.sourceFingerprint;
      if (fingerprint) result.set(fingerprint, Math.min(result.get(fingerprint) ?? Infinity, fact.scope.seasonNumber));
    }
  }
  for (const visual of snapshot.visuals ?? []) for (const id of visual.evidenceIds ?? []) {
    const fingerprint = snapshot.evidence?.[id]?.sourceFingerprint;
    if (fingerprint) result.set(fingerprint, Math.min(result.get(fingerprint) ?? Infinity, originSeason(snapshot, visual)));
  }
  return result;
};

export const historicalEvidenceIds = (entities = [], visuals = []) => unique([
  ...entities.flatMap(entity => [...(entity.evidenceIds ?? []), ...[...(entity.aliases ?? []),
    ...(entity.identityFacts ?? []), ...(entity.relationships ?? [])].flatMap(fact => fact.evidenceIds ?? [])]),
  ...visuals.flatMap(visual => [...(visual.evidenceIds ?? []), ...(visual.defaultAssessment?.evidenceIds ?? [])])
]);

// This is a query projection, never a replacement for the authority snapshot.
export function projectHistoricalSnapshot(snapshot, settings, { projectId = null } = {}) {
  if (!snapshot || !settings?.enabled) return null;
  const normalized = normalizeSeriesSettings(settings);
  if (snapshot.seriesId !== normalized.seriesId) fail('SERIES_SNAPSHOT_INVALID', '检索快照不属于当前系列');
  const seasonsBySource = sourceSeasons(snapshot);
  const before = season => Number.isSafeInteger(season) && season > 0 && season < normalized.seasonNumber;
  const evidence = Object.fromEntries(Object.entries(snapshot.evidence ?? {}).filter(([, quote]) => before(seasonsBySource.get(quote.sourceFingerprint))));
  const hasSourceSeason = fact => fact && typeof fact === 'object'
    && Number.isSafeInteger(fact.scope?.seasonNumber) && fact.scope.seasonNumber > 0;
  const allowedFact = fact => hasSourceSeason(fact) && before(fact.scope.seasonNumber)
    && (!fact.evidenceIds?.length || fact.evidenceIds.some(id => evidence[id]));
  const factProjection = fact => ({ ...fact,
    ...(fact.evidenceIds ? { evidenceIds: fact.evidenceIds.filter(id => evidence[id]) } : {}) });
  const visuals = (snapshot.visuals ?? []).filter(visual => before(originSeason(snapshot, visual))
    && visual.sourceProjectId !== projectId).map(visual => ({ ...visual,
      sourceSeasonNumber: originSeason(snapshot, visual), evidenceIds: (visual.evidenceIds ?? []).filter(id => evidence[id]) }));
  const ids = new Set(visuals.map(visual => visual.entityId));
  const retrievalUnavailable = structuredClone(snapshot.retrievalUnavailable ?? []);
  const entities = (snapshot.entities ?? []).filter(entity => ids.has(entity.entityId)).map(entity => {
    let needsSourceProjection = false;
    for (const field of ['aliases', 'identityFacts', 'relationships', 'evidenceScopes']) for (const fact of entity[field] ?? []) {
      if (hasSourceSeason(fact)) continue;
      needsSourceProjection = true;
      const missing = { entityId: entity.entityId, field, factHash: jsonSha256(fact), code: 'HISTORICAL_FACT_SCOPE_UNAVAILABLE' };
      if (!retrievalUnavailable.some(previous => jsonSha256(previous) === jsonSha256(missing))) retrievalUnavailable.push(missing);
    }
    return { ...entity, aliases: (entity.aliases ?? []).filter(allowedFact).map(factProjection),
      evidenceIds: (entity.evidenceIds ?? []).filter(id => evidence[id]),
      evidenceScopes: (entity.evidenceScopes ?? []).filter(allowedFact).map(factProjection),
      // Old generic markers do not prove that unscoped aliases/facts were
      // projected. Revisit only allowed prior seals; never infer their season
      // from the entity's oldest visual. The authority snapshot is untouched.
      factProjectionScopes: needsSourceProjection ? [] : (entity.factProjectionScopes ?? []).filter(allowedFact),
      ...(entity.identityFacts ? { identityFacts: entity.identityFacts.filter(allowedFact).map(factProjection) } : {}),
      ...(entity.relationships ? { relationships: entity.relationships.filter(allowedFact).map(factProjection) } : {}) };
  });
  const included = new Set(historicalEvidenceIds(entities, visuals));
  return { ...snapshot, entities, visuals,
    ...(retrievalUnavailable.length ? { retrievalUnavailable } : {}),
    seasons: (snapshot.seasons ?? []).filter(season => before(season.seasonNumber) && season.projectId !== projectId),
    evidence: Object.fromEntries(Object.entries(evidence).filter(([id]) => included.has(id))),
    retrievalScope: { seasonNumber: normalized.seasonNumber, projectId, authorityHash: jsonSha256(snapshot) } };
}

// Read only the exact adopted seal. Missing old source projects lower retrieval
// coverage; they do not authorize a new extraction or reading a newer draft.
export async function hydrateHistoricalFacts({ workspace, snapshot, entityIds = null }) {
  if (!snapshot || !workspace?.getProject) return snapshot;
  const result = structuredClone(snapshot), wanted = new Set(entityIds ?? result.entities.map(entity => entity.entityId));
  const library = new SeriesAssetLibrary(workspace.workspaceRoot);
  const loaded = new Map();
  result.retrievalUnavailable ??= [];
  for (const season of result.seasons ?? []) {
    const bindings = season.assets.filter(binding => {
      const entity = result.entities.find(entity => entity.entityId === binding.entityId);
      return wanted.has(binding.entityId) && entity && (!Object.hasOwn(entity, 'identityFacts')
        || !Object.hasOwn(entity, 'relationships') || !entity.factProjectionScopes?.some(marker =>
          marker.scope.projectId === season.projectId && marker.scope.sealId === season.sealId));
    });
    if (!bindings.length) continue;
    const key = `${season.projectId}:${season.sealId}`;
    try {
      if (!loaded.has(key)) loaded.set(key, (async () => {
        const project = await workspace.getProject(season.projectId);
        const seal = await new IdentitySealStore(project.projectRoot).readRevision(season.sealId);
        if (!seal) throw Object.assign(new Error('来源锁定记录缺失'), { code: 'HISTORICAL_SOURCE_UNAVAILABLE' });
        const draft = await new IdentityReviewDraftStore(project.projectRoot).readArchivedRevision(seal.sourceDraft);
        const partition = await new MergePartitionStore(project.projectRoot).readArchivedRevision(seal.sourcePartition);
        if (!draft || !partition || partition.partitionHash !== seal.sourcePartition.partitionHash) {
          throw Object.assign(new Error('来源归属版本不一致'), { code: 'HISTORICAL_SOURCE_UNAVAILABLE' });
        }
        const sourceFingerprint = partition.sourceFingerprint;
        if (!sourceFingerprint) throw Object.assign(new Error('来源剧本版本缺失'), { code: 'HISTORICAL_SOURCE_UNAVAILABLE' });
        const archived = await library.readSource(result.seriesId, sourceFingerprint);
        const candidates = (await readEpisodeCandidateResults(project.projectRoot, archived)).flatMap(item => item.candidates);
        return { seal, draft, candidates, packed: packCandidateEvidence(candidates) };
      })());
      const { seal, draft, candidates, packed } = await loaded.get(key);
      const byId = new Map(candidates.map(candidate => [candidate.candidateId, candidate]));
      const scope = { projectId: season.projectId, seasonNumber: season.seasonNumber, sealId: season.sealId };
      const assignments = bindings.map(binding => {
        const asset = seal.assets.find(asset => asset.assetId === binding.assetId);
        const confirmed = draft.assets.find(row => row.draftAssetId === asset?.draftAssetId);
        const entity = result.entities.find(entity => entity.entityId === binding.entityId);
        if (!confirmed || !entity) throw Object.assign(new Error('来源归属记录缺失'), { code: 'HISTORICAL_SOURCE_UNAVAILABLE' });
        const members = confirmed.candidateIds.map(id => byId.get(id)).filter(Boolean);
        if (members.length !== confirmed.candidateIds.length) {
          throw Object.assign(new Error('来源候选不完整'), { code: 'HISTORICAL_SOURCE_UNAVAILABLE' });
        }
        return { entity, members };
      });
      for (const { entity, members } of assignments) {
        for (const field of ['aliases', 'identityFacts', 'relationships']) {
          const facts = members.flatMap(member => {
            const source = packed.candidates.find(row => row.candidateId === member.candidateId)?.entity;
            return [...(source?.[field] ?? []), ...(field === 'aliases' && source?.name && source.name !== entity.name
              ? [{ name: source.name, evidenceIds: source.evidenceIds ?? [] }] : [])];
          })
            .map(fact => {
              if (field !== 'relationships') return { ...fact, scope };
              const { targetLocalId, ...rest } = fact;
              const targetCandidates = new Set(candidates.filter(candidate => candidate.entity?.localId === targetLocalId).map(candidate => candidate.candidateId));
              const targets = new Set(seal.assets.filter(row => row.candidateIds.some(id => targetCandidates.has(id)))
                .map(row => season.assets.find(item => item.assetId === row.assetId)?.entityId).filter(Boolean));
              return { ...rest, targetEntityId: targets.size === 1 ? [...targets][0] : null, scope };
            });
          entity[field] = [...new Map([...(entity[field] ?? []), ...facts].map(fact => [jsonSha256(fact), fact])).values()];
        }
        entity.evidenceIds = unique([...(entity.evidenceIds ?? []), ...members.flatMap(member =>
          packed.candidates.find(row => row.candidateId === member.candidateId)?.entity.evidenceIds ?? [])]);
        entity.evidenceScopes ??= [];
        entity.evidenceScopes.push({ evidenceIds: members.flatMap(member =>
          packed.candidates.find(row => row.candidateId === member.candidateId)?.entity.evidenceIds ?? []), scope });
        entity.factProjectionScopes ??= [];
        if (!entity.factProjectionScopes.some(marker => marker.scope.projectId === scope.projectId && marker.scope.sealId === scope.sealId)) {
          entity.factProjectionScopes.push({ scope });
        }
      }
      for (const [id, { textId, ...quote }] of Object.entries(packed.evidence)) result.evidence[id] = { ...quote, text: packed.texts[textId] };
    } catch (error) {
      if (!['ENOENT', 'MISSING_SOURCE', 'PROJECT_NOT_FOUND', 'IDENTITY_SEAL_STATE_INVALID', 'IDENTITY_REVIEW_STATE_INVALID',
        'SERIES_SOURCE_INVALID', 'HISTORICAL_SOURCE_UNAVAILABLE', 'EPISODE_CANDIDATE_STATE_INVALID',
        'MERGE_PARTITION_STATE_INVALID', 'MERGE_PARTITION_NOT_FOUND', 'IDENTITY_REVIEW_REVISION_NOT_FOUND',
        'EPISODE_CANDIDATE_INVALID', 'EPISODE_CANDIDATE_SOURCE_MISMATCH'].includes(error.code)) throw error;
      result.retrievalUnavailable.push({ projectId: season.projectId, sealId: season.sealId, code: error.code });
    }
  }
  return result;
}

export function createHistoricalContextReader({ workspaceRoot, settings, snapshot }) {
  const library = new SeriesAssetLibrary(workspaceRoot), archives = new Map();
  const allowed = new Set(Object.values(snapshot?.evidence ?? {}).map(quote => quote.sourceFingerprint));
  return async request => {
    if (!settings?.enabled || snapshot?.seriesId !== settings.seriesId || !allowed.has(request.sourceFingerprint)) {
      fail('EVIDENCE_SOURCE_INVALID', '历史补证不属于本轮已冻结的系列来源');
    }
    if (!archives.has(request.sourceFingerprint)) archives.set(request.sourceFingerprint,
      library.readSource(settings.seriesId, request.sourceFingerprint));
    let document;
    try { document = await archives.get(request.sourceFingerprint); }
    catch (error) {
      if (!['ENOENT', 'SERIES_SOURCE_INVALID'].includes(error.code) && !(error instanceof SyntaxError)) throw error;
      throw Object.assign(new Error('已冻结的历史原文当前不可用；不能据此确认或排除身份关系'), {
        code: 'HISTORICAL_SOURCE_UNAVAILABLE', sourceKind: 'historical',
        sourceFingerprint: request.sourceFingerprint, episodeIndex: request.episodeIndex,
        sceneIndex: request.sceneIndex, reasonCode: error.code ?? 'SERIES_SOURCE_INVALID'
      });
    }
    return readEvidenceContext({ document, episodeIndex: request.episodeIndex, sceneIndex: request.sceneIndex });
  };
}
