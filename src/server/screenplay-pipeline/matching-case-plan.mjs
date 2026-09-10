import { packCandidateEvidence } from './key-evidence.mjs';
import { fail } from './contracts.mjs';
import { canAssignCandidateCategory, matchingDomain } from './actor-classification.mjs';
import { historicalDirectoryId } from './resolution-plan.mjs';
import { historicalEvidenceIds } from './historical-retrieval.mjs';

const normalize = (value) => value.normalize('NFKC').trim().toLocaleLowerCase();
const namesOf = (candidate) => [candidate.entity?.name ?? candidate.proposedName,
  ...(candidate.entity?.aliases ?? []).map((alias) => alias.name)].map(normalize).filter(Boolean);

// Connected components are comparison envelopes, NEVER identity equivalence classes.
export const buildRelatedMatchTasks = (candidates, snapshot = null, narrativeEvents = [], associations = []) => {
  const parent = candidates.map((_, index) => index);
  const find = (index) => { while (parent[index] !== index) { parent[index] = parent[parent[index]]; index = parent[index]; } return index; };
  const union = (left, right) => { parent[find(left)] = find(right); };
  const indexes = new Map();
  const evidencedAliases = new Set(candidates.flatMap((candidate) => (candidate.entity?.aliases ?? [])
    .filter((alias) => alias.evidence?.length).map((alias) => `${matchingDomain(candidate)}:${normalize(alias.name)}`)));
  for (const [index, candidate] of candidates.entries()) {
    const keys = [...namesOf(candidate).map((name) => `${matchingDomain(candidate)}:name:${name}`),
      `${candidate.category}:episode:${candidate.episodeIndex}:local:${candidate.entity?.localId ?? candidate.candidateId}`];
    for (const name of [candidate.entity?.name ?? candidate.proposedName, ...(candidate.entity?.aliases ?? []).map((alias) => alias.name)]) {
      if (evidencedAliases.has(`${matchingDomain(candidate)}:${normalize(name)}`)) keys.push(`${matchingDomain(candidate)}:evidenced-alias:${normalize(name)}`);
    }
    for (const key of keys) {
      if (indexes.has(key)) union(index, indexes.get(key));
      else indexes.set(key, index);
    }
  }
  // Quotations stay in the global coverage input. Name co-occurrence in a
  // relationship is not a host-selected identity comparison edge.
  const byId = new Map(candidates.map((candidate, index) => [candidate.candidateId, index]));
  const historyById = new Map((snapshot?.entities ?? []).map(entity => [historicalDirectoryId(entity.entityId), entity.entityId]));
  const historyComparisons = new Map();
  for (const edge of associations) {
    if (historyById.has(edge.leftCandidateId) || historyById.has(edge.rightCandidateId)) {
      const currentId = historyById.has(edge.leftCandidateId) ? edge.rightCandidateId : edge.leftCandidateId;
      if (!byId.has(currentId)) fail('MATCHING_ASSOCIATION_INVALID', '历史关联必须涉及当前候选');
      const historyId = historyById.has(edge.leftCandidateId) ? edge.leftCandidateId : edge.rightCandidateId;
      if (historyComparisons.has(historyId)) union(byId.get(currentId), historyComparisons.get(historyId));
      else historyComparisons.set(historyId, byId.get(currentId));
      continue;
    }
    if (!byId.has(edge.leftCandidateId) || !byId.has(edge.rightCandidateId)) fail('MATCHING_ASSOCIATION_INVALID', '关联涉及未知候选');
    union(byId.get(edge.leftCandidateId), byId.get(edge.rightCandidateId));
  }
  // Reusing the same retrieved historical entity is a shared undecided constraint.
  // Compare these candidates together before choosing identities or visual reuse.
  for (const [index, candidate] of candidates.entries()) {
    const names = new Set(namesOf(candidate));
    const identityText = normalize([...(candidate.entity?.evidence ?? []),
      ...(candidate.entity?.aliases ?? []).flatMap(alias => alias.evidence ?? [])].map(quote => quote.text).join('\n'));
    for (const entity of snapshot?.entities ?? []) {
      if (!canAssignCandidateCategory(candidate, entity.category)
        || ![entity.name, ...(entity.aliases ?? []).map(alias => typeof alias === 'string' ? alias : alias.name)]
          .some(name => names.has(normalize(name)) || Boolean(name) && identityText.includes(normalize(name)))) continue;
      const historyId = historicalDirectoryId(entity.entityId);
      if (historyComparisons.has(historyId)) union(index, historyComparisons.get(historyId));
      else historyComparisons.set(historyId, index);
    }
  }
  const groups = new Map();
  // Evidenced names and model-requested comparisons define these envelopes;
  // related events remain context, never an automatic identity decision.
  for (const [index, candidate] of candidates.entries()) {
    const key = find(index);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(candidate);
  }
  const tasks = [...groups.values()].map((members) => {
    const memberIds = new Set(members.map(member => member.candidateId));
    const selectedHistory = new Set(associations.flatMap(edge => memberIds.has(edge.leftCandidateId)
      ? [historyById.get(edge.rightCandidateId)] : memberIds.has(edge.rightCandidateId) ? [historyById.get(edge.leftCandidateId)] : []));
    const names = new Set(members.flatMap(namesOf));
    const identityText = normalize(members.flatMap(member => [
      ...(member.entity?.evidence ?? []), ...(member.entity?.aliases ?? []).flatMap(alias => alias.evidence ?? [])
    ]).map(quote => quote.text).join('\n'));
    const historicalEntities = (snapshot?.entities ?? []).filter((entity) => members.some((candidate) => canAssignCandidateCategory(candidate, entity.category))
      && (selectedHistory.has(entity.entityId) || [entity.name, ...entity.aliases.map((alias) => typeof alias === 'string' ? alias : alias.name)]
        .some((name) => names.has(normalize(name)) || Boolean(name) && identityText.includes(normalize(name)))));
    const ids = new Set(historicalEntities.map((entity) => entity.entityId));
    const historicalVisuals = (snapshot?.visuals ?? []).filter((visual) => ids.has(visual.entityId) && !visual.retired);
    const identityQuotes = members.flatMap((candidate) => [
      ...(candidate.entity?.evidence ?? []), ...(candidate.entity?.aliases ?? []).flatMap((alias) => alias.evidence),
      ...(candidate.keyEvidence ?? candidate.occurrenceFacts)
    ].map((quote) => ({ ...quote, episodeIndex: candidate.episodeIndex, sourceFingerprint: candidate.sourceFingerprint })));
    const relatedEvents = narrativeEvents.filter((event) =>
      [...event.evidence, ...event.participants.flatMap((participant) => participant.evidence)]
        .some((quote) => identityQuotes.some((anchor) => anchor.sourceFingerprint === event.sourceFingerprint
          && anchor.episodeIndex === event.episodeIndex && anchor.sceneIndex === quote.sceneIndex
          && anchor.sourceSpan.startByte < quote.sourceSpan.endByte && quote.sourceSpan.startByte < anchor.sourceSpan.endByte)));
    const packed = packCandidateEvidence(members, { includeOccurrences: false, narrativeEvents: relatedEvents });
    const historicalEvidence = Object.fromEntries(historicalEvidenceIds(historicalEntities, historicalVisuals)
      .filter(id => snapshot?.evidence?.[id]).map(id => [id, snapshot.evidence[id]]));
    const input = { ...packed, historicalEntities, historicalVisuals, historicalEvidence };
    return { members, input };
  });
  return tasks;
};
