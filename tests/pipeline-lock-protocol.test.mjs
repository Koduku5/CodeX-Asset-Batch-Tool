import assert from 'node:assert/strict';
import { constants as fsConstants } from 'node:fs';
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  acquirePipelineLock,
  acquireProjectExecutionLease,
  createProjectExecutionId,
  readPipelineLock,
  readProjectExecutionLease,
  releasePipelineLock,
  releaseProjectExecutionLease,
  renewProjectExecutionLease,
  runWithProjectExecutionContext,
  rotatePipelineLock
} from '../engine/scripts/lib/pipeline_runtime.mjs';

test('transient project execution leases renew stage without rotating owner identity', async (context) => {
  const { root } = await makeLockPath(context);
  const executionId = createProjectExecutionId();
  const acquired = await acquireProjectExecutionLease(root, {
    executionId,
    owner: 'pipeline',
    state: 'queued',
    phase: 'split',
    label: 'pipeline task',
    action: 'run-full-pipeline'
  });
  const renewed = await renewProjectExecutionLease(root, {
    executionId,
    owner: 'pipeline'
  }, {
    state: 'running',
    phase: 'excel',
    taskId: 'task-renew-stage'
  });

  assert.equal(renewed.token, acquired.token);
  assert.equal(renewed.createdAt, acquired.createdAt);
  assert.equal(renewed.phase, 'excel');
  assert.equal(renewed.taskId, 'task-renew-stage');
  assert.deepEqual(await readProjectExecutionLease(root), renewed);
  await releaseProjectExecutionLease(root, {
    executionId,
    owner: 'pipeline',
    token: renewed.token
  });
});
import { publishJsonExclusive } from '../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';

const makeLockPath = async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-lock-cas-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  return { root, lockPath: path.join(root, '.pipeline.lock') };
};

const assertGuardClean = async (root) => {
  const entries = await readdir(root);
  assert.equal(entries.includes('.pipeline.mutation.lock'), false);
  assert.deepEqual(entries.filter((entry) => entry.includes('.publish-')), []);
};
const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

test('exclusive JSON publish failure before linking leaves no target or candidate', async (context) => {
  const { root, lockPath } = await makeLockPath(context);
  await assert.rejects(
    publishJsonExclusive(lockPath, { owner: 'candidate' }, {
      beforePublish: () => { throw new Error('injected before publish'); }
    }),
    /injected before publish/u
  );
  assert.equal(await readPipelineLock(lockPath), null);
  await assertGuardClean(root);
});

test('exclusive JSON publish never overwrites an existing target', async (context) => {
  const { root, lockPath } = await makeLockPath(context);
  const original = `${JSON.stringify({ owner: 'original' })}\n`;
  await writeFile(lockPath, original, 'utf8');
  await assert.rejects(
    publishJsonExclusive(lockPath, { owner: 'replacement' }),
    (error) => error?.code === 'EEXIST'
  );
  assert.equal(await readFile(lockPath, 'utf8'), original);
  await assertGuardClean(root);
});

test('Windows exclusive JSON publication copies one complete candidate exclusively', async (context) => {
  const { root, lockPath } = await makeLockPath(context);
  const calls = [];
  await publishJsonExclusive(lockPath, { owner: 'windows-copy' }, {
    platform: 'win32',
    copyFile: async (source, target, mode) => {
      calls.push([path.basename(source), path.basename(target), mode]);
      await copyFile(source, target, mode);
    },
    link: async () => { throw new Error('Windows publication must not create a hard link'); }
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0][1], '.pipeline.lock');
  assert.equal(calls[0][2], fsConstants.COPYFILE_EXCL);
  assert.deepEqual(JSON.parse(await readFile(lockPath, 'utf8')), { owner: 'windows-copy' });
  await assertGuardClean(root);
});

