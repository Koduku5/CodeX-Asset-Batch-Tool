import assert from 'node:assert/strict';
import test from 'node:test';
import { runResolutionRequests } from '../src/server/screenplay-pipeline/resolution-requests.mjs';
import { runParallelAssetMatching } from '../src/server/screenplay-pipeline/parallel-asset-matching.mjs';
import { coverageAnswerFixture, resolutionAnswerFixture } from './fixtures/screenplay-resolution.mjs';

const storage = () => {
  const records = new Map();
  return { records, readCheckpoint: async key => structuredClone(records.get(key) ?? null),
    writeCheckpoint: async (key, value) => records.set(key, structuredClone(value)) };
};
const candidate = id => ({ candidateId: id, proposedName: '乙', category: 'characters', episodeIndex: 1,
  sourceFingerprint: 'a'.repeat(64), scriptSetting: '', keyEvidence: [], occurrenceFacts: [],
  entity: { localId: id, name: '乙', aliases: [], evidence: [{ text: '乙出现。', sceneIndex: 1,
    sourceSpan: { startByte: 0, endByte: Buffer.byteLength('乙出现。') } }] } });
const invocationFor = candidates => ({ inputFingerprint: 'b'.repeat(64), sourceFingerprint: 'a'.repeat(64),
  rules: { fingerprint: 'c'.repeat(64) }, episodeCandidateResults: [{ candidates }] });
const resolve = input => resolutionAnswerFixture(input, item => ({ operations: item.candidates.map(row => ({
  type: 'group', category: 'characters', candidateIds: [row.candidateId], referenceCandidateId: row.candidateId,
  identityCandidateId: row.candidateId, decision: 'new', entityId: '', visualId: '', visualVersion: 0, reviewReasons: []
})) }));

test('final boundary: returning to a cached prompt cannot hide a newer unknown physical family request', async () => {
  const db = storage();
  const task = resultKey => ({ taskId: 'a', resultKey: resultKey.repeat(64), familyKeys: ['f'.repeat(64)],
    input: {}, validation: { kind: 'test' } });
  const options = { ...db, maximumConcurrentTasks: 1,
    validateResult: result => result, makeInvocation: tasks => ({ ids: tasks.map(item => item.taskId) }) };
  await runResolutionRequests({ ...options, packets: [[task('a')]],
    runTurn: async () => ({ results: [{ taskId: 'a', valid: true }] }) });
  await assert.rejects(runResolutionRequests({ ...options, packets: [[task('b')]], runTurn: async (_, control) => {
    await control.recordInvocationIdentity({ threadId: 'unknown-thread', turnId: 'unknown-turn' });
    throw Object.assign(new Error('lost receipt'), { outcomeUnknown: true });
  } }), { outcomeUnknown: true });
  await assert.rejects(runResolutionRequests({ ...options, packets: [[task('a')]],
    runTurn: () => assert.fail('cached prompt cannot dispatch a replacement') }), error =>
    error.code === 'MATCHING_REQUEST_OUTCOME_UNKNOWN' && error.turnId === 'unknown-turn');
});

test('final boundary: a successful parallel sibling cannot clear another unknown request in the same family', async () => {
  const db = storage();
  const task = id => ({ taskId: id, resultKey: id.repeat(64), familyKeys: ['f'.repeat(64)], input: {}, validation: {} });
  const options = { ...db, maximumConcurrentTasks: 2, validateResult: result => result,
    makeInvocation: tasks => ({ ids: tasks.map(item => item.taskId) }) };
  await assert.rejects(runResolutionRequests({ ...options, packets: [[task('a')], [task('b')]],
    runTurn: async (input, control) => {
      if (input.ids[0] === 'b') return { results: [{ taskId: 'b' }] };
      await control.recordInvocationIdentity({ threadId: 'unknown-thread', turnId: 'unknown-turn' });
      await new Promise(setImmediate);
      throw Object.assign(new Error('lost receipt'), { outcomeUnknown: true });
    } }), { outcomeUnknown: true });
  await assert.rejects(runResolutionRequests({ ...options, packets: [[task('c')]],
    runTurn: async () => ({ results: [{ taskId: 'c' }] }) }), { outcomeUnknown: true });
});

test('final boundary: completed stage replay also checks admitted unknown family receipts', async () => {
  const db = storage();
  const options = { ...db, invocation: invocationFor([candidate('b')]), runTurn: async input => resolve(input) };
  await runParallelAssetMatching(options);
  const family = [...db.records.keys()].find(key => key.endsWith('-retry')).slice(0, -6);
  const pending = { taskId: 'pending', resultKey: 'e'.repeat(64), familyKeys: [family], input: {}, validation: {} };
  await assert.rejects(runResolutionRequests({ ...db, packets: [[pending]],
    makeInvocation: () => ({}), validateResult: value => value,
    runTurn: async (_, control) => {
      await control.recordInvocationIdentity({ threadId: 'another-thread', turnId: 'another-turn' });
      throw Object.assign(new Error('lost receipt'), { outcomeUnknown: true });
    } }), { outcomeUnknown: true });
  await assert.rejects(runParallelAssetMatching({ ...options,
    runTurn: () => assert.fail('completed stage must not replace an admitted request') }), error =>
    error.code === 'MATCHING_REQUEST_OUTCOME_UNKNOWN' && error.turnId === 'another-turn');
});

