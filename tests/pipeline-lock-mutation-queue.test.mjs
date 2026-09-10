import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { acquirePipelineLock, readPipelineLock, releasePipelineLock } from '../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';

const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
const identity = key => ({ kind: 'screenplay_lock_queue_test', key, leaseMode: 'transient' });
const fixture = async context => {
  const root = await fs.mkdtemp(join(tmpdir(), 'ka-lock-mutation-queue-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
};
const blockPublication = target => {
  const entered = deferred(), release = deferred(), originals = { copyFile: fs.copyFile, link: fs.link };
  for (const method of ['copyFile', 'link']) fs[method] = async (...args) => {
    if (args[1] === target) { entered.resolve(); await release.promise; }
    return originals[method](...args);
  };
  return { entered: entered.promise, release: release.resolve,
    restore: () => { fs.copyFile = originals.copyFile; fs.link = originals.link; } };
};

test('same-process publication cannot consume a queued release guard deadline and orphan its live target', { timeout: 5000 }, async context => {
  const root = await fixture(context), targetA = join(root, 'run-control.lock'), targetB = join(root, 'partition.lock');
  const heldA = await acquirePipelineLock(targetA, identity('run-control'));
  const blocker = blockPublication(targetB), originalNow = Date.now;
  let acquisition, release;
  try {
    acquisition = acquirePipelineLock(targetB, identity('partition'), { recoverStale: false });
    await blocker.entered;
    release = releasePipelineLock(targetA, { token: heldA.token }).then(() => ({ released: true }), error => ({ error }));
    // The real OS publication is still holding this process's shared guard.
    // Advancing only its deadline clock makes the former 5 s collision fast.
    Date.now = () => originalNow() + 6000;
    await new Promise(resolve => setTimeout(resolve, 30));
    blocker.release();
    const heldB = await acquisition, outcome = await release;
    assert.equal(outcome.error, undefined, 'local contention must queue before starting the external guard deadline');
    assert.equal(outcome.released, true);
    assert.equal(await readPipelineLock(targetA), null, 'successful release cannot leave an owner-alive orphan');
    await releasePipelineLock(targetB, { token: heldB.token });
    assert.equal(await readPipelineLock(join(root, '.pipeline.mutation.lock')), null);
  } finally {
    blocker.release(); Date.now = originalNow; blocker.restore();
    await Promise.allSettled([acquisition, release].filter(Boolean));
  }
});

test('a failed queued owner check does not poison the next release or block a different guard directory', { timeout: 5000 }, async context => {
  const root = await fixture(context), otherRoot = await fixture(context);
  const targetA = join(root, 'run-control.lock'), targetB = join(root, 'partition.lock');
  const heldA = await acquirePipelineLock(targetA, identity('run-control'));
  const blocker = blockPublication(targetB);
  let acquisition, invalidRelease, validRelease;
  try {
    acquisition = acquirePipelineLock(targetB, identity('partition'), { recoverStale: false });
    await blocker.entered;
    invalidRelease = releasePipelineLock(targetA, { token: 'wrong-token' }).then(() => ({ released: true }), error => ({ error }));
    validRelease = releasePipelineLock(targetA, { token: heldA.token });
    const otherTarget = join(otherRoot, 'independent.lock'), other = await acquirePipelineLock(otherTarget, identity('independent'));
    await releasePipelineLock(otherTarget, { token: other.token });
    assert.equal(await readPipelineLock(targetA) !== null, true);
    blocker.release();
    const heldB = await acquisition, invalid = await invalidRelease;
    assert.equal(invalid.error?.code, 'PIPELINE_LOCK_IDENTITY_MISMATCH');
    await validRelease;
    assert.equal(await readPipelineLock(targetA), null);
    await releasePipelineLock(targetB, { token: heldB.token });
    assert.equal(await readPipelineLock(join(root, '.pipeline.mutation.lock')), null);
  } finally {
    blocker.release(); blocker.restore();
    await Promise.allSettled([acquisition, invalidRelease, validRelease].filter(Boolean));
  }
});
