import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureScreenplayRun, admitScreenplayCall, recordScreenplayCallIdentity, settleScreenplayCallIdentity,
  readScreenplayRun, settleScreenplayCall } from '../src/server/screenplay-pipeline/run-control.mjs';

test('durable active authority retires only the exact completed identity, preserves peers and rejects other admissions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ka-active-turns-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const document = { sourceFingerprint: 'a'.repeat(64) };
  await mkdir(join(root, 'cache/screenplay/身份消解'), { recursive: true });
  const blocks = [{ blockId: 'block-001', members: [1], rules: {}, runFence: {
    runId: 'screenplay-run-test', executionId: 'execution-' + 'b'.repeat(32), fenceEpoch: 1 } }];
  await ensureScreenplayRun(root, document, blocks);
  const admission = await admitScreenplayCall(root, document, blocks, { kind: 'merge', key: 'block-001', operationId: 'merge-test' });
  const first = { threadId: 'thread', turnId: 'one' }, peer = { threadId: 'thread', turnId: 'two' };
  await recordScreenplayCallIdentity(root, document, blocks, admission, first);
  await recordScreenplayCallIdentity(root, document, blocks, admission, peer);
  await settleScreenplayCallIdentity(root, document, blocks, admission, first);
  await settleScreenplayCallIdentity(root, document, blocks, admission, first);
  assert.deepEqual((await readScreenplayRun(root, document, blocks)).activeCalls[0].turns, [peer]);
  await assert.rejects(settleScreenplayCallIdentity(root, document, blocks, { ...admission, operationId: 'foreign' }, peer), {
    code: 'SCREENPLAY_RUN_FENCE_RETIRED' });
  assert.deepEqual((await readScreenplayRun(root, document, blocks)).activeCalls[0].turns, [peer]);
  await settleScreenplayCall(root, document, blocks, admission);
});