test('two concurrent exclusive JSON publishers have exactly one winner', async (context) => {
  const { root, lockPath } = await makeLockPath(context);
  const results = await Promise.allSettled([
    publishJsonExclusive(lockPath, { owner: 'first' }),
    publishJsonExclusive(lockPath, { owner: 'second' })
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter((result) => result.status === 'rejected'
    && result.reason?.code === 'EEXIST').length, 1);
  const saved = JSON.parse(await readFile(lockPath, 'utf8'));
  assert.equal(['first', 'second'].includes(saved.owner), true);
  await assertGuardClean(root);
});

test('candidate cleanup failure cannot revoke an already published lock', async (context) => {
  const { lockPath } = await makeLockPath(context);
  await publishJsonExclusive(lockPath, { owner: 'published' }, {
    remove: async () => {
      throw Object.assign(new Error('filter driver kept candidate open'), { code: 'EPERM' });
    }
  });
  assert.deepEqual(JSON.parse(await readFile(lockPath, 'utf8')), { owner: 'published' });
});

test('normal target and mutation-guard publishing leaves no candidates', async (context) => {
  const { root, lockPath } = await makeLockPath(context);
  const lock = await acquirePipelineLock(lockPath, {
    kind: 'test', key: 'exclusive-publish', leaseMode: 'durable'
  });
  assert.equal((await readPipelineLock(lockPath)).token, lock.token);
  await assertGuardClean(root);
  await releasePipelineLock(lockPath, { token: lock.token });
  await assertGuardClean(root);
});

test('the same durable token can rotate successfully at most once', async (context) => {
  const { root, lockPath } = await makeLockPath(context);
  const original = await acquirePipelineLock(lockPath, {
    kind: 'image_generation', key: '角色:A', leaseMode: 'durable'
  });
  const results = await Promise.allSettled([
    rotatePipelineLock(lockPath, { token: original.token }, { transition: 'first' }),
    rotatePipelineLock(lockPath, { token: original.token }, { transition: 'second' })
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter((result) => result.status === 'rejected').length, 1);
  const current = await readPipelineLock(lockPath);
  assert.notEqual(current.token, original.token);
  assert.equal(['first', 'second'].includes(current.transition), true);
  await releasePipelineLock(lockPath, { token: current.token });
  await assertGuardClean(root);
});

test('rotate and release cannot both consume the same old token', async (context) => {
  const { root, lockPath } = await makeLockPath(context);
  const original = await acquirePipelineLock(lockPath, {
    kind: 'image_generation', key: '角色:B', leaseMode: 'durable'
  });
  const results = await Promise.allSettled([
    rotatePipelineLock(lockPath, { token: original.token }, { transition: 'rotated' }),
    releasePipelineLock(lockPath, { token: original.token })
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter((result) => result.status === 'rejected').length, 1);
  const current = await readPipelineLock(lockPath);
  if (current) {
    assert.equal(current.transition, 'rotated');
    await releasePipelineLock(lockPath, { token: current.token });
  }
  await assertGuardClean(root);
});

test('an outer project lease authorizes only matching inner lock acquisitions', async (context) => {
  const { root, lockPath } = await makeLockPath(context);
  const executionId = createProjectExecutionId();
  const lease = await acquireProjectExecutionLease(root, {
    executionId,
    owner: 'pipeline',
    state: 'queued',
    phase: 'split',
    label: 'test pipeline'
  });
  const innerPayload = {
    kind: 'queue_build', key: 'image_queue', leaseMode: 'transient'
  };
  await assert.rejects(
    acquirePipelineLock(lockPath, innerPayload),
    (error) => error?.code === 'PIPELINE_LOCKED'
  );
  await assert.rejects(
    acquirePipelineLock(lockPath, { ...innerPayload, executionId: createProjectExecutionId() }),
    (error) => error?.code === 'PIPELINE_LOCKED'
  );
  const inner = await acquirePipelineLock(lockPath, { ...innerPayload, executionId });
  assert.equal(inner.executionId, executionId);
  await releasePipelineLock(lockPath, { token: inner.token, executionId });
  await releaseProjectExecutionLease(root, {
    executionId,
    owner: 'pipeline',
    token: lease.token
  });
  await assertGuardClean(root);
});

test('analysis resume adopts a new outer execution while stale callers are rejected', async (context) => {
  const { root, lockPath } = await makeLockPath(context);
  const previousExecutionId = createProjectExecutionId();
  const analysis = await acquirePipelineLock(lockPath, {
    kind: 'analysis_episode',
    key: 'episode:1',
    executionId: previousExecutionId,
    leaseMode: 'durable'
  });
  const maintenanceId = createProjectExecutionId();
  const maintenance = await acquireProjectExecutionLease(root, {
    executionId: maintenanceId,
    owner: 'server-operation',
    state: 'running',
    phase: 'operation',
    label: 'maintenance must not adopt analysis'
  });
  await assert.rejects(
    runWithProjectExecutionContext(maintenance, () => rotatePipelineLock(
      lockPath,
      { token: analysis.token },
      { resumedAt: '2026-08-10T07:59:00.000Z' }
    )),
    (error) => error?.code === 'PIPELINE_LOCKED'
  );
  await releaseProjectExecutionLease(root, {
    executionId: maintenanceId,
    owner: 'server-operation',
    token: maintenance.token
  });
  const nextExecutionId = createProjectExecutionId();
  const lease = await acquireProjectExecutionLease(root, {
    executionId: nextExecutionId,
    owner: 'pipeline',
    state: 'queued',
    phase: 'analysis',
    label: 'resume analysis'
  });
  await assert.rejects(
    releasePipelineLock(lockPath, { token: analysis.token, executionId: previousExecutionId }),
    (error) => error?.code === 'PIPELINE_LOCKED'
  );
  await assert.rejects(
    runWithProjectExecutionContext(lease, () => releasePipelineLock(
      lockPath,
      { token: analysis.token }
    )),
    (error) => error?.code === 'PIPELINE_LOCKED'
  );
  const resumed = await runWithProjectExecutionContext(lease, () => rotatePipelineLock(
    lockPath,
    { token: analysis.token },
    { resumedAt: '2026-08-10T08:00:00.000Z' }
  ));
  assert.equal(resumed.executionId, nextExecutionId);
  await runWithProjectExecutionContext(lease, () => releasePipelineLock(
    lockPath,
    { token: resumed.token }
  ));
  await releaseProjectExecutionLease(root, {
    executionId: nextExecutionId,
    owner: 'pipeline',
    token: lease.token
  });
  await assertGuardClean(root);
});

test('a partially written mutation guard is retried as busy only until its owner releases it', async (context) => {
  const { root, lockPath } = await makeLockPath(context);
  const guardPath = path.join(root, '.pipeline.mutation.lock');
  await writeFile(guardPath, '', 'utf8');
  const owner = (async () => {
    await delay(15);
    const now = new Date().toISOString();
    await writeFile(guardPath, `${JSON.stringify({
      protocolVersion: 2,
      kind: 'lock_mutation',
      key: '.pipeline.lock',
      leaseMode: 'transient',
      processId: process.pid,
      processStartTime: new Date(Date.now() - process.uptime() * 1000).toISOString(),
      host: os.hostname(),
      token: 'partial-write-owner',
      createdAt: now,
      updatedAt: now
    })}\n`, 'utf8');
    await delay(25);
    await rm(guardPath, { force: true });
  })();
  const lock = await acquirePipelineLock(lockPath, {
    kind: 'test', key: 'after-partial-guard', leaseMode: 'transient'
  });
  await owner;
  assert.equal(lock.key, 'after-partial-guard');
  await releasePipelineLock(lockPath, { token: lock.token });
  await assertGuardClean(root);
});
