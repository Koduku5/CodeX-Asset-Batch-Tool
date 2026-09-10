import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createScreenplayRunControlLockExecutor } from '../src/server/screenplay-pipeline/run-control-lock.mjs';
import { withMergePartitionPublication } from '../src/server/screenplay-pipeline/merge-lock-execution.mjs';
import { acquirePipelineLock, readPipelineLock, releasePipelineLock } from '../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';

test('run-control propagates an exhausted mutation guard once without consuming target retries or releasing another owner', async () => {
  const cause = new Error('guard owner still publishing');
  const failure = Object.assign(new Error('guard deadline exhausted', { cause }), {
    code: 'PIPELINE_LOCKED', lock: { kind: 'lock_mutation', token: 'owned-guard-token' }
  });
  let acquires = 0, waits = 0, releases = 0;
  const execute = createScreenplayRunControlLockExecutor({
    acquireLock: async () => { acquires++; throw failure; },
    releaseLock: async () => { releases++; }, waitForRetry: async () => { waits++; }, maxAttempts: 3
  });
  await assert.rejects(execute('authority.lock', () => assert.fail('guard exhaustion cannot authorize work')), error => error === failure);
  assert.equal(acquires, 1);
  assert.equal(waits, 0);
  assert.equal(releases, 0);
  assert.equal(failure.cause, cause);
});

test('run-control target contention keeps its configured retry budget and can still succeed on the remaining attempt', async () => {
  for (const succeeds of [true, false]) {
    let acquires = 0, waits = 0, releases = 0;
    const execute = createScreenplayRunControlLockExecutor({
      acquireLock: async () => {
        acquires++;
        if (succeeds && acquires === 3) return { token: 'target-token' };
        throw Object.assign(new Error('target busy'), { code: 'PIPELINE_LOCKED', lock: { kind: 'screenplay_run_control' } });
      },
      releaseLock: async (_, expected) => { assert.equal(expected.token, 'target-token'); releases++; },
      waitForRetry: async () => { waits++; }, maxAttempts: 3
    });
    if (succeeds) assert.equal(await execute('authority.lock', () => 'completed'), 'completed');
    else await assert.rejects(execute('authority.lock', () => assert.fail('busy target cannot authorize work')), { code: 'SCREENPLAY_RUN_CONTROL_BUSY' });
    assert.equal(acquires, 3);
    assert.equal(waits, succeeds ? 2 : 3);
    assert.equal(releases, succeeds ? 1 : 0);
  }
});

test('merge publication propagates the real underlying mutation guard deadline without retrying it 1000 times', { timeout: 5000 }, async context => {
  const root = await fs.mkdtemp(join(tmpdir(), 'ka-guard-exhaustion-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = join(root, 'partition.lock'), guardPath = join(root, '.pipeline.mutation.lock');
  const seed = await acquirePipelineLock(target, { kind: 'fixture', key: 'seed', leaseMode: 'transient' });
  await releasePipelineLock(target, { token: seed.token });
  const guard = { ...seed, kind: 'lock_mutation', key: 'another-publisher' };
  await fs.writeFile(guardPath, JSON.stringify(guard));
  const originals = { copyFile: fs.copyFile, link: fs.link, now: Date.now };
  let deadlineAdvance = 0, guardAttempts = 0, operations = 0;
  try {
    Date.now = () => originals.now() + deadlineAdvance;
    for (const method of ['copyFile', 'link']) fs[method] = async (...args) => {
      if (args[1] === guardPath) {
        guardAttempts++; deadlineAdvance += 6000;
        // Bound the failing pre-fix test after proving a second outer retry.
        if (guardAttempts > 1) throw Object.assign(new Error('unexpected outer guard retry'), { code: 'TEST_RETRY_LIMIT' });
      }
      return originals[method](...args);
    };
    await assert.rejects(withMergePartitionPublication(target, () => { operations++; }), error => {
      assert.equal(error.code, 'PIPELINE_LOCKED');
      assert.deepEqual(error.lock, guard);
      return true;
    });
    assert.equal(guardAttempts, 1);
    assert.equal(operations, 0);
    assert.equal(await readPipelineLock(target), null);
    assert.deepEqual(await readPipelineLock(guardPath), guard, 'the competing owner must remain untouched');
  } finally {
    Date.now = originals.now; fs.copyFile = originals.copyFile; fs.link = originals.link;
  }
});

test('merge target contention still retries after the real target owner releases', { timeout: 5000 }, async context => {
  const root = await fs.mkdtemp(join(tmpdir(), 'ka-merge-target-busy-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = join(root, 'partition.lock');
  const original = await acquirePipelineLock(target, { kind: 'fixture', key: 'held-target', leaseMode: 'transient' });
  const originals = { copyFile: fs.copyFile, link: fs.link };
  let targetAttempts = 0, release;
  try {
    for (const method of ['copyFile', 'link']) fs[method] = async (...args) => {
      if (args[1] === target && ++targetAttempts === 1) {
        setImmediate(() => { release = releasePipelineLock(target, { token: original.token }); });
      }
      return originals[method](...args);
    };
    assert.equal(await withMergePartitionPublication(target, () => 'committed'), 'committed');
    await release;
    assert.ok(targetAttempts >= 2);
    assert.equal(await readPipelineLock(target), null);
    assert.equal(await readPipelineLock(join(root, '.pipeline.mutation.lock')), null);
  } finally {
    fs.copyFile = originals.copyFile; fs.link = originals.link;
    await release;
  }
});
