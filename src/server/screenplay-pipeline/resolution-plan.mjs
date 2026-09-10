import { jsonSha256 } from './episode-candidate-schema.mjs';
import { compactMatchingInput, compactCoverageWireInput } from './matching-input.mjs';
import { buildAssociationIndex, queryAssociationIndex, associationQuerySummary } from './association-index.mjs';

// Scheduling estimates, not semantic limits. Oversized indivisible work is still
// dispatched intact; only an actual model capacity failure can stop it.
export const RESOLUTION_REQUEST_TARGET_BYTES = 48_000;
const bytes = value => Buffer.byteLength(JSON.stringify(value));
export const historicalDirectoryId = entityId => `history:${entityId}`;

export function buildAssociationDirectory(candidates, contexts = {}, narrativeEvents = [], eventContexts = {}, snapshot = null, options = {}) {
  const clues = new Map();
  const directory = candidates.map(candidate => {
    const quotes = [...(candidate.entity?.evidence ?? []),
      ...(candidate.entity?.aliases ?? []).flatMap(alias => alias.evidence ?? []),
      ...(candidate.entity?.identityFacts ?? []).flatMap(fact => fact.evidence ?? []),
      ...(candidate.entity?.relationships ?? []).flatMap(fact => fact.evidence ?? []),
      ...(candidate.entity?.retrievalHints ?? []).flatMap(hint => hint.evidence ?? []),
      ...(candidate.keyEvidence ?? []), ...(candidate.scriptSettingEvidence ?? [])];
    const refs = [];
    for (const quote of quotes) {
      const key = jsonSha256({ source: candidate.sourceFingerprint, episodeIndex: candidate.episodeIndex,
        sceneIndex: quote.sceneIndex, sourceSpan: quote.sourceSpan, text: quote.text });
      let clue = clues.get(key);
      if (!clue) {
        clue = { clueId: `G${key.slice(0, 24)}`, sourceFingerprint: candidate.sourceFingerprint, sourceSpan: quote.sourceSpan, episodeIndex: candidate.episodeIndex,
          sceneIndex: quote.sceneIndex, text: quote.text, candidateIds: [] };
        clues.set(key, clue);
      }
      if (!clue.candidateIds.includes(candidate.candidateId)) clue.candidateIds.push(candidate.candidateId);
      if (!refs.includes(clue.clueId)) refs.push(clue.clueId);
    }
    return { candidateId: candidate.candidateId, category: candidate.category, episodeIndex: candidate.episodeIndex,
      name: candidate.entity?.name ?? candidate.proposedName,
      aliases: (candidate.entity?.aliases ?? []).filter(alias => alias.evidence?.length).map(alias => alias.name), clueIds: refs };
  });
  for (const [candidateId, supplied] of Object.entries(contexts)) for (const context of supplied) {
    const key = jsonSha256(context); let clue = clues.get(key);
    if (!clue) {
      clue = { clueId: `G${key.slice(0, 24)}`, sourceFingerprint: context.sourceFingerprint, sourceSpan: context.sourceSpan,
        episodeIndex: context.episodeIndex, sceneIndex: context.sceneIndex,
        text: context.text, candidateIds: [] };
      clues.set(key, clue);
    }
    if (!clue.candidateIds.includes(candidateId)) clue.candidateIds.push(candidateId);
    const item = directory.find(entry => entry.candidateId === candidateId);
    if (item && !item.clueIds.includes(clue.clueId)) item.clueIds.push(clue.clueId);
  }
  const events = narrativeEvents.map(event => {
    const clueIds = [];
    for (const quote of [...event.evidence, ...event.participants.flatMap(participant => participant.evidence)]) {
      const key = jsonSha256({ source: event.sourceFingerprint, episodeIndex: event.episodeIndex,
        sceneIndex: quote.sceneIndex, sourceSpan: quote.sourceSpan, text: quote.text });
      let clue = clues.get(key);
      if (!clue) {
        clue = { clueId: `G${key.slice(0, 24)}`, sourceFingerprint: event.sourceFingerprint, sourceSpan: quote.sourceSpan, episodeIndex: event.episodeIndex,
          sceneIndex: quote.sceneIndex, text: quote.text, candidateIds: [] };
        clues.set(key, clue);
      }
      if (!clueIds.includes(clue.clueId)) clueIds.push(clue.clueId);
    }
    for (const context of eventContexts[event.eventId] ?? []) {
      const key = jsonSha256(context); let clue = clues.get(key);
      if (!clue) {
        clue = { clueId: `G${key.slice(0, 24)}`, sourceFingerprint: context.sourceFingerprint, sourceSpan: context.sourceSpan, episodeIndex: context.episodeIndex,
          sceneIndex: context.sceneIndex, text: context.text, candidateIds: [] };
        clues.set(key, clue);
      }
      if (!clueIds.includes(clue.clueId)) clueIds.push(clue.clueId);
    }
    return { eventId: event.eventId, episodeIndex: event.episodeIndex, summary: event.summary,
      participants: event.participants.map(({ name, role }) => ({ name, role })), clueIds };
  });
  for (const entity of snapshot?.entities ?? []) {
    const candidateId = historicalDirectoryId(entity.entityId);
    const evidenceIds = new Set([...(entity.evidenceIds ?? []),
      ...(entity.aliases ?? []).flatMap(alias => alias.evidenceIds ?? []),
      ...(entity.identityFacts ?? []).flatMap(fact => fact.evidenceIds ?? []),
      ...(entity.relationships ?? []).flatMap(fact => fact.evidenceIds ?? []),
      ...(snapshot.visuals ?? []).filter(visual => visual.entityId === entity.entityId).flatMap(visual => visual.evidenceIds ?? [])]);
    const clueIds = [];
    for (const evidenceId of evidenceIds) {
      const quote = snapshot.evidence?.[evidenceId];
      if (!quote?.text) continue;
      const key = jsonSha256({ kind: 'historical', evidenceId, quote });
      let clue = clues.get(key);
      if (!clue) {
        clue = { ...quote, clueId: `G${key.slice(0, 24)}`, historicalEvidenceId: evidenceId,
          historical: true, candidateIds: [] };
        clues.set(key, clue);
      }
      if (!clue.candidateIds.includes(candidateId)) clue.candidateIds.push(candidateId);
      clueIds.push(clue.clueId);
    }
    directory.push({ candidateId, entityId: entity.entityId, kind: 'historical',
      category: entity.category, name: entity.name,
      aliases: (entity.aliases ?? []).map(alias => typeof alias === 'string' ? alias : alias.name), clueIds });
  }
  if (new Set([...clues.values()].map(clue => clue.clueId)).size !== clues.size) {
    throw Object.assign(new Error('关联原文短引用冲突，停止以保留准确来源'), { code: 'MATCHING_CLUE_ID_COLLISION' });
  }
  if (new Set(directory.map(item => item.candidateId)).size !== directory.length) throw new Error('关联目录身份重复');
  const material = { directory, clues: [...clues.values()], events };
  return { ...material, retrievalIndex: buildAssociationIndex({ ...material, candidates, snapshot,
    revisionId: options.revisionId ?? options.candidateSnapshotId }), retrievalLedger: {} };
}

