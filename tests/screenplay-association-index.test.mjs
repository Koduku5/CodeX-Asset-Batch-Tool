import assert from 'node:assert/strict';
import test from 'node:test';
import { buildAssociationDirectory, coveragePages, compileResolutionPacket, compactCoverageInput } from '../src/server/screenplay-pipeline/resolution-plan.mjs';
import { queryAssociationIndex } from '../src/server/screenplay-pipeline/association-index.mjs';
import { compactCoverageWireInput } from '../src/server/screenplay-pipeline/matching-input.mjs';

const quoteOffsets = new Map();
const quote = (text, sceneIndex = 1) => {
  const key = JSON.stringify([sceneIndex, text]);
  if (!quoteOffsets.has(key)) quoteOffsets.set(key, (quoteOffsets.size + 1) * 1000);
  const startByte = quoteOffsets.get(key);
  return { text, sceneIndex, sourceSpan: { startByte, endByte: startByte + Buffer.byteLength(text) } };
};
const candidate = (id, name, text = '', category = 'characters', phrases = []) => ({
  candidateId: id, category, episodeIndex: 1, sourceFingerprint: 'source', proposedName: name,
  scriptSetting: '', occurrenceFacts: [], keyEvidence: text ? [quote(text)] : [],
  entity: { localId: id, name, aliases: [], evidence: [],
    retrievalHints: phrases.length ? [{ searchPhrases: phrases, qualification: '', evidence: [quote(text)] }] : [] }
});

test('source and grounded expansions retrieve differently named scar owners among distractors with both original passages', () => {
  const candidates = [candidate('mask', '蒙面人', '蒙面人左手有烧伤疤痕。', 'extras', ['左手伤痕']),
    candidate('doctor', '顾医生', '顾医生左手有旧烫疤。', 'characters', ['左手伤痕']),
    candidate('right', '李老板', '李老板右手有伤疤。'), candidate('bandage', '护士', '护士左手包着新绷带。'),
    candidate('cloth', '店员', '店员左袖有烧焦的破洞。')];
  const index = buildAssociationDirectory(candidates);
  const pages = coveragePages(index, ['mask']);
  assert.ok(pages[0].directory.some(entry => entry.candidateId === 'doctor'));
  assert.ok(pages[0].clues.some(entry => entry.text === '蒙面人左手有烧伤疤痕。'));
  assert.ok(pages[0].clues.some(entry => entry.text === '顾医生左手有旧烫疤。'));
  const query = Object.values(index.retrievalLedger).find(query => query.channel === 'fact_phrase');
  const match = query.inspected.find(hit => hit.candidateId === 'doctor');
  assert.ok(match.reasons.some(reason => reason.queryOrigin === 'extension' && reason.targetOrigin === 'extension'));
  assert.ok(pages[0].clues.every(clue => clue.text !== '左手伤痕'));
});

test('all exact names and explicit targets survive descriptive windows, including all historical categories', () => {
  for (const category of ['characters', 'extras', 'scenes', 'props', 'creatures']) {
    const candidates = Array.from({ length: 24 }, (_, i) => candidate(`c${i}`, '同名对象', '', category));
    const snapshot = { entities: [{ entityId: 'old', name: '同名对象', category, aliases: [] }], visuals: [], evidence: {} };
    const index = buildAssociationDirectory(candidates, {}, [], {}, snapshot);
    const result = queryAssociationIndex(index.retrievalIndex, { candidateId: 'c0', requiredTargetIds: ['c23'] });
    const query = result.queries[0];
    assert.equal(query.inspected.length, 24);
    assert.equal(query.uninspected.length, 0);
    assert.ok(query.inspected.some(hit => hit.candidateId === 'history:old'));
    assert.equal(query.limit, null);
  }
});

test('supported aliases and names mentioned in source are exhaustive retrieval opportunities, not inferred identity edges', () => {
  const a = candidate('a', '蒙面人', '蒙面人说，他不是张明。');
  const b = candidate('b', '张明');
  b.entity.aliases = [{ name: '小张', evidence: [quote('张明又被叫作小张。')] }];
  const c = candidate('c', '小张');
  const index = buildAssociationDirectory([a, b, c]);
  const query = queryAssociationIndex(index.retrievalIndex, { candidateId: 'a' });
  assert.ok(query.requiredTargetIds.includes('b'));
  assert.equal(query.associations, undefined);
  const alias = queryAssociationIndex(index.retrievalIndex, { candidateId: 'c' });
  assert.ok(alias.requiredTargetIds.includes('b'));
});

