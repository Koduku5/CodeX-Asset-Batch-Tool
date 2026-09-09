import assert from 'node:assert/strict';
import test from 'node:test';
import { compactMatchingInput } from '../src/server/screenplay-pipeline/matching-input.mjs';

test('matching receives short evidence references while original quotes and local provenance stay intact', () => {
  const textId = 'a'.repeat(64), evidenceId = 'b'.repeat(64), sourceFingerprint = 'c'.repeat(64);
  const original = { candidates: [{ candidateId: 'candidate-1', settingTextId: textId,
    evidenceIds: [evidenceId], entity: { aliases: [{ name: '烟雨老师', evidenceIds: [evidenceId] }] } }],
    texts: { [textId]: '烟雨老师，准备上台了！' },
    evidence: { [evidenceId]: { sourceFingerprint, episodeIndex: 1, sceneIndex: 1,
      sourceSpan: { startByte: 10, endByte: 40 }, textId } },
    narrativeEvents: [{ sourceFingerprint, evidenceIds: [evidenceId] }],
    historicalEntities: [], historicalVisuals: [], historicalEvidence: {},
    inputFingerprint: 'd'.repeat(64), rulesFingerprint: 'e'.repeat(64) };
  const saved = structuredClone(original);
  const result = compactMatchingInput(original);
  const quote = result.evidence[result.candidates[0].entity.aliases[0].evidenceIds[0]];
  assert.equal(result.texts[quote.textId], '烟雨老师，准备上台了！');
  assert.equal(quote.episodeIndex, 1); assert.equal(quote.sceneIndex, 1);
  assert.deepEqual(original, saved);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < Buffer.byteLength(JSON.stringify(original)) * 0.6);
  assert.equal(JSON.stringify(result).includes(sourceFingerprint), false);
  assert.equal(result.candidates[0].candidateId, 'candidate-1');
});
