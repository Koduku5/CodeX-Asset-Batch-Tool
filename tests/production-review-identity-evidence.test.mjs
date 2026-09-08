import assert from 'node:assert/strict';
import test from 'node:test';
import { workbenchIdentityEvidence } from '../src/server/production-workbench-evidence.mjs';

test('identity evidence retains contradictory originals and only source-verified aliases, without production conclusions', () => {
  const text = '黑帽男子并不是小明。小明叫他老陈。';
  const bytes = Buffer.byteLength(text);
  const document = { normalizedText: text, sourceFingerprint: 'current', episodes: [{ episodeIndex: 30,
    scenes: [{ sceneIndex: 1, sourceSpan: { startByte: 0, endByte: bytes }, originalLabel: '第1场 门外' }] }] };
  const quote = { text, sceneIndex: 1, sourceSpan: { startByte: 0, endByte: bytes } };
  const candidate = { proposedName: '黑帽男子（黑衣）', episodeIndex: 30,
    entity: { name: '黑帽男子', evidence: [quote], aliases: [
      { name: '老陈', evidence: [quote] },
      { name: '小明', evidence: [{ ...quote, text: '黑帽男子就是小明。' }] },
      { name: '失配旧称呼', evidence: [{ ...quote, sourceFingerprint: 'old' }] }
    ] }, importance: { reason: '非常重要' }, productionNotes: '生成的外观设计' };
  const result = workbenchIdentityEvidence(candidate, document);
  assert.equal(result.observedName, '黑帽男子');
  assert.deepEqual(result.aliases.map(({ name }) => name), ['老陈']);
  assert.equal(result.identityEvidence.length, 1, 'same exact quotation is not duplicated by alias references');
  assert.equal(result.identityEvidence[0].text, text, 'negation and surrounding relation remain verbatim');
  assert.equal(result.identityEvidence[0].episodeIndex, 30);
  assert.equal(Object.hasOwn(result, 'importance'), false);
  assert.equal(Object.hasOwn(result, 'productionNotes'), false);
});
