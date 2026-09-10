import test from 'node:test';
import assert from 'node:assert/strict';
import { runParallelAssetMatching } from '../src/server/screenplay-pipeline/parallel-asset-matching.mjs';
import { coverageAnswerFixture, resolutionAnswerFixture } from './fixtures/screenplay-resolution.mjs';
import { matchingOutputReferences, restoreMatchingReferences, compactMatchingInput } from '../src/server/screenplay-pipeline/matching-input.mjs';
import { resolutionOutputSchema } from '../src/server/screenplay-pipeline/resolution-contracts.mjs';
import { assertStrictOutputSchema } from '../src/server/screenplay-pipeline/codex-turn-contracts.mjs';

const candidate = (id, name, text = '') => ({ candidateId: id, category: 'characters', episodeIndex: 1,
  sourceFingerprint: 'a'.repeat(64), proposedName: name, scriptSetting: '', keyEvidence: [], occurrenceFacts: [],
  entity: { localId: id, name, aliases: [], evidence: text ? [{ text, sceneIndex: 1,
    sourceSpan: { startByte: 0, endByte: Buffer.byteLength(text) } }] : [] } });
const invocationFor = candidates => ({ inputFingerprint: 'i', sourceFingerprint: 'a'.repeat(64), rules: { fingerprint: 'r' },
  episodeCandidateResults: [{ episodeIndex: 1, candidates }] });
const answerCase = item => ({ operations: item.candidates.map(member => ({ type: 'group', category: member.category,
  candidateIds: [member.candidateId], referenceCandidateId: member.candidateId, identityCandidateId: member.candidateId,
  decision: 'new', entityId: '', visualId: '', visualVersion: 0, reviewReasons: [] })) });

test('coverage source insufficiency survives a later decided singleton and checkpoint replay', async () => {
  const records = new Map();
  const options = { invocation: invocationFor([candidate('a', '蒙面人', '他自称是旧日医生。')]),
    readCheckpoint: async key => structuredClone(records.get(key) ?? null),
    writeCheckpoint: async (key, value) => records.set(key, structuredClone(value)),
    runTurn: async input => {
      if (input.phase !== 'association_coverage') return resolutionAnswerFixture(input, answerCase);
      const answer = coverageAnswerFixture(input), result = answer.results[0];
      result.status = 'source_insufficient'; result.reason = '缺少旧日医生的身份依据';
      result.clueDispositions[0].disposition = 'source_insufficient';
      result.clueDispositions[0].reason = result.reason;
      return answer;
    } };
  const result = await runParallelAssetMatching(options);
  assert.equal(result.metrics.pendingCount, 1);
  assert.match(result.operations[0].reviewRationale, /旧日医生/);
  assert.equal(result.operations[0].decision, 'pending');
  const replay = await runParallelAssetMatching({ ...options, runTurn: () => assert.fail('no replacement call') });
  assert.deepEqual(replay.operations, result.operations);
});

test('only explicit evidence-backed resolution discharges a coverage obligation', async () => {
  const result = await runParallelAssetMatching({ invocation: invocationFor([candidate('a', '医生', '他的证件写着医生陈平。')]),
    runTurn: async input => {
      if (input.phase === 'association_coverage') {
        const answer = coverageAnswerFixture(input); answer.results[0].status = 'source_insufficient'; answer.results[0].reason = '核对证件';
        Object.assign(answer.results[0].clueDispositions[0], { disposition: 'source_insufficient', reason: '核对证件' }); return answer;
      }
      return resolutionAnswerFixture(input, item => ({ ...answerCase(item), resolvedClues: item.unresolvedClues.map(clue => ({
        clueId: clue.clueId, reason: '证件原文确认身份', evidenceClueIds: [item.clues[0].clueId] })) }));
    } });
  assert.equal(result.metrics.pendingCount, 0);
});

test('unrelated historical change recertifies local queries without new model calls', async () => {
  const records = new Map(), invocation = invocationFor([candidate('a', '小明')]); let calls = 0;
  const options = { invocation, readCheckpoint: async key => structuredClone(records.get(key) ?? null),
    writeCheckpoint: async (key, value) => records.set(key, structuredClone(value)),
    runTurn: async input => { calls++; return resolutionAnswerFixture(input, answerCase); } };
  await runParallelAssetMatching({ ...options, snapshot: { entities: [], visuals: [], evidence: {} } });
  const before = calls;
  await runParallelAssetMatching({ ...options, snapshot: { entities: [{ entityId: 'p', category: 'props', name: '古钟', aliases: [] }], visuals: [], evidence: {} } });
  assert.equal(calls, before);
});

test('request-local source and evidence aliases restore exactly after persistence', () => {
  const invocation = { texts: { text: '旧伤' }, evidence: { current: { sourceFingerprint: 'current-source', textId: 'text' } },
    historicalEvidence: { historical: { sourceFingerprint: 'old-source', textId: 'text' } } };
  const wire = compactMatchingInput(invocation), references = JSON.parse(JSON.stringify(matchingOutputReferences(invocation)));
  const output = { results: [{ requestedContexts: [{ sourceFingerprint: wire.historicalEvidence.E2.sourceFingerprint }],
    operations: [{ defaultAssessment: { evidenceIds: ['E1', 'E2'] } }] }] };
  const restored = restoreMatchingReferences(output, references);
  assert.equal(restored.results[0].requestedContexts[0].sourceFingerprint, 'old-source');
  assert.deepEqual(restored.results[0].operations[0].defaultAssessment.evidenceIds, ['current', 'historical']);
});

test('the retrieval protocol is accepted by the actual structured output boundary', () => {
  assertStrictOutputSchema(resolutionOutputSchema(invocationFor([]), []));
});

test('a prior development protocol cannot be migrated by changing its input basis', async () => {
  const old = { protocolVersion: 2, basis: 'previous-protocol', wave: 1, contexts: {}, marker: 'unchanged' };
  await assert.rejects(runParallelAssetMatching({ invocation: invocationFor([candidate('a', '医生')]),
    readCheckpoint: async () => old,
    writeCheckpoint: async () => assert.fail('no implicit protocol migration'),
    runTurn: async () => assert.fail('no replacement execution') }), { code: 'MATCHING_STAGE_STATE_INVALID' });
  assert.equal(old.protocolVersion, 2);
  assert.equal(old.marker, 'unchanged');
});

test('changing model and retrieval inputs cannot replace an unknown physical family request', async () => {
  const records = new Map(), invocation = invocationFor([candidate('a', '医生', '陈医生有旧伤。')]);
  const options = { invocation, readCheckpoint: async key => structuredClone(records.get(key) ?? null),
    writeCheckpoint: async (key, value) => records.set(key, structuredClone(value)) };
  await assert.rejects(runParallelAssetMatching({ ...options, runtimeConfig: { model: 'first' },
    runTurn: async (input, control) => {
      await control.recordInvocationIdentity({ threadId: 'original-thread', turnId: 'original-turn' });
      throw Object.assign(new Error('lost response'), { outcomeUnknown: true });
    } }), /lost response/);
  await assert.rejects(runParallelAssetMatching({ ...options, runtimeConfig: { model: 'changed' },
    snapshot: { entities: [{ entityId: 'old', category: 'characters', name: '陈医生', aliases: [] }], visuals: [], evidence: {} },
    runTurn: () => assert.fail('unknown request cannot be replaced') }), error =>
    error.code === 'MATCHING_REQUEST_OUTCOME_UNKNOWN' && error.threadId === 'original-thread' && error.turnId === 'original-turn');
});
