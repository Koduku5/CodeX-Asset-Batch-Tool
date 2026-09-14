import assert from 'node:assert/strict';
import test from 'node:test';
import { buildEpisodeSourceQuotes, sourceQuoteExchangeSchema, expandSourceQuoteExchange } from '../src/server/screenplay-pipeline/episode-source-quotes.mjs';
import { prepareScreenplaySource } from '../src/server/screenplay-pipeline/source-document.mjs';
import { episodeCandidateContext } from '../src/server/screenplay-pipeline/episode-candidate-schema.mjs';
import { locateKeyEvidence } from '../src/server/screenplay-pipeline/key-evidence.mjs';
const quote = { type: 'object', additionalProperties: false, required: ['sceneIndex', 'text'], properties: {
  sceneIndex: { type: 'integer', minimum: 1 }, text: { type: 'string' } } };
const schema = { type: 'object', additionalProperties: false, required: ['evidence', 'occurrences'], properties: {
  evidence: { type: 'array', items: quote }, occurrences: { type: 'array', items: quote } } };

test('program source IDs preserve UTF-8 scene locations and precise same-line scope excerpts', async () => {
  const { document } = await prepareScreenplaySource({ projectId: 'source-index', filename: 'source.txt',
    buffer: Buffer.from('第1集\n1-1 日 内 大厅\n甲穿蓝衣。稍后甲换上红衣。\n甲走来。\n甲走来。\n1-2 夜 外 院子\n乙穿白衣。'),
    createdAt: new Date().toISOString(), extractDocxText: async () => '' });
  const episode = document.episodes[0];
  const sources = buildEpisodeSourceQuotes(episodeCandidateContext({ episode, normalizedText: document.normalizedText }));
  assert.ok(!sources.some(q => q.text === '甲走来。'), 'ambiguous repeated lines do not get source IDs');
  for (const q of sources) locateKeyEvidence({ quote: q, episode, document });
  const white = sources.find(q => q.text === '乙穿白衣。');
  const wire = { evidence: [0, 1], occurrences: [0], quotePool: [white.id, { sceneIndex: 1, text: '甲穿蓝衣。' }] };
  const output = expandSourceQuoteExchange(wire, schema, sources);
  assert.deepEqual(output.evidence, [{ sceneIndex: 2, text: '乙穿白衣。' }, { sceneIndex: 1, text: '甲穿蓝衣。' }]);
  assert.deepEqual(output.occurrences, [output.evidence[0]]);
  assert.equal(wire.quotePool[0], white.id, 'raw answer remains unchanged');
  assert.throws(() => expandSourceQuoteExchange({ ...wire, quotePool: [sources.length] }, schema, sources), { code: 'EPISODE_SOURCE_QUOTE_INVALID' });
  const bad = expandSourceQuoteExchange({ evidence: [0], occurrences: [], quotePool: [{ sceneIndex: 1, text: '凭空捏造' }] }, schema, sources);
  assert.throws(() => locateKeyEvidence({ quote: bad.evidence[0], episode, document }), { code: 'EPISODE_CANDIDATE_OCCURRENCE_FACT_INVALID' });
  assert.ok(sourceQuoteExchangeSchema(schema, sources).properties.quotePool.items.anyOf);
});

test('source-id references accidentally used in evidence are normalized without a second model turn', async () => {
  const sources = [
    { id: 0, sceneIndex: 1, text: '甲在大厅。' },
    { id: 1, sceneIndex: 1, text: '甲拿起手机。' },
    { id: 2, sceneIndex: 1, text: '甲走出大厅。' }
  ];
  const wire = { evidence: [2], occurrences: [2], quotePool: [0, 2] };
  const output = expandSourceQuoteExchange(wire, schema, sources);
  assert.deepEqual(output.evidence, [{ sceneIndex: 1, text: sources[2].text }]);
  assert.deepEqual(output.occurrences, [{ sceneIndex: 1, text: sources[2].text }]);
});

test('unresolvable out-of-range source references still fail closed', () => {
  const sources = [
    { id: 0, sceneIndex: 1, text: '甲在大厅。' },
    { id: 1, sceneIndex: 1, text: '甲拿起手机。' }
  ];
  assert.throws(() => expandSourceQuoteExchange({ evidence: [7], occurrences: [], quotePool: [0] }, schema, sources), {
    code: 'EPISODE_QUOTE_REFERENCE_INVALID'
  });
});
