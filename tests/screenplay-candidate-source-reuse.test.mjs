import assert from 'node:assert/strict';
import test from 'node:test';
import { episodeCandidateCategoryIsValid } from '../src/server/screenplay-pipeline/episode-candidate-store.mjs';
import { episodeCandidateInputFingerprint, episodeCandidateOutputSchema, jsonSha256 } from '../src/server/screenplay-pipeline/episode-candidate-schema.mjs';

test('many evidence quotes reuse source encoding without reusing a validation verdict', (context) => {
  const text = '猫穿过院子。\n';
  const normalizedText = text.repeat(12000);
  const sourceFingerprint = 'a'.repeat(64);
  const width = Buffer.byteLength(text);
  const endByte = Buffer.byteLength(normalizedText);
  const episode = { episodeIndex: 1, sourceSpan: { startByte: 0, endByte },
    scenes: [{ sceneIndex: 1, sourceSpan: { startByte: 0, endByte } }] };
  const document = { normalizedText, sourceFingerprint, episodes: [episode] };
  const schema = episodeCandidateOutputSchema({ episodeIndex: 1, category: 'creatures', sourceFingerprint, version: 16 });
  const checkpoint = { category: 'creatures', status: 'succeeded', candidateCount: 1, operationId: 'source-reuse',
    sourceFingerprint, schemaId: schema.$id, schemaSha256: jsonSha256(schema), directoryRevision: null,
    inputFingerprint: episodeCandidateInputFingerprint({ sourceFingerprint, episode, category: 'creatures', normalizedText }) };
  const candidate = { candidateId: 'CAND-EP0001-CREATURE-0001', category: 'creatures', episodeIndex: 1,
    proposedName: '猫', scriptSetting: '', sourceFingerprint, sourceOrder: 1,
    association: { entityId: null, visualId: null }, visualDescription: '', scriptSettingEvidence: [], keyEvidence: [],
    occurrenceFacts: Array.from({ length: 100 }, (_, index) => ({ sceneIndex: 1,
      sourceSpan: { startByte: index * width, endByte: (index + 1) * width }, text })) };
  checkpoint.contentHash = jsonSha256({ candidates: [candidate] });
  const input = { checkpoint, candidates: [candidate], document, episodeIndex: 1, operationId: 'source-reuse', category: 'creatures' };
  const originalFrom = Buffer.from;
  let fullSourceEncodings = 0;
  context.mock.method(Buffer, 'from', function (...args) {
    if (args[0] === normalizedText) fullSourceEncodings++;
    return Reflect.apply(originalFrom, Buffer, args);
  });
  assert.equal(episodeCandidateCategoryIsValid(input), true);
  assert.ok(fullSourceEncodings <= 2,
    `100 evidence quotes encoded the entire screenplay ${fullSourceEncodings} times`);

  const changedDocument = { ...document, normalizedText: normalizedText.replace('猫', '狗') };
  assert.equal(episodeCandidateCategoryIsValid({ ...input, document: changedDocument }), false,
    'changed source content must still invalidate the original evidence');
  assert.equal(episodeCandidateCategoryIsValid(input), true, 'switching sources must restore exact matching');
  const tampered = structuredClone(candidate);
  tampered.occurrenceFacts[0].sourceSpan.startByte = 1;
  assert.equal(episodeCandidateCategoryIsValid({ ...input, candidates: [tampered],
    checkpoint: { ...checkpoint, contentHash: jsonSha256({ candidates: [tampered] }) } }), false,
    'invalid UTF-8 boundaries must remain rejected');
  tampered.occurrenceFacts[0] = { ...candidate.occurrenceFacts[0], text: '狗穿过院子。\n' };
  assert.equal(episodeCandidateCategoryIsValid({ ...input, candidates: [tampered],
    checkpoint: { ...checkpoint, contentHash: jsonSha256({ candidates: [tampered] }) } }), false,
    'changed quote text must remain rejected');
});
