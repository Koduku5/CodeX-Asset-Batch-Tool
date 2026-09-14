import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeJsonFileAtomic } from '../src/server/storage/atomic-json-file.mjs';
import { runParallelAssetMatching } from '../src/server/screenplay-pipeline/parallel-asset-matching.mjs';
import { coverageAnswerFixture, resolutionAnswerFixture } from './fixtures/screenplay-resolution.mjs';
import { matchingCheckpointRoot, grantMatchingRetries } from '../src/server/screenplay-pipeline/matching-retries.mjs';

test('manual continuation reopens a failed final review once without erasing its failure ledger', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ka-final-review-retry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = matchingCheckpointRoot(root); await mkdir(directory, { recursive: true });
  const path = join(directory, 'a'.repeat(64) + '-retry.json');
  const failed = { protocolVersion: 1, failures: 1, failureLimit: 6, finalReviewBlocked: true,
    retryRequests: [], chargedRequests: ['first-request'] };
  await writeJsonFileAtomic(path, failed);
  await grantMatchingRetries(root, 'retry-final-once');
  const granted = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(granted.finalReviewBlocked, false); assert.equal(granted.failures, 1);
  await writeJsonFileAtomic(path, { ...granted, failures: 2, finalReviewBlocked: true });
  await grantMatchingRetries(root, 'retry-final-once');
  assert.equal(JSON.parse(await readFile(path, 'utf8')).finalReviewBlocked, true, 'replaying the same click cannot grant another attempt');
});

const fixture = () => {
  const candidates = Array.from({ length: 6 }, (_, i) => ({ candidateId: `candidate-${i}`,
    category: 'props', episodeIndex: 1, sourceFingerprint: 'a'.repeat(64), proposedName: `物品[${i}]`,
    scriptSetting: '完整的原文材料。'.repeat(5000) + i, entity: { localId: `local-${i}`, name: `物品[${i}]`, aliases: [], evidence: [] },
    keyEvidence: [], occurrenceFacts: [] }));
  const invocation = { sourceFingerprint: 'a'.repeat(64), inputFingerprint: 'input', rules: { fingerprint: 'rules' },
    episodeCandidateResults: [{ candidates }] };
  const answer = input => ({ operations: input.candidates.map(c => ({ type: 'group', category: 'props',
    candidateIds: [c.candidateId], referenceCandidateId: c.candidateId, identityCandidateId: c.candidateId,
    entityId: '', visualId: '', visualVersion: 0, decision: 'new', reviewReasons: [],
    inputFingerprint: input.inputFingerprint, rulesFingerprint: input.rulesFingerprint })) });
  return { invocation, answer };
};

test('failed packets get initial retries, queued packets wait, and each explicit continuation grants one attempt', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ka-matching-retries-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const checkpointRoot = matchingCheckpointRoot(root), f = fixture(), calls = [];
  await mkdir(checkpointRoot, { recursive: true });
  const options = { invocation: f.invocation, maximumConcurrentTasks: 2, prompt: 'rules',
    readCheckpoint: async key => { try { return JSON.parse(await readFile(join(checkpointRoot, `${key}.json`), 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; } },
    writeCheckpoint: (key, value) => writeJsonFileAtomic(join(checkpointRoot, `${key}.json`), value) };
  let secondStarted, failedId, succeededId;
  const initialPair = new Promise(resolve => { secondStarted = resolve; });
  const runTurn = async input => {
    if (input.phase === 'association_coverage') return coverageAnswerFixture(input);
    const first = input.cases[0].candidates[0].candidateId; calls.push(first);
    failedId ??= first;
    if (first === failedId) { await initialPair; throw Object.assign(new Error('network error'), { code: 'ECONNRESET', outcomeUnknown: false }); }
    succeededId ??= first; secondStarted();
    await new Promise(resolve => setTimeout(resolve, 15)); return resolutionAnswerFixture(input, f.answer);
  };
  await assert.rejects(runParallelAssetMatching({ ...options, runTurn }), { code: 'MERGE_PACKET_RETRIES_EXHAUSTED' });
  assert.equal(calls.filter(id => id === failedId).length, 6);
  assert.equal(calls.filter(id => id === succeededId).length, 1);
  assert.ok(calls.every(id => id === failedId || id === succeededId));
  await assert.rejects(runParallelAssetMatching({ ...options, runTurn }), { code: 'MERGE_PACKET_RETRIES_EXHAUSTED' });
  assert.equal(calls.length, 7, 'restart without user disposition cannot replenish the budget');
  await grantMatchingRetries(root, 'continue-one'); await grantMatchingRetries(root, 'continue-one');
  await assert.rejects(runParallelAssetMatching({ ...options, runTurn }), { code: 'MERGE_PACKET_RETRIES_EXHAUSTED' });
  assert.equal(calls.filter(id => id === failedId).length, 7);
  assert.equal(calls.filter(id => id === succeededId).length, 1, 'successful packet remains cached');
  assert.ok(calls.every(id => id === failedId || id === succeededId));
  await grantMatchingRetries(root, 'continue-two');
  const result = await runParallelAssetMatching({ ...options, runTurn: async input => { if (input.phase === 'association_coverage') return coverageAnswerFixture(input); calls.push(input.cases[0].candidates[0].candidateId); return resolutionAnswerFixture(input, f.answer); } });
  assert.equal(result.operations.length, 6);
  assert.equal(calls.filter(id => id === succeededId).length, 1);
});

test('unknown outcomes stop without starting a replacement packet', async () => {
  const f = fixture(); let calls = 0;
  await assert.rejects(runParallelAssetMatching({ invocation: f.invocation, prompt: 'rules', maximumConcurrentTasks: 1,
    runTurn: () => { calls++; throw Object.assign(new Error('connection lost'), { outcomeUnknown: true }); }
  }), { outcomeUnknown: true });
  assert.equal(calls, 1);
});
