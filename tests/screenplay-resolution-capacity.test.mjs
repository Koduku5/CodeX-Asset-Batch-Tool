import assert from 'node:assert/strict';
import test from 'node:test';
import { runParallelAssetMatching } from '../src/server/screenplay-pipeline/parallel-asset-matching.mjs';
import { resolutionAnswerFixture } from './fixtures/screenplay-resolution.mjs';

test('oversized indivisible source reaches the model intact and actual capacity failures stop at the shared budget', async () => {
  const scriptSetting = '不可静默截断的剧本原文。'.repeat(12000);
  const candidate = { candidateId: 'a', category: 'props', episodeIndex: 1, sourceFingerprint: 'a'.repeat(64),
    proposedName: '物件', scriptSetting, keyEvidence: [], occurrenceFacts: [],
    entity: { localId: 'a', name: '物件', aliases: [], evidence: [] } };
  const invocation = { sourceFingerprint: 'a'.repeat(64), inputFingerprint: 'input', rules: { fingerprint: 'rules' },
    episodeCandidateResults: [{ candidates: [candidate] }] };
  const original = structuredClone(candidate); let calls = 0;
  await assert.rejects(runParallelAssetMatching({ invocation, runTurn: async input => {
    if (input.phase === 'association_coverage') return resolutionAnswerFixture(input);
    calls++;
    const member = input.cases[0].candidates[0];
    assert.equal(input.texts[member.settingTextId], scriptSetting);
    throw Object.assign(new Error('context length exceeded'), { code: 'context_length_exceeded', outcomeUnknown: false });
  } }), { code: 'MERGE_PACKET_RETRIES_EXHAUSTED', retriesExhausted: true });
  assert.equal(calls, 6); assert.deepEqual(candidate, original);
});