test('final boundary: old outer candidates remain repaired after a model change and a second replay', async () => {
  const db = storage(), original = candidate('b'), revised = candidate('b2');
  let repaired = false;
  const options = { ...db, invocation: invocationFor([original]),
    repairCandidates: async () => { repaired = true; return { episodeCandidateResults: [{ candidates: [revised] }],
      changedCandidateIds: ['b2'], supersededCandidateIds: ['b'], lineageByCandidateId: { b2: ['b'] } }; },
    runTurn: async input => {
      if (input.phase === 'association_coverage') return coverageAnswerFixture(input);
      const answer = resolve(input);
      if (!repaired) {
        const result = answer.results[0]; result.status = 'needs_context'; result.reason = '修订乙的候选';
        result.candidateRepairRequests = [{ episodeIndex: 1, candidateIds: ['b'], reason: result.reason,
          clueIds: input.cases[0].clues.map(clue => clue.clueId) }];
      }
      return answer;
    } };
  const first = await runParallelAssetMatching({ ...options, runtimeConfig: { model: 'old' } });
  assert.equal(first.operations[0].candidateIds[0], 'b2');
  const changed = await runParallelAssetMatching({ ...options, runtimeConfig: { model: 'new' } });
  assert.equal(changed.operations[0].candidateIds[0], 'b2');
  const replay = await runParallelAssetMatching({ ...options, runtimeConfig: { model: 'new' } });
  assert.equal(replay.operations[0].candidateIds[0], 'b2');
  assert.equal(replay.metrics.semanticWaves, 1);
});

test('final boundary: unrelated history preserves cached coverage even when current queries already have hits', async () => {
  const db = storage(); let calls = 0;
  const options = { ...db, invocation: invocationFor([candidate('a'), candidate('b')]),
    runTurn: async input => { calls++; return resolve(input); } };
  await runParallelAssetMatching({ ...options, snapshot: { entities: [], visuals: [], evidence: {} } });
  const previousCalls = calls;
  await runParallelAssetMatching({ ...options, snapshot: {
    entities: [{ entityId: 'p', category: 'props', name: '古钟', aliases: [] }], visuals: [], evidence: {}
  } });
  assert.equal(calls, previousCalls);
});

test('final boundary: changing the model retains already loaded source instead of spending another semantic wave', async () => {
  const db = storage(), sourceText = '乙出现。乙摘下面具。';
  const document = { sourceFingerprint: 'a'.repeat(64), normalizedText: sourceText,
    episodes: [{ episodeIndex: 1, scenes: [{ sceneIndex: 1,
      sourceSpan: { startByte: 0, endByte: Buffer.byteLength(sourceText) } }] }] };
  const options = { ...db, document, invocation: invocationFor([candidate('b')]),
    runTurn: async input => {
      if (input.phase === 'association_coverage') return coverageAnswerFixture(input);
      const answer = resolve(input);
      if (!input.cases[0].additionalContext.length) {
        Object.assign(answer.results[0], { status: 'needs_context', reason: '读取摘下面具的场次',
          requestedContexts: [{ sourceKind: 'current', sourceFingerprint: document.sourceFingerprint,
            episodeIndex: 1, sceneIndex: 1, candidateIds: ['b'] }] });
      }
      return answer;
    } };
  const first = await runParallelAssetMatching({ ...options, runtimeConfig: { model: 'old' } });
  assert.equal(first.metrics.semanticWaves, 1);
  const changed = await runParallelAssetMatching({ ...options, runtimeConfig: { model: 'new' } });
  assert.equal(changed.metrics.semanticWaves, 1);
});

test('final boundary: changing the prompt cannot discharge source insufficiency without an explicit resolution', async () => {
  const db = storage(); let initial = true;
  const options = { ...db, invocation: invocationFor([candidate('b')]), runTurn: async input => {
    const answer = resolve(input);
    if (input.phase === 'association_coverage' && initial) {
      const item = answer.results[0].clueDispositions[0];
      Object.assign(item, { disposition: 'source_insufficient', reason: '摘下面具的身份仍未确认' });
    }
    return answer;
  } };
  assert.equal((await runParallelAssetMatching({ ...options, coveragePrompt: 'old prompt' })).operations[0].decision, 'pending');
  initial = false;
  const replay = await runParallelAssetMatching({ ...options, coveragePrompt: 'new prompt' });
  assert.equal(replay.operations[0].decision, 'pending');
  assert.match(replay.operations[0].reviewRationale, /仍未确认/);
});