export function coveragePages(index, focusIds = index.directory.filter(item => item.kind !== 'historical').map(item => item.candidateId), targetBytes = RESOLUTION_REQUEST_TARGET_BYTES,
  eventIds = (index.events ?? []).map(event => event.eventId), options = {}) {
  index.retrievalIndex ??= buildAssociationIndex(index);
  index.retrievalLedger ??= {};
  const byId = new Map(index.directory.map(entry => [entry.candidateId, entry]));
  const byClue = new Map(index.clues.map(clue => [clue.clueId, clue]));
  const materialize = (focus, events, retrieval) => {
    for (const query of retrieval.queries) index.retrievalLedger[query.queryId] = query;
    const ids = new Set([...focus.map(item => item.candidateId), ...retrieval.candidateIds]);
    const clueIds = new Set([...focus.flatMap(item => item.clueIds), ...events.flatMap(event => event.clueIds),
      ...[...ids].flatMap(id => byId.get(id)?.clueIds ?? [])]);
    return { directory: [...ids].map(id => {
      const { clueIds: unused, ...entry } = byId.get(id); return entry;
    }), focus, events, clues: [...clueIds].map(id => byClue.get(id)),
    retrievalQueries: retrieval.queries.map(associationQuerySummary),
    retrievalMaterials: index.retrievalIndex.records.filter(record => ids.has(record.candidateId)).flatMap(record =>
      record.facts.flatMap(fact => fact.expressions.filter(expression => expression.origin === 'production')
        .map(expression => ({ candidateId: record.candidateId, origin: 'production', text: expression.text })))) };
  };
  const merge = (left, right) => {
    if (!left) return right;
    const keyed = (values, key) => [...new Map(values.map(value => [value[key], value])).values()];
    return { directory: keyed([...left.directory, ...right.directory], 'candidateId'), focus: [...left.focus, ...right.focus],
      events: [...left.events, ...right.events], clues: keyed([...left.clues, ...right.clues], 'clueId'),
      retrievalQueries: [...left.retrievalQueries, ...right.retrievalQueries],
      retrievalMaterials: [...new Map([...left.retrievalMaterials, ...right.retrievalMaterials].map(value => [JSON.stringify(value), value])).values()] };
  };
  const pages = [];
  const sizes = [];
  const add = item => {
    let best = null;
    for (let position = 0; position < pages.length; position++) {
      const combined = merge(pages[position], item);
      const size = bytes(compactCoverageWireInput(compactCoverageInput(combined)));
      if (size <= targetBytes && (!best || size - sizes[position] < best.increment)) {
        best = { position, combined, size, increment: size - sizes[position] };
      }
    }
    if (best) { pages[best.position] = best.combined; sizes[best.position] = best.size; }
    else { pages.push(item); sizes.push(bytes(compactCoverageWireInput(compactCoverageInput(item)))); }
  };
  for (const candidateId of focusIds) {
    const entry = byId.get(candidateId);
    if (!entry || entry.kind === 'historical') throw new TypeError('coverage focus must be a current candidate');
    const retrieval = queryAssociationIndex(index.retrievalIndex, { candidateId, wave: options.waveByFocus?.[candidateId] ?? options.wave ?? 0,
      enhanced: (options.enhancedIds ?? []).includes(candidateId), requiredTargetIds: options.requiredTargets?.[candidateId] ?? [],
      searchPhrases: options.searchPhrasesByCandidate?.[candidateId] ?? [] });
    add(materialize([{ candidateId, clueIds: entry.clueIds }], [], retrieval));
  }
  for (const eventId of eventIds) {
    const event = index.events.find(item => item.eventId === eventId);
    if (!event) throw new TypeError('coverage event does not exist');
    const retrieval = queryAssociationIndex(index.retrievalIndex, { event, clues: event.clueIds.map(id => byClue.get(id)),
      wave: options.waveByFocus?.[eventId] ?? options.wave ?? 0, enhanced: true, requiredTargetIds: options.requiredTargets?.[eventId] ?? [],
      searchPhrases: options.searchPhrasesByCandidate?.[eventId] ?? [] });
    add(materialize([], [event], retrieval));
  }
  return pages;
}