test('extra synonyms for the same source fact never become additional independent evidence', () => {
  const create = phrases => buildAssociationDirectory([
    candidate('a', '甲', '甲的左手旧伤。', 'characters', phrases),
    candidate('b', '乙', '乙的左手伤痕。', 'characters', ['左手伤痕', '左手旧疤', '左手伤痕'])
  ]);
  const baseline = create(['左手伤痕']);
  const expanded = create(['左手伤痕', '左手伤痕', '左手旧疤']);
  const hit = index => queryAssociationIndex(index.retrievalIndex, { candidateId: 'a' }).queries
    .find(query => query.channel === 'fact_phrase').inspected.find(hit => hit.candidateId === 'b');
  assert.equal(hit(baseline).score, hit(expanded).score);
  assert.equal(hit(expanded).reasons.length, 1);
});

test('nongrounded extensions are ignored and non-people expand factual retrieval only for a concrete doubt', () => {
  const a = candidate('a', '古钟', '钟身刻有三角符号。', 'props', ['三角印记']);
  const b = candidate('b', '铜铃', '铜铃底部留下三角印记。', 'props', ['三角印记']);
  const index = buildAssociationDirectory([a, b]);
  assert.equal(queryAssociationIndex(index.retrievalIndex, { candidateId: 'a' }).candidateIds.includes('b'), false);
  assert.equal(queryAssociationIndex(index.retrievalIndex, { candidateId: 'a', enhanced: true }).candidateIds.includes('b'), true);
  a.entity.retrievalHints = [{ searchPhrases: ['完全不存在的密码'], qualification: '', evidence: [] }];
  const unsupported = buildAssociationDirectory([a, b]);
  assert.ok(!JSON.stringify(unsupported.retrievalIndex.records).includes('完全不存在的密码'));
});

test('rank windows are 8, 16, 32 with score-boundary ties retained and uninspected scope durable', () => {
  const names = Array.from({ length: 40 }, (_, i) => String.fromCodePoint(0x5100 + i));
  const candidates = [candidate('focus', '主角', '甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥。'),
    ...names.map((name, i) => candidate(`c${i}`, name, `${'甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥'.slice(0, 3 + i % 19)}${name}。`))];
  const index = buildAssociationDirectory(candidates);
  for (const wave of [0, 1, 2]) {
    const query = queryAssociationIndex(index.retrievalIndex, { candidateId: 'focus', wave }).queries.find(query => query.channel === 'source_bigram');
    assert.equal(query.limit, [8, 16, 32][wave]);
    assert.ok(query.inspected.length >= query.limit);
    assert.ok(query.inspected.at(-1).score > query.uninspected[0]?.score || !query.uninspected.length);
    assert.equal(query.totalHits, query.inspected.length + query.uninspected.length);
  }
});

test('coverage materializes every focal candidate and independent event while keeping a local directory', () => {
  const candidates = Array.from({ length: 30 }, (_, i) => candidate(`c${i}`, String.fromCodePoint(0x5200 + i * 5, 0x5201 + i * 5, 0x5202 + i * 5)));
  const event = { eventId: 'event', episodeIndex: 8, summary: '后集揭露', sourceFingerprint: 'source',
    participants: [{ name: candidates[2].entity.name, role: '被揭露', evidence: [quote(`${candidates[2].entity.name}摘下面具。`)] }],
    evidence: [quote(`${candidates[2].entity.name}摘下面具。`)] };
  const index = buildAssociationDirectory(candidates, {}, [event]);
  const pages = coveragePages(index, undefined, 2800);
  assert.deepEqual(pages.flatMap(page => page.focus.map(focus => focus.candidateId)), candidates.map(candidate => candidate.candidateId));
  assert.deepEqual(pages.flatMap(page => page.events.map(event => event.eventId)), ['event']);
  assert.ok(pages.some(page => page.directory.length < candidates.length));
  const eventPage = pages.find(page => page.events.length);
  assert.ok(eventPage.directory.some(entry => entry.candidateId === 'c2'));
  assert.ok(Object.values(index.retrievalLedger).every(query => query.revisionId === index.retrievalIndex.revisionId));
});

