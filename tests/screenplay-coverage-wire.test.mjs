import assert from 'node:assert/strict';
import test from 'node:test';
import { compactCoverageWireInput, matchingOutputReferences, restoreMatchingReferences } from '../src/server/screenplay-pipeline/matching-input.mjs';

const current = 'a'.repeat(64), historical = 'd'.repeat(64);
const quote = (clueId, text, candidateIds, sourceFingerprint = current, startByte = 0) => ({
  clueId, sourceFingerprint, episodeIndex: 1, sceneIndex: 1,
  sourceSpan: { startByte, endByte: startByte + Buffer.byteLength(text) }, text, candidateIds
});
const fixture = () => {
  const opening = '沈青停在门口，先向守门人说明来意，再伸手推开那扇沉重的木门。';
  const shared = '他摘下面具，露出左眉处旧伤，但守门人仍提醒众人，旧伤相似不能单独证明两人身份相同。';
  const ending = '屋内的老妇人认出了他的声音，又取出多年前的书信，请他逐字念出信末的暗号。';
  const directory = ['current-a', 'current-b', 'current-prop', 'history:old-a',
    ...Array.from({ length: 12 }, (_, i) => `history:explicit-${i}`)].map((candidateId, i) => ({
    candidateId, category: i === 2 ? 'props' : 'characters', episodeIndex: 1,
    name: `对象${i}`, aliases: i === 1 ? ['行者'] : [],
    ...(candidateId.startsWith('history:') ? { kind: 'historical', entityId: candidateId.slice(8) } : {})
  }));
  const clues = [quote('current-long', opening + shared + ending, ['current-a', 'current-b']),
    quote('current-middle', shared, ['current-a'], current, Buffer.byteLength(opening)),
    quote('current-tail', shared + ending, ['current-b'], current, Buffer.byteLength(opening)),
    { ...quote('historical-middle', shared, ['history:old-a'], historical), historical: true, historicalEvidenceId: 'adopted-seal-evidence' }];
  const explicitTargets = directory.slice(1).map(item => item.candidateId);
  const retrievalQueries = [
    { focusId: 'current-a', channel: 'names_and_explicit_targets', candidateIds: explicitTargets, uninspectedCount: 0 },
    { focusId: 'current-a', channel: 'fact_phrase', candidateIds: ['current-b', 'history:old-a'], uninspectedCount: 11 },
    { focusId: 'current-a', channel: 'source_bigram', candidateIds: ['history:old-a', 'current-b'], uninspectedCount: 23 },
    { focusId: 'current-a', channel: 'source_trigram', candidateIds: [], uninspectedCount: 0 },
    { focusId: 'current-b', channel: 'fact_phrase', candidateIds: ['current-a'], uninspectedCount: 0 },
    { focusId: 'reveal-event', channel: 'names_and_explicit_targets', candidateIds: ['current-a', 'current-b', 'history:old-a'], uninspectedCount: 0 }
  ];
  const pair = { focusId: 'current-a', candidateId: 'current-b', qualifications: ['旧伤相似只作为疑点，不能单独确认身份。'],
    sourceKinds: ['source', 'extension'], sourceClueIds: ['current-middle'], targetClueIds: ['current-tail'] };
  return { phase: 'association_coverage', sourceFingerprint: current, directory,
    focus: [{ candidateId: 'current-a', clueIds: ['current-long', 'current-middle'] },
      { candidateId: 'current-b', clueIds: ['current-long', 'current-tail'] }], clues,
    events: [{ eventId: 'reveal-event', episodeIndex: 1, summary: '需保存在叙事下游的完整剧情归纳。',
      participants: [{ name: '沈青', role: '摘下面具，身份需要书信暗号共同核对。' }, { name: '老妇人', role: '提供多年前书信。' }],
      clueIds: ['current-long', 'current-tail'] },
    { eventId: 'prior-event', episodeIndex: 1, summary: '另一项独立剧情归纳。',
      participants: [{ name: '旧人', role: '历史来源中的被指对象。' }], clueIds: ['historical-middle'] }],
    retrievalQueries, retrievalMaterials: [{ candidateId: 'history:old-a', origin: 'production', text: '已采用的人工造型资料，仅供寻找历史资产。' }],
    retrievalMatches: [pair, { ...pair, focusId: 'current-b', candidateId: 'current-a', sourceKinds: [...pair.sourceKinds].reverse() },
      { focusId: 'current-a', candidateId: 'history:old-a', qualifications: ['本季尚未确认继承旧季身份。'], sourceKinds: ['production', 'source'] },
      { focusId: 'reveal-event', candidateId: 'history:old-a', qualifications: [], sourceKinds: ['derived'] }],
    unavailableSources: [{ sourceKind: 'historical', sourceFingerprint: historical, episodeIndex: 1, sceneIndex: 2,
      candidateIds: ['current-a'], reason: '历史第二场尚未读取。' }] };
};

