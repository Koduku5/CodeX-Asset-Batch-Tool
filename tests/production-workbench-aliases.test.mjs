import assert from 'node:assert/strict';
import test from 'node:test';
import { workbenchEvidence } from '../src/server/production-workbench-evidence.mjs';

test('queue aliases retain verified quotes, combine duplicate names and exclude stale or invented evidence', () => {
  const text = '小明又名明哥。明哥走进礼堂。';
  const first = '小明又名明哥。';
  const span = (startByte, endByte) => ({ startByte, endByte });
  const document = { normalizedText: text, sourceFingerprint: 'current', episodes: [{ episodeIndex: 1,
    scenes: [{ sceneIndex: 1, originalLabel: '礼堂', sourceSpan: span(0, Buffer.byteLength(text)) }] }] };
  const quote = { sceneIndex: 1, text: first, sourceSpan: span(0, Buffer.byteLength(first)) };
  const later = { sceneIndex: 1, text: '明哥走进礼堂。', sourceSpan: span(Buffer.byteLength(first), Buffer.byteLength(text)) };
  const candidate = (evidence) => ({ episodeIndex: 1, occurrenceFacts: evidence, keyEvidence: [],
    entity: { name: '小明', evidence: [quote], aliases: [{ name: '明哥', evidence }] } });
  const input = { asset: { candidateIds: ['a', 'b'] }, candidates: [candidate([quote]), candidate([quote, later])], document, catalog: null };
  const result = workbenchEvidence(input);
  assert.deepEqual(result.aliases.map((alias) => alias.name), ['明哥']);
  assert.deepEqual(result.aliases[0].evidence.map((item) => item.text), [first, later.text]);
  assert.equal(result.occurrences.length, 2);
  assert.ok(result.aliases[0].evidence.every((item) => item.location.includes('礼堂')));
  for (const bad of [{ ...quote, text: '不存在的别称' }, { ...quote, sourceFingerprint: 'old' }, { ...quote, sourceSpan: span(1, 5) }]) {
    assert.deepEqual(workbenchEvidence({ ...input, candidates: [candidate([bad])] }).aliases, []);
  }
  const unavailable = workbenchEvidence({ ...input, unavailableReason: '来源已失效' });
  assert.deepEqual(unavailable.aliases, []);
  assert.deepEqual(unavailable.occurrences, []);
});