test('unrelated long-project directories are excluded from coverage and resolution payloads', () => {
  const candidates = Array.from({ length: 120 }, (_, i) => candidate(`c${i}`, String.fromCodePoint(0x5500 + i * 5, 0x5501 + i * 5, 0x5502 + i * 5)));
  const index = buildAssociationDirectory(candidates);
  const pages = coveragePages(index, undefined, 2800);
  const directory = index.directory.map(({ clueIds, ...entry }) => entry);
  const wire = pages.map(page => compactCoverageWireInput(compactCoverageInput(page)));
  const localBytes = Buffer.byteLength(JSON.stringify(wire));
  const legacyBytes = Buffer.byteLength(JSON.stringify(wire.map(page => ({ ...page, directory }))));
  assert.ok(localBytes < legacyBytes * 0.4, `${localBytes} should be well below ${legacyBytes}`);
  const packet = compileResolutionPacket([{ taskId: 'one', input: { candidates: [candidates[0]],
    historicalEntities: [], associations: [], texts: {}, evidence: {} } }], index);
  assert.deepEqual(packet.directory.map(entry => entry.candidateId), ['c0']);
});

test('adopted historical production text is searchable but explicitly separated from source evidence', () => {
  const snapshot = { entities: [{ entityId: 'old', name: '陈医生', category: 'characters', aliases: [] }],
    visuals: [{ entityId: 'old', visualId: 'old-v', scriptSetting: '', productionNotes: '左手烧伤疤痕。', evidenceIds: ['old-e'] }],
    evidence: { 'old-e': { text: '陈医生出现。', episodeIndex: 2, sceneIndex: 1, sourceFingerprint: 'old-source' } } };
  const index = buildAssociationDirectory([candidate('mask', '蒙面客', '蒙面客左手有烧伤疤痕。')], {}, [], {}, snapshot);
  const page = coveragePages(index)[0];
  assert.ok(page.directory.some(entry => entry.candidateId === 'history:old'));
  assert.ok(page.retrievalMaterials.some(material => material.origin === 'production' && material.text === '左手烧伤疤痕。'));
  assert.ok(page.clues.some(clue => clue.text === '陈医生出现。' && clue.historicalEvidenceId === 'old-e'));
  assert.ok(page.clues.every(clue => clue.text !== '左手烧伤疤痕。'));
});

test('query identity and dependency proof survive unrelated or uninspected tail additions, but not a changed inspected source', () => {
  const focus = candidate('focus', '首位', '甲乙丙丁戊己庚辛。');
  const strong = Array.from({ length: 8 }, (_, i) => candidate(`strong${i}`, `强${String.fromCodePoint(0x6000 + i)}`, '甲乙丙丁戊己庚辛。'));
  const weak = Array.from({ length: 3 }, (_, i) => candidate(`weak${i}`, `弱${String.fromCodePoint(0x6100 + i)}`, `甲乙丙${String.fromCodePoint(0x6200 + i)}。`));
  const query = values => {
    const index = buildAssociationDirectory(values);
    const page = coveragePages(index, ['focus'])[0];
    assert.ok(page.retrievalQueries.every(query => !Object.hasOwn(query, 'revisionId')));
    return Object.values(index.retrievalLedger).find(query => query.channel === 'source_trigram');
  };
  const before = query([focus, ...strong, ...weak]);
  const after = query([focus, ...strong, ...weak, candidate('tail', '尾端', '甲乙丙独特。')]);
  assert.equal(before.inspected.length, 8);
  assert.equal(before.queryId, after.queryId);
  assert.equal(before.dependencyProof, after.dependencyProof);
  assert.equal(after.uninspected.length, before.uninspected.length + 1);
  const changedStrong = structuredClone(strong);
  changedStrong[0].keyEvidence.push(quote('新增身份反证。', 2));
  assert.notEqual(query([focus, ...changedStrong, ...weak]).dependencyProof, before.dependencyProof);
});

test('directed derived searches affect retrieval without becoming source evidence or resetting the existing wave', () => {
  const values = [candidate('a', '古钟', '', 'props'), candidate('b', '铜铃', '铃底刻有三角印记。', 'props')];
  const index = buildAssociationDirectory(values);
  const page = coveragePages(index, ['a'], undefined, [], { wave: 1,
    searchPhrasesByCandidate: { a: ['三角印记'] } })[0];
  assert.ok(page.directory.some(entry => entry.candidateId === 'b'));
  assert.ok(page.retrievalQueries.every(query => query.wave === 1));
  assert.ok(page.retrievalQueries.some(query => query.searchPhrases.some(phrase => phrase.origin === 'derived')));
  assert.ok(page.clues.every(clue => clue.text !== '三角印记'));
});