export function planResolutionRequests(tasks, targetBytes = RESOLUTION_REQUEST_TARGET_BYTES, index = { directory: [] }) {
  const measure = members => estimateResolutionRequest(members, index).totalBytes;
  const weighted = tasks.map(task => ({ task, size: measure([task]) }));
  weighted.sort((a, b) => b.size - a.size || a.task.taskId.localeCompare(b.task.taskId));
  const bins = [];
  for (const { task, size } of weighted) {
    const bin = bins.filter(item => measure([...item.tasks, task]) <= targetBytes).sort((a, b) => a.size - b.size)[0];
    if (bin) { bin.tasks.push(task); bin.size = measure(bin.tasks); }
    else bins.push({ tasks: [task], size });
  }
  return bins.map(bin => bin.tasks);
}

export function estimateResolutionRequest(tasks, index) {
  const inputBytes = bytes(compactMatchingInput(compileResolutionPacket(tasks, index)));
  const outputReserveBytes = tasks.reduce((sum, task) => sum + (task.validation.members?.length ?? 0) * 300, 0);
  return { inputBytes, outputReserveBytes, totalBytes: inputBytes + outputReserveBytes,
    method: 'UTF-8 compiled business input plus engineering output reserve (300 bytes per candidate); not tokens' };
}

// Host tasks retain dependency proofs and complete query accounting. The model
// only needs the material actually selected and a compact explanation of why.
// Unlike compactMatchingInput, this encoder intentionally keeps exact source
// fingerprints: coverage may request a historical scene using that identity.
export function compactCoverageInput(input) {
  if (!Array.isArray(input.retrievalQueries) || input.retrievalQueries.some(query => !Array.isArray(query.inspected))) return input;
  const unique = values => [...new Set(values.filter(Boolean))];
  const matches = new Map();
  const retrievalQueries = input.retrievalQueries.filter(query => query.inspected.length || query.uninspectedCount
    || query.channel === 'names_and_explicit_targets').map(query => {
    for (const hit of query.inspected) {
      const key = `${query.focusId}\0${hit.candidateId}`;
      const match = matches.get(key) ?? { focusId: query.focusId, candidateId: hit.candidateId,
        sourceKinds: [], reasonKinds: [], sourceClueIds: [], targetClueIds: [], qualifications: [] };
      for (const reason of hit.reasons) {
        match.reasonKinds = unique([...match.reasonKinds, reason.kind]);
        match.sourceKinds = unique([...match.sourceKinds, reason.queryOrigin, reason.targetOrigin,
          ...(['name', 'source_name'].includes(reason.kind) ? [reason.kind === 'name' ? 'name' : 'source'] : [])]);
        match.sourceClueIds = unique([...match.sourceClueIds, ...(reason.queryClueIds ?? reason.clueIds ?? [])]);
        match.targetClueIds = unique([...match.targetClueIds, ...(reason.targetClueIds ?? [])]);
        match.qualifications = unique([...match.qualifications, ...(reason.queryQualifications ?? []), ...(reason.targetQualifications ?? [])]);
      }
      matches.set(key, match);
    }
    return { queryId: query.queryId, channel: query.channel, focusId: query.focusId,
      candidateIds: query.inspected.map(hit => hit.candidateId), uninspectedCount: query.uninspectedCount };
  });
  return { ...input, retrievalQueries, retrievalMatches: [...matches.values()].map(match => Object.fromEntries(
    Object.entries(match).filter(([, value]) => !Array.isArray(value) || value.length))) };
}

export function compileResolutionPacket(tasks, index) {
  const texts = {}, evidence = {}, historicalEvidence = {};
  const cases = tasks.map(task => {
    const { texts: localTexts, evidence: localEvidence, historicalEvidence: oldEvidence, ...input } = task.input;
    Object.assign(texts, localTexts); Object.assign(evidence, localEvidence); Object.assign(historicalEvidence, oldEvidence);
    return { taskId: task.taskId, ...input };
  });
  const directoryIds = new Set(cases.flatMap(item => [
    ...(item.candidates ?? []).map(candidate => candidate.candidateId),
    ...(item.associations ?? []).flatMap(edge => [edge.leftCandidateId, edge.rightCandidateId]),
    ...(item.historicalEntities ?? []).map(entity => historicalDirectoryId(entity.entityId)),
    ...(item.directory ?? []).map(entry => entry.candidateId)
  ]));
  return { directory: index.directory.filter(item => directoryIds.has(item.candidateId)).map(({ clueIds, ...item }) => item),
    cases, texts, evidence, historicalEvidence };
}
