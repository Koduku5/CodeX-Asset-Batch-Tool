import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { acquirePipelineLock, readPipelineLock, releasePipelineLockIfPresent } from '../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';

test('published owner token survives mutation-guard cleanup failure and can be released later', { timeout: 4000 }, async context => {
  const root = await fs.mkdtemp(join(tmpdir(), 'mutation-recovery-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = join(root, 'run-control.json');
  const guardPath = join(root, '.pipeline.mutation.lock');
  const unlink = fs.unlink;
  let failCleanup = true;
  context.mock.method(fs, 'unlink', async (...args) => {
    if (args[0] === guardPath && failCleanup) throw Object.assign(new Error('guard cannot be removed yet'), { code: 'EACCES' });
    return unlink(...args);
  });
  const lock = await acquirePipelineLock(target, { kind: 'test', key: 'owner', leaseMode: 'transient' });
  assert.equal((await readPipelineLock(target)).token, lock.token, 'published token must reach its owner');
  await assert.rejects(releasePipelineLockIfPresent(target, { token: lock.token }), {
    code: 'PIPELINE_MUTATION_GUARD_RELEASE_PENDING'
  });
  failCleanup = false;
  assert.equal(await releasePipelineLockIfPresent(target, { token: lock.token }), true);
  assert.equal(await readPipelineLock(target), null);
  assert.equal(await readPipelineLock(guardPath), null);
});

test('mutation cleanup after successful target removal can be retried without losing idempotency', { timeout: 4000 }, async context => {
  const root = await fs.mkdtemp(join(tmpdir(), 'mutation-release-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = join(root, 'run-control.json');
  const guardPath = join(root, '.pipeline.mutation.lock');
  const lock = await acquirePipelineLock(target, { kind: 'test', key: 'owner', leaseMode: 'transient' });
  const unlink = fs.unlink;
  let failCleanup = true;
  context.mock.method(fs, 'unlink', async (...args) => {
    if (args[0] === guardPath && failCleanup) throw Object.assign(new Error('guard cleanup busy'), { code: 'EBUSY' });
    return unlink(...args);
  });
  await assert.rejects(releasePipelineLockIfPresent(target, { token: lock.token }));
  assert.equal(await readPipelineLock(target), null);
  failCleanup = false;
  assert.equal(await releasePipelineLockIfPresent(target, { token: lock.token }), false);
  assert.equal(await readPipelineLock(guardPath), null);
});

test('local contenders wait behind guard cleanup instead of competing with the owner', { timeout: 4000 }, async context => {
  const root = await fs.mkdtemp(join(tmpdir(), 'mutation-fairness-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const guardPath = join(root, '.pipeline.mutation.lock');
  const unlink = fs.unlink;
  const copyFile = fs.copyFile;
  let enter;
  const entered = new Promise(resolve => { enter = resolve; });
  let unblock;
  const blocked = new Promise(resolve => { unblock = resolve; });
  let pause = true;
  let publications = 0;
  context.mock.method(fs, 'unlink', async (...args) => {
    if (args[0] === guardPath && pause) { pause = false; enter(); await blocked; }
    return unlink(...args);
  });
  context.mock.method(fs, 'copyFile', async (...args) => {
    if (args[1] === guardPath) publications++;
    return copyFile(...args);
  });
  const targets = Array.from({ length: 13 }, (_, i) => join(root, `owner-${i}.json`));
  const payload = { kind: 'test', key: 'owner', leaseMode: 'transient' };
  const owner = acquirePipelineLock(targets[0], payload);
  await entered;
  const waiters = targets.slice(1).map(target => acquirePipelineLock(target, payload));
  try {
    await new Promise(resolve => setTimeout(resolve, 50));
    if (process.platform === 'win32') assert.equal(publications, 1, 'waiting readers cannot starve owner cleanup');
  } finally { unblock(); }
  const locks = await Promise.all([owner, ...waiters]);
  await Promise.all(locks.map((lock, i) => releasePipelineLockIfPresent(targets[i], { token: lock.token })));
  assert.equal(await readPipelineLock(guardPath), null);
});
