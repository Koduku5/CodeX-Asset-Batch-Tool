import { jsonSha256 } from './episode-candidate-schema.mjs';
import { fail } from './contracts.mjs';
import { reviseDirectoryEntities, directoryUnion } from './directory-entity-revisions.mjs';
import { directoryVisualObservations } from './directory-visual-scope.mjs';
import { directoryWithSeries } from './directory-series-context.mjs';
import { directoryPersonName } from './person-visual-name.mjs';

// A directory is part of the immutable episode receipt: there is no second
// mutable file whose publication could expose assets without their narrative.
export const buildEpisodeAssetDirectory = (result, previous = null, seriesSnapshot = null, { namingVersion = 2 } = {}) => {
  if (![1, 2].includes(namingVersion)) fail('EPISODE_CANDIDATE_STATE_INVALID', '未知目录命名版本');
  if ((previous?.revision ?? null) !== result.previousRevision
    || previous && previous.sourceFingerprint !== result.sourceFingerprint) {
    fail('EPISODE_DIRECTORY_CONFLICT', '本集提交使用的前序目录已变化');
  }
  const context = directoryWithSeries(previous, seriesSnapshot, result.sourceFingerprint);
  const revised = reviseDirectoryEntities(result, context);
  revised.entities = revised.entities.filter(entity => entity.redirectTo || revised.bindings.some(binding => binding.entityId === entity.entityId));
  const entities = new Map(revised.entities.map(entity => [entity.entityId, entity]));
  const visuals = [];
  const bindings = new Map(revised.bindings.map(binding => [binding.candidateId, binding]));
  for (const candidate of revised.assertions) {
    const { entityId, visualId } = bindings.get(candidate.candidateId);
    const entity = entities.get(entityId);
    const occurrenceFacts = candidate.occurrenceFacts.map(fact => ({ ...fact, episodeIndex: candidate.episodeIndex }));
    const existing = visuals.find(visual => visual.visualId === visualId);
    const observations = directoryVisualObservations(candidate);
    if (existing) {
      existing.candidateIds.push(candidate.candidateId);
      existing.occurrenceFacts = directoryUnion(existing.occurrenceFacts, occurrenceFacts);
      existing.evidence = directoryUnion(existing.evidence, candidate.keyEvidence ?? []);
      existing.observations.push(...observations);
      existing.visualDescription = [...new Set(existing.observations.flatMap(item => item.description.split(/\r?\n/u)).filter(Boolean))].join('\n');
      continue;
    }
    const historical = context?.visuals.find(visual => visual.visualId === visualId)?.seriesVisual;
    const sourceVisual = historical ? seriesSnapshot?.visuals.find(visual => visual.visualId === historical.visualId
      && visual.entityId === historical.entityId && visual.version === historical.version) : null;
    visuals.push({ visualId, entityId, category: candidate.category, label: candidate.proposedName,
      ...(historical ? { seriesVisual: historical } : {}),
      assetName: sourceVisual?.name ?? (['characters', 'extras'].includes(candidate.category)
        ? `${entity.name}【${candidate.proposedName}】` : candidate.proposedName),
      candidateIds: [candidate.candidateId], scriptSetting: candidate.scriptSetting,
      visualDescription: candidate.visualDescription ?? '',
      evidence: candidate.keyEvidence ?? [], occurrenceFacts, observations });
  }
  if (namingVersion >= 2) for (const visual of visuals) Object.assign(visual, directoryPersonName(visual, entities.get(visual.entityId),
    revised.assertions.filter(candidate => visual.candidateIds.includes(candidate.candidateId))));
  const data = { version: namingVersion, sourceFingerprint: result.sourceFingerprint,
    committedEpisodes: (previous?.committedEpisodes ?? 0) + 1, episodeIndex: result.episodeIndex,
    ...revised, visuals, seriesSnapshotHash: seriesSnapshot ? jsonSha256(seriesSnapshot) : null,
    narrativeEvents: [...(previous?.narrativeEvents ?? []), ...result.checkpoints.flatMap(checkpoint => checkpoint.narrativeEvents ?? [])] };
  return { ...data, revision: jsonSha256(data) };
};

export const validateEpisodeDirectoryReceipt = (result) => {
  const { revision, ...data } = result.directory ?? {};
  if (!Array.isArray(result.laneCheckpoints)
    || result.laneCheckpoints.length !== result.checkpoints.length
    || result.laneCheckpoints.some((checkpoint, index) => jsonSha256({ ...checkpoint, directoryRevision: result.previousRevision }) !== jsonSha256(result.checkpoints[index]))
    || result.checkpoints.some(checkpoint => checkpoint.directoryRevision !== result.previousRevision)
    || revision !== jsonSha256(data) || data.sourceFingerprint !== result.sourceFingerprint
    || data.episodeIndex !== result.episodeIndex || !Array.isArray(data.entities) || !Array.isArray(data.visuals)
    || !Array.isArray(data.narrativeEvents)) {
    fail('EPISODE_CANDIDATE_STATE_INVALID', '目录提交缺少可信分类结果或完整目录资料');
  }
};
