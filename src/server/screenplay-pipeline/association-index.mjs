import { jsonSha256 } from './episode-candidate-schema.mjs';

export const ASSOCIATION_INDEX_VERSION = 1;
export const normalizeAssociationText = value => String(value ?? '').normalize('NFKC').trim().toLocaleLowerCase();
const unique = values => [...new Set(values.filter(Boolean))];
const originWeight = { source: 1, name: 0.9, fact: 0.8, extension: 0.65, derived: 0.5, production: 0.35 };
const channels = ['fact_phrase', 'source_bigram', 'source_trigram'];
const tokens = (text, channel) => {
  const normalized = normalizeAssociationText(text);
  if (channel === 'fact_phrase') return unique([
    ...(normalized.length <= 80 ? [normalized] : []),
    ...normalized.split(/[\s\p{P}\p{S}]+/u).filter(part => part.length >= 2 && part.length <= 80)
  ]);
  const size = channel === 'source_bigram' ? 2 : 3;
  return unique((normalized.match(/[\p{Script=Han}]+|[a-z0-9]+/gu) ?? []).flatMap(part => {
    const chars = [...part];
    return Array.from({ length: Math.max(0, chars.length - size + 1) }, (_, offset) => chars.slice(offset, offset + size).join(''));
  }));
};
const sourceKey = quote => jsonSha256({ sourceFingerprint: quote.sourceFingerprint ?? quote.historicalEvidenceId ?? null,
  episodeIndex: quote.episodeIndex ?? null, sceneIndex: quote.sceneIndex ?? null,
  sourceSpan: quote.sourceSpan ?? null, text: quote.text });

// This is a disposable local index. Only the query ledger is durable authority;
// retrieval terms never become screenplay evidence or an identity conclusion.
export function buildAssociationIndex({ directory, clues, candidates = [], snapshot = null, revisionId = null }) {
  const byCandidate = new Map(candidates.map(candidate => [candidate.candidateId, candidate]));
  const records = directory.map(entry => {
    const facts = new Map();
    const add = (factId, text, origin, clueIds = [], qualification = '') => {
      if (!text?.trim()) return;
      const fact = facts.get(factId) ?? { factId, expressions: [], clueIds: [], qualifications: [] };
      const key = `${origin}:${normalizeAssociationText(text)}`;
      if (!fact.expressions.some(expression => expression.key === key)) fact.expressions.push({ key, text, origin });
      fact.clueIds = unique([...fact.clueIds, ...clueIds]);
      fact.qualifications = unique([...fact.qualifications, qualification]);
      facts.set(factId, fact);
    };
    const ownClues = clues.filter(clue => clue.candidateIds.includes(entry.candidateId));
    for (const clue of ownClues) add(sourceKey(clue), clue.text, 'source', [clue.clueId]);
    const candidate = byCandidate.get(entry.candidateId);
    if (candidate) {
      for (const hint of candidate.entity?.retrievalHints ?? []) {
        // An unsupported extension is not even an index input.
        const anchors = ownClues.filter(clue => (hint.evidence ?? []).some(quote => quote.text === clue.text
          && quote.sceneIndex === clue.sceneIndex));
        for (const anchor of anchors) for (const phrase of hint.searchPhrases ?? []) {
          add(sourceKey(anchor), phrase, 'extension', [anchor.clueId], hint.qualification ?? '');
        }
      }
      for (const fact of [...(candidate.entity?.identityFacts ?? []), ...(candidate.entity?.relationships ?? [])]) {
        for (const anchor of ownClues.filter(clue => (fact.evidence ?? []).some(quote => quote.text === clue.text
          && quote.sceneIndex === clue.sceneIndex))) add(sourceKey(anchor), fact.statement ?? `${fact.targetName} ${fact.relation}`,
          'fact', [anchor.clueId], fact.qualification ?? '');
      }
    } else if (entry.kind === 'historical') {
      const entity = snapshot?.entities?.find(item => item.entityId === entry.entityId);
      for (const fact of [...(entity?.identityFacts ?? []), ...(entity?.relationships ?? [])]) {
        const anchors = ownClues.filter(clue => (fact.evidenceIds ?? []).includes(clue.historicalEvidenceId));
        for (const anchor of anchors) add(sourceKey(anchor), fact.statement ?? `${fact.targetName} ${fact.relation}`,
          'fact', [anchor.clueId], fact.qualification ?? '');
      }
      for (const visual of snapshot?.visuals ?? []) if (visual.entityId === entry.entityId) {
        // Adopted production text can find an old asset, but cannot prove identity.
        for (const [field, value] of [['scriptSetting', visual.scriptSetting], ['productionNotes', visual.productionNotes]]) {
          add(`production:${visual.visualId}:${field}`, value, 'production');
        }
      }
    }
    const recordNames = unique([entry.name, ...(entry.aliases ?? [])].map(normalizeAssociationText));
    for (const name of recordNames) add(`name:${entry.candidateId}`, name, 'name');
    return { candidateId: entry.candidateId, category: entry.category, kind: entry.kind ?? 'current',
      names: recordNames, facts: [...facts.values()] };
  });
  const names = new Map(), postings = Object.fromEntries(channels.map(channel => [channel, new Map()]));
  for (const record of records) {
    for (const name of record.names) {
      if (!names.has(name)) names.set(name, new Set());
      names.get(name).add(record.candidateId);
    }
    for (const fact of record.facts) for (const expression of fact.expressions) for (const channel of channels) {
      for (const token of tokens(expression.text, channel)) {
        const index = postings[channel];
        if (!index.has(token)) index.set(token, []);
        index.get(token).push({ candidateId: record.candidateId, factId: fact.factId, origin: expression.origin,
          expressionKey: expression.key, clueIds: fact.clueIds, qualifications: fact.qualifications });
      }
    }
  }
  return { version: ASSOCIATION_INDEX_VERSION,
    revisionId: revisionId ?? jsonSha256({ version: ASSOCIATION_INDEX_VERSION, directory, clues, records }),
    records, names, postings };
}

