import { SeriesAssetLibrary, normalizeSeriesSettings } from '../series-assets.mjs';
import { readEvidenceContext } from './key-evidence.mjs';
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
      sourceSeasonNumber: originSeason(snapshot, visual), isDefault: visual.defaultAssessment?.status === 'default',
      evidenceIds: (visual.evidenceIds ?? []).filter(id => evidence[id]) }));
  const ids = new Set(visuals.map(visual => visual.entityId));
  const retrievalUnavailable = structuredClone(snapshot.retrievalUnavailable ?? []);
  const entities = (snapshot.entities ?? []).filter(entity => ids.has(entity.entityId)).map(entity => {
    for (const field of ['aliases', 'identityFacts', 'relationships', 'evidenceScopes']) for (const fact of entity[field] ?? []) {
      if (hasSourceSeason(fact)) continue;
      const missing = { entityId: entity.entityId, field, factHash: jsonSha256(fact), code: 'HISTORICAL_FACT_SCOPE_UNAVAILABLE' };
      if (!retrievalUnavailable.some(previous => jsonSha256(previous) === jsonSha256(missing))) retrievalUnavailable.push(missing);
    }
    return { ...entity, aliases: (entity.aliases ?? []).filter(allowedFact).map(factProjection),
      evidenceIds: (entity.evidenceIds ?? []).filter(id => evidence[id]),
      evidenceScopes: (entity.evidenceScopes ?? []).filter(allowedFact).map(factProjection),
      // Unsupported unscoped facts remain explicit gaps. They cannot invalidate
      // completed source projections or trigger automatic format migration.
      factProjectionScopes: (entity.factProjectionScopes ?? []).filter(allowedFact),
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

export function requireSeriesRetrievalSnapshot(frozen) {
  if (!frozen || !Object.hasOwn(frozen, 'retrievalSnapshot')
    || frozen.settings?.enabled && (!frozen.retrievalSnapshot
      || frozen.retrievalSnapshot.seriesId !== frozen.settings.seriesId)) {
    fail('SERIES_SNAPSHOT_INVALID', '当前系列快照缺少有效检索投影，请重新分析');
  }
  return frozen.retrievalSnapshot;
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