const table = (wire, field) => wire[field].map(row => Object.fromEntries(wire[`${field}Columns`]
  .flatMap((column, i) => row[i] === null ? [] : [[column, row[i]]])));
const originalId = (id, references) => references.candidates?.[id] ?? references.events?.[id] ?? id;
const reconstruct = (wire, textId) => {
  const value = wire.texts[textId];
  assert.ok(typeof value === 'string' || Array.isArray(value));
  return typeof value === 'string' ? value : value.map(part => {
    if (typeof part !== 'string') { assert.equal(typeof part.text, 'string'); return part.text; }
    assert.equal(typeof wire.sourceFragments[part], 'string'); return wire.sourceFragments[part];
  }).join('');
};

test('coverage wire reconstructs every complete quotation and preserves each current/historical owner', () => {
  const input = fixture(), before = structuredClone(input), references = {};
  const wire = compactCoverageWireInput(input, references);
  assert.ok(Object.keys(wire.sourceFragments).length > 0, 'the fixture must exercise actual fragment encoding');
  for (const row of table(wire, 'clues')) {
    const original = input.clues.find(clue => clue.clueId === references.clues[row.clueId]);
    assert.ok(original);
    assert.equal(reconstruct(wire, row.textId), original.text);
    assert.equal(references.sources[row.sourceFingerprint], original.sourceFingerprint);
    assert.deepEqual(row.candidateIds.map(id => references.candidates[id]), original.candidateIds);
    assert.equal(row.episodeIndex, original.episodeIndex); assert.equal(row.sceneIndex, original.sceneIndex);
  }
  for (const row of table(wire, 'directory')) {
    const original = input.directory.find(item => item.candidateId === references.candidates[row.candidateId]);
    assert.deepEqual({ ...row, candidateId: original.candidateId }, original);
  }
  assert.deepEqual(input, before, 'compilation must not mutate the narrative or provenance authority');
});

test('coverage wire retains complete channel target order, uninspected counts, pair qualifiers and origin kinds', () => {
  const input = fixture(), references = {}, wire = compactCoverageWireInput(input, references);
  const queries = table(wire, 'retrievalQueries').flatMap(row => Object.entries(row.channels).map(([code, setId]) => ({
    focusId: originalId(row.focusId, references), channel: wire.retrievalChannels[code] ?? code,
    candidateIds: wire.retrievalTargetSets[setId].map(id => references.candidates[id]),
    uninspectedCount: row.uninspected?.[code] ?? 0
  })));
  assert.deepEqual(queries, input.retrievalQueries);
  assert.equal(queries[0].candidateIds.length, 15, 'mandatory targets cannot inherit an eight-hit weak window');
  const canonical = (left, right, qualifications, sourceKinds) => JSON.stringify([
    [left, right].sort(), [...qualifications].sort(), [...sourceKinds].sort()
  ]);
  const expected = new Set(input.retrievalMatches.map(item => canonical(item.focusId, item.candidateId, item.qualifications, item.sourceKinds)));
  const actual = new Set(wire.retrievalMatches.map(([left, right, ids, origins]) => canonical(
    originalId(left, references), originalId(right, references), ids.map(id => wire.qualifications[id]), wire.retrievalOriginSets[origins]
  )));
  assert.deepEqual(actual, expected);
  assert.equal(wire.retrievalMatches.length, 3, 'identical undirected qualification rows may share representation');
  assert.deepEqual(wire.retrievalMaterials.map(row => ({ ...row, candidateId: references.candidates[row.candidateId] })), input.retrievalMaterials);
});