const compatible = (left, right) => left === right || ['characters', 'extras'].includes(left) && ['characters', 'extras'].includes(right);
const ranked = hits => [...hits.values()].sort((a, b) => b.score - a.score || a.candidateId.localeCompare(b.candidateId));
const selectedWithTies = (hits, count) => {
  if (hits.length <= count) return hits;
  const boundary = hits[count - 1].score;
  return hits.filter(hit => hit.score >= boundary);
};
const summaryHit = hit => ({ candidateId: hit.candidateId, score: hit.score, reasons: hit.reasons });

export function queryAssociationIndex(index, { candidateId = null, event = null, clues = [], wave = 0,
  enhanced = false, requiredTargetIds = [], searchPhrases = [] } = {}) {
  if (!Number.isSafeInteger(wave) || wave < 0 || wave > 2) throw new TypeError('association wave must be 0, 1, or 2');
  const focus = index.records.find(record => record.candidateId === candidateId);
  if (!focus && !event) throw new TypeError('association query requires a known candidate or an event');
  const names = focus?.names ?? unique((event.participants ?? []).map(participant => normalizeAssociationText(participant.name)));
  const facts = [...(focus?.facts ?? clues.map(clue => ({ factId: sourceKey(clue), clueIds: [clue.clueId],
    expressions: [{ key: `source:${clue.text}`, text: clue.text, origin: 'source' }] })))];
  const derivedPhrases = unique(searchPhrases.map(normalizeAssociationText));
  if (derivedPhrases.length) facts.push({ factId: `derived:${candidateId ?? event.eventId}`, clueIds: [],
    expressions: derivedPhrases.map(text => ({ key: `derived:${text}`, text, origin: 'derived' })) });
  const byId = new Map(index.records.map(record => [record.candidateId, record]));
  const relevant = id => id !== candidateId && (!focus || compatible(focus.category, byId.get(id)?.category));
  const mandatory = new Map();
  const require = (id, reason) => {
    if (id === candidateId) return;
    if (!byId.has(id)) throw Object.assign(new Error(`明确检索目标不存在：${id}`), { code: 'MATCHING_RETRIEVAL_TARGET_INVALID' });
    const hit = mandatory.get(id) ?? { candidateId: id, score: 1, reasons: [] };
    if (!hit.reasons.some(previous => JSON.stringify(previous) === JSON.stringify(reason))) hit.reasons.push(reason);
    mandatory.set(id, hit);
  };
  for (const id of requiredTargetIds) require(id, { kind: 'explicit_target' });
  for (const name of names) for (const id of index.names.get(name) ?? []) if (relevant(id)) require(id, { kind: 'name', term: name });
  // This channel is exact, exhaustive, and independent of descriptive ranking.
  // A relationship naming somebody is a retrieval opportunity, not a merge edge.
  const sourceTexts = facts.flatMap(fact => fact.expressions.filter(expression => expression.origin === 'source')
    .map(expression => ({ text: normalizeAssociationText(expression.text), clueIds: fact.clueIds })));
  for (const [name, ids] of index.names) for (const source of sourceTexts) if (source.text.includes(name)) {
    for (const id of ids) if (relevant(id)) require(id, { kind: 'source_name', term: name, clueIds: source.clueIds });
  }
  const queryKind = candidateId ? 'candidate' : 'event';
  const focusId = candidateId ?? event.eventId;
  const strength = enhanced || derivedPhrases.length || !focus || ['characters', 'extras'].includes(focus.category) ? 'enhanced' : 'basic';
  const count = [8, 16, 32][wave];
  const queries = [];
  const addQuery = (channel, hits, unlimited = false) => {
    const selected = unlimited ? hits : selectedWithTies(hits, count);
    const inspectedIds = new Set(selected.map(hit => hit.candidateId));
    const queryBasis = { queryKind, focusId, channel, wave, strength, names, facts,
      requiredTargetIds: [...requiredTargetIds].sort(), searchPhrases: derivedPhrases };
    const queryId = `query-${jsonSha256(queryBasis).slice(0, 24)}`;
    const dependencyProof = jsonSha256({ queryBasis, requiredTargets: [...mandatory.keys()].sort(),
      inspected: selected.map(hit => ({ candidateId: hit.candidateId,
        materialHash: jsonSha256(byId.get(hit.candidateId)) })).sort((a, b) => a.candidateId.localeCompare(b.candidateId)) });
    queries.push({ queryId, revisionId: index.revisionId, queryKind, focusId, channel, wave, strength,
      dependencyProof, searchPhrases: derivedPhrases.map(text => ({ text, origin: 'derived' })),
      limit: unlimited ? null : count, requiredTargetIds: [...mandatory.keys()].sort(),
      totalHits: hits.length, inspected: selected.map(summaryHit),
      uninspected: hits.filter(hit => !inspectedIds.has(hit.candidateId)).map(summaryHit),
      inspectionMeaning: 'materialized_for_review_not_yet_model_reviewed' });
  };
  addQuery('names_and_explicit_targets', ranked(mandatory), true);
  // Non-people always get lexical name similarity. Their full factual expansion
  // is enabled only by a concrete ambiguity or explicit directed request.
  const queryFacts = strength === 'enhanced' ? facts : names.map(name => ({ factId: `name:${name}`, clueIds: [],
    expressions: [{ key: `name:${name}`, text: name, origin: 'name' }] }));
  for (const channel of channels) {
    const pairs = new Map();
    for (const fact of queryFacts) for (const expression of fact.expressions) {
      const expressions = new Map();
      for (const token of tokens(expression.text, channel)) {
        const entries = index.postings[channel].get(token) ?? [];
        const df = new Set(entries.map(entry => entry.candidateId)).size;
        const idf = Math.log(1 + index.records.length / Math.max(1, df));
        for (const entry of entries) {
          if (!relevant(entry.candidateId)) continue;
          const key = JSON.stringify([entry.candidateId, entry.factId, entry.expressionKey]);
          const hit = expressions.get(key) ?? { candidateId: entry.candidateId, factId: entry.factId,
            origin: entry.origin, clueIds: entry.clueIds, qualifications: entry.qualifications, score: 0, terms: [] };
          hit.score += idf * originWeight[expression.origin] * originWeight[entry.origin];
          hit.terms.push(token); expressions.set(key, hit);
        }
      }
      for (const hit of expressions.values()) {
        const key = JSON.stringify([fact.factId, hit.candidateId]);
        const previous = pairs.get(key);
        // Synonyms from one fact are alternatives, not independent evidence.
        if (!previous || hit.score > previous.score) pairs.set(key, { ...hit, queryFactId: fact.factId,
          queryOrigin: expression.origin, queryClueIds: fact.clueIds, queryQualifications: fact.qualifications ?? [] });
      }
    }
    const hits = new Map();
    for (const hit of pairs.values()) {
      const value = hits.get(hit.candidateId) ?? { candidateId: hit.candidateId, score: 0, reasons: [] };
      value.score += hit.score;
      value.reasons.push({ kind: 'lexical', queryFactId: hit.queryFactId, targetFactId: hit.factId,
        queryOrigin: hit.queryOrigin, targetOrigin: hit.origin, terms: unique(hit.terms),
        queryClueIds: hit.queryClueIds, targetClueIds: hit.clueIds,
        queryQualifications: hit.queryQualifications, targetQualifications: hit.qualifications ?? [] });
      hits.set(hit.candidateId, value);
    }
    for (const hit of hits.values()) hit.score = Math.round(hit.score * 1e8) / 1e8;
    addQuery(channel, ranked(hits));
  }
  return { queries, requiredTargetIds: [...mandatory.keys()],
    candidateIds: unique(queries.flatMap(query => query.inspected.map(hit => hit.candidateId))) };
}

export const associationQuerySummary = query => {
  const { revisionId, uninspected, ...summary } = query;
  return { ...summary, uninspectedCount: uninspected.length,
    inspected: query.inspected.map(({ candidateId, reasons }) => ({ candidateId,
      reasons: reasons.map(({ queryFactId, targetFactId, ...reason }) => reason) })) };
};
