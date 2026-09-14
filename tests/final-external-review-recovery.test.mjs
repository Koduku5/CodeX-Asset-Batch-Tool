import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { matchingCheckpointRoot } from '../src/server/screenplay-pipeline/matching-retries.mjs';
import { recoverRejectedFinalReviews } from '../src/server/screenplay-pipeline/final-review-recovery.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'ka-final-external-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = matchingCheckpointRoot(root); await mkdir(directory, { recursive: true });
  const resultKey = 'a'.repeat(64), requestKey = 'b'.repeat(64) + '-request';
  const binding = { operationId: 'merge-current', inputFingerprint: 'c'.repeat(64) };
  const validation = { kind: 'resolution', finalReview: true, taskId: 'case-a',
    invocation: { inputFingerprint: binding.inputFingerprint, rules: { fingerprint: 'd'.repeat(64) } },
    members: [{ candidateId: 'a', category: 'characters', entity: { subjectKind: 'human' } }],
    directoryIds: ['a', 'b'], currentDirectoryIds: ['a', 'b'], clueIds: [], input: { historicalEntities: [], historicalVisuals: [] },
    focus: [], eventIds: [], sceneIds: [] };
  const answer = { taskId: 'case-a', status: 'decided', reason: '本组保留，另一身份的关系需人工核对',
    reviewCandidateIds: [], operations: [{ type: 'group', category: 'characters', candidateIds: ['a'], referenceCandidateId: 'a',
      identityCandidateId: 'a', decision: 'new', entityId: '', visualId: '', visualVersion: 0, reviewReasons: [] }],
    associations: [{ leftCandidateId: 'a', rightCandidateId: 'b', clueIds: [], reason: '组外身份尚不明确' }],
    requestedContexts: [], coverage: [], handledEventIds: [] };
  const receipt = { protocolVersion: 2, binding, pending: null, settled: true,
    tasks: [{ taskId: 'case-a', resultKey, validation }], output: { results: [answer] } };
  const write = (name, value) => writeFile(join(directory, name + '.json'), JSON.stringify(value));
  await write(requestKey, receipt);
  await write('e'.repeat(64) + '-retry', { protocolVersion: 1, failures: 1, failureLimit: 6, finalReviewBlocked: true,
    chargedRequests: [requestKey], lastError: { code: 'MATCHING_TASK_OUTPUT_INVALID', message: '最后裁决不能留下未完成的组外比较' } });
  return { root, directory, write, binding, resultKey, requestKey, receipt, answer };
}

test('explicit retry revalidates the rejected final receipt once without changing original output or budgets', async t => {
  const f = await fixture(t);
  const before = await readFile(join(f.directory, f.requestKey + '.json'));
  assert.equal(await recoverRejectedFinalReviews(f.root, [f.binding]), 1);
  const restored = JSON.parse(await readFile(join(f.directory, f.resultKey + '.json'), 'utf8'));
  assert.equal(restored.associations[0].rightCandidateId, 'b');
  assert.equal(restored.operations[0].decision, 'new');
  assert.equal(await recoverRejectedFinalReviews(f.root, [f.binding]), 0);
  assert.ok(before.equals(await readFile(join(f.directory, f.requestKey + '.json'))));
  const family = JSON.parse(await readFile(join(f.directory, 'e'.repeat(64) + '-retry.json'), 'utf8'));
  assert.equal(family.failures, 1); assert.equal(family.finalReviewBlocked, true);
});

test('an unbound visual version is canonicalized without another model call or identity changes', async t => {
  const f = await fixture(t);
  f.answer.associations = [];
  f.answer.operations[0].visualVersion = 1;
  await f.write(f.requestKey, f.receipt);
  await f.write('e'.repeat(64) + '-retry', { protocolVersion: 1, failures: 1, failureLimit: 6, finalReviewBlocked: true,
    chargedRequests: [f.requestKey], lastError: { code: 'SERIES_VISUAL_INVALID', message: '非复用项不得绑定历史视觉' } });
  assert.equal(await recoverRejectedFinalReviews(f.root, [f.binding]), 1);
  const restored = JSON.parse(await readFile(join(f.directory, f.resultKey + '.json'), 'utf8'));
  assert.equal(restored.operations[0].visualVersion, 0);
  assert.equal(restored.operations[0].decision, 'new');
  assert.equal(restored.operations[0].identityCandidateId, 'a');
  assert.equal(JSON.parse(await readFile(join(f.directory, f.requestKey + '.json'), 'utf8')).output.results[0].operations[0].visualVersion, 1);
});

for (const scenario of ['unknown-turn', 'wrong-binding', 'unknown-candidate', 'missing-operation', 'bad-evidence', 'actual-visual-reference', 'negative-version']) {
  test(`final receipt recovery does not bypass ${scenario}`, async t => {
    const f = await fixture(t);
    let bindings = [f.binding];
    if (scenario === 'unknown-turn') f.receipt.pending = { phase: 'running', threadId: 't', turnId: 'u' };
    if (scenario === 'wrong-binding') bindings = [{ ...f.binding, inputFingerprint: 'f'.repeat(64) }];
    if (scenario === 'unknown-candidate') f.answer.associations[0].rightCandidateId = 'unknown';
    if (scenario === 'missing-operation') f.answer.operations = [];
    if (scenario === 'bad-evidence') f.answer.associations[0].clueIds = ['invented'];
    if (scenario === 'actual-visual-reference') f.answer.operations[0].visualId = 'some-visual';
    if (scenario === 'negative-version') f.answer.operations[0].visualVersion = -1;
    await f.write(f.requestKey, f.receipt);
    assert.equal(await recoverRejectedFinalReviews(f.root, bindings), 0);
    await assert.rejects(readFile(join(f.directory, f.resultKey + '.json')), { code: 'ENOENT' });
  });
}