test('coverage wire keeps every event participant and quote while leaving full narrative summaries downstream', () => {
  const input = fixture(), references = {}, wire = compactCoverageWireInput(input, references);
  const events = table(wire, 'events');
  assert.equal(events.length, input.events.length);
  for (const row of events) {
    const original = input.events.find(event => event.eventId === references.events[row.eventId]);
    assert.deepEqual(row.participants, original.participants);
    assert.deepEqual(row.clueIds.map(id => references.clues[id]), original.clueIds);
    assert.equal(Object.hasOwn(row, 'summary'), false);
    for (const clueId of row.clueIds) {
      const clue = table(wire, 'clues').find(item => item.clueId === clueId);
      assert.equal(reconstruct(wire, clue.textId), input.clues.find(item => item.clueId === references.clues[clueId]).text);
    }
  }
  assert.equal(input.events[0].summary, '需保存在叙事下游的完整剧情归纳。');
});

test('persisted request-local references restore history sources, associations, events and clue resolutions after other requests', () => {
  const input = fixture(), direct = {}, wire = compactCoverageWireInput(input, direct);
  const saved = JSON.parse(JSON.stringify(matchingOutputReferences({ ...input, prompt: 'instructions', outputSchema: {}, runtimeConfig: {} })));
  assert.deepEqual(saved, direct);
  const clues = table(wire, 'clues'), focus = table(wire, 'focus'), events = table(wire, 'events');
  const history = clues.find(item => saved.sources[item.sourceFingerprint] === historical);
  const raw = { associations: [{ leftCandidateId: focus[0].candidateId, rightCandidateId: history.candidateIds[0], clueIds: [history.clueId] }],
    coverage: [{ candidateId: focus[0].candidateId, handledClueIds: focus[0].clueIds }], handledEventIds: events.map(item => item.eventId),
    requestedContexts: [{ sourceKind: 'historical', sourceFingerprint: history.sourceFingerprint, candidateIds: [focus[0].candidateId] }],
    resolvedClues: [{ clueId: focus[0].clueIds[0], evidenceClueIds: [history.clueId] }] };
  const reordered = { ...fixture(), directory: [...input.directory].reverse(), clues: [...input.clues].reverse(), events: [...input.events].reverse() };
  const newer = matchingOutputReferences(reordered);
  assert.notEqual(newer.candidates.C1, saved.candidates.C1);
  assert.notEqual(newer.clues.Q1, saved.clues.Q1);
  assert.notEqual(newer.events.V1, saved.events.V1);
  const restored = restoreMatchingReferences(raw, saved);
  assert.deepEqual(restored, {
    associations: [{ leftCandidateId: 'current-a', rightCandidateId: 'history:old-a', clueIds: ['historical-middle'] }],
    coverage: [{ candidateId: 'current-a', handledClueIds: ['current-long', 'current-middle'] }],
    handledEventIds: ['reveal-event', 'prior-event'],
    requestedContexts: [{ sourceKind: 'historical', sourceFingerprint: historical, candidateIds: ['current-a'] }],
    resolvedClues: [{ clueId: 'current-long', evidenceClueIds: ['historical-middle'] }]
  });
  assert.notDeepEqual(restoreMatchingReferences(raw, newer), restored, 'different requests require their own persisted mapping');
});
