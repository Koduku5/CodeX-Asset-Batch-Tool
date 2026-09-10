import { compileMatchingSourceFragments } from './matching-source-fragments.mjs';

// Short references apply only to one physical coverage request. The durable
// ledger retains full IDs, positions, channel ranks and exact source mappings.
export function compactCoverageWireInput(input, references = null) {
  const candidates = new Map((input.directory ?? []).map((item, index) => [item.candidateId, `C${index + 1}`]));
  const clues = new Map((input.clues ?? []).map((item, index) => [item.clueId, `Q${index + 1}`]));
  const events = new Map((input.events ?? []).map((item, index) => [item.eventId, `V${index + 1}`]));
  const sources = new Map();
  const candidateFields = new Set(['candidateId', 'identityCandidateId', 'referenceCandidateId', 'leftCandidateId', 'rightCandidateId']);
  const visit = (value, field = '') => {
    if (field === 'sourceFingerprint' && typeof value === 'string') {
      if (!sources.has(value)) sources.set(value, `S${sources.size + 1}`);
      return sources.get(value);
    }
    if (candidateFields.has(field)) return candidates.get(value) ?? value;
    if (field === 'candidateIds') return value.map(id => candidates.get(id) ?? id);
    if (field === 'focusId') return candidates.get(value) ?? events.get(value) ?? value;
    if (field === 'clueId') return clues.get(value) ?? value;
    if (['clueIds', 'handledClueIds', 'sourceClueIds', 'targetClueIds', 'evidenceClueIds'].includes(field)) return value.map(id => clues.get(id) ?? id);
    if (field === 'eventId') return events.get(value) ?? value;
    if (Array.isArray(value)) return value.map(item => visit(item));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).filter(([key]) => !['sourceSpan', 'inputFingerprint', 'rulesFingerprint'].includes(key))
      .map(([key, item]) => [key, visit(item, key)]));
  };
  const queries = new Map();
  for (const query of input.retrievalQueries ?? []) {
    const item = queries.get(query.focusId) ?? { focusId: query.focusId, channels: {}, uninspected: {} };
    item.channels[query.channel] = query.candidateIds ?? query.inspected?.map(hit => hit.candidateId) ?? [];
    if (query.uninspectedCount) item.uninspected[query.channel] = query.uninspectedCount;
    queries.set(query.focusId, item);
  }
  const source = compileMatchingSourceFragments({
    texts: Object.fromEntries((input.clues ?? []).map(clue => [clues.get(clue.clueId), clue.text])),
    evidence: Object.fromEntries((input.clues ?? []).map(clue => [clue.clueId, {
      ...clue, textId: clues.get(clue.clueId) }]))
  });
  const compact = visit({ ...input,
    // Coverage reads each complete original event excerpt. Its derived plot
    // summary remains in the narrative store/importance input, avoiding a
    // second paraphrase of the very same passage in identity discovery.
    events: (input.events ?? []).map(({ summary, ...event }) => event),
    clues: (input.clues ?? []).map(({ text, ...clue }) => ({ ...clue, textId: clues.get(clue.clueId) })),
    texts: source.texts, ...(source.sourceFragments ? { sourceFragments: source.sourceFragments } : {}),
    retrievalQueries: [...queries.values()].map(item => ({
    focusId: item.focusId, channels: Object.fromEntries(Object.entries(item.channels)
      .map(([channel, ids]) => [channel, ids.map(id => candidates.get(id) ?? id)])),
    ...(Object.keys(item.uninspected).length ? { uninspected: item.uninspected } : {}) })),
    // Channels already identify every inspected pair. Qualifiers and non-source
    // origins remain explicit; repeated endpoint lists are available in clues.
    retrievalMatches: (input.retrievalMatches ?? []).filter(match => match.qualifications?.length
      || match.sourceKinds?.some(origin => ['production', 'extension', 'derived'].includes(origin)))
      .map(({ sourceClueIds, targetClueIds, ...match }) => match) });
  const qualifications = new Map();
  const matches = compact.retrievalMatches.map(match => [match.focusId, match.candidateId,
    (match.qualifications ?? []).map(text => {
      if (!qualifications.has(text)) qualifications.set(text, `P${qualifications.size + 1}`);
      return qualifications.get(text);
    }), match.sourceKinds ?? []]);
  compact.retrievalMatchColumns = ['leftId', 'rightId', 'qualificationIds', 'sourceKinds'];
  // Opposite-direction queries can carry the identical pair qualification.
  // Its scope is both endpoints; query directions remain in retrievalQueries.
  compact.retrievalMatches = [...new Map(matches.map(([left, right, ids, origins]) => {
    const pair = [left, right].sort();
    const row = [...pair, [...ids].sort(), [...origins].sort()];
    return [JSON.stringify(row), row];
  })).values()];
  const originSets = new Map();
  for (const row of compact.retrievalMatches) {
    const key = JSON.stringify(row[3]);
    if (!originSets.has(key)) originSets.set(key, `O${originSets.size + 1}`);
    row[3] = originSets.get(key);
  }
  compact.retrievalOriginSets = Object.fromEntries([...originSets].map(([key, id]) => [id, JSON.parse(key)]));
  compact.qualifications = Object.fromEntries([...qualifications].map(([text, id]) => [id, text]));
  const targetSets = new Map();
  for (const query of compact.retrievalQueries) for (const [channel, ids] of Object.entries(query.channels)) {
    const key = JSON.stringify(ids);
    if (!targetSets.has(key)) targetSets.set(key, `R${targetSets.size + 1}`);
    query.channels[channel] = targetSets.get(key);
  }
  compact.retrievalTargetSets = Object.fromEntries([...targetSets].map(([key, id]) => [id, JSON.parse(key)]));
  const channelCodes = { n: 'names_and_explicit_targets', p: 'fact_phrase', b: 'source_bigram', t: 'source_trigram' };
  const codes = Object.fromEntries(Object.entries(channelCodes).map(([code, name]) => [name, code]));
  compact.retrievalChannels = channelCodes;
  for (const query of compact.retrievalQueries) {
    query.channels = Object.fromEntries(Object.entries(query.channels).map(([name, value]) => [codes[name] ?? name, value]));
    if (query.uninspected) query.uninspected = Object.fromEntries(Object.entries(query.uninspected).map(([name, value]) => [codes[name] ?? name, value]));
  }
  for (const field of ['directory', 'focus', 'clues', 'events', 'retrievalQueries']) {
    const entries = compact[field] ?? [];
    const columns = [...new Set(entries.flatMap(entry => Object.keys(entry)))];
    compact[`${field}Columns`] = columns;
    compact[field] = entries.map(entry => columns.map(column => entry[column] ?? null));
  }
  if (references) {
    for (const [field, map] of Object.entries({ candidates, clues, events, sources })) {
      references[field] = Object.fromEntries([...map].map(([id, short]) => [short, id]));
    }
  }
  return compact;
}
