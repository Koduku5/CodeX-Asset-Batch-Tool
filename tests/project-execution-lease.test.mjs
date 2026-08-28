import assert from 'node:assert/strict';
import { lstat, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  acquireProjectExecutionLease,
  classifyProjectExecutionLease,
  createProjectExecutionId,
  normalizeProjectExecutionLease,
  projectExecutionLockPath,
  readProjectExecutionLease,
  releaseProjectExecutionLease,
  renewProjectExecutionLease
} from '../engine/scripts/lib/pipeline_runtime.mjs';
import {
  completeImageGenerationExecutionSession,
  ensureImageGenerationExecutionSession,
  parseImageJobCommandArguments,
  parseImageProgressCommandArguments,
  renewImageGenerationExecutionSession
} from '../engine/scripts/lib/image-job/execution-session.mjs';
import { screenplayStoragePaths } from '../engine/scripts/lib/project-storage-layout.mjs';

const makeCache = async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-execution-lease-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const cacheDir = path.join(root, 'cache');
  await mkdir(cacheDir);
  return cacheDir;
};

test('durable ImageGen execution leases have stable identity and token-checked rotation', async (context) => {
  const cacheDir = await makeCache(context);
  const executionId = createProjectExecutionId();
  const startedAt = '2026-08-10T01:00:00.000Z';
  const lease = await acquireProjectExecutionLease(cacheDir, {
    executionId,
    owner: 'builtin-imagegen',
    state: 'prepared',
    phase: 'generation',
    label: '等待内置 ImageGen 接管',
    startedAt,
    expiresAt: '2026-08-10T01:05:00.000Z'
  });

  assert.equal(lease.executionId, executionId);
  assert.equal(lease.key, executionId);
  assert.equal(lease.leaseMode, 'durable');
  assert.throws(() => normalizeProjectExecutionLease({ ...lease, label: { unsafe: true } }));
  await assert.rejects(
    renewProjectExecutionLease(cacheDir, { executionId }, { state: 'bogus' }),
    /结构无效/u
  );
  assert.equal((await readProjectExecutionLease(cacheDir)).token, lease.token);
  assert.equal(await classifyProjectExecutionLease(lease, {
    nowMs: Date.parse('2026-08-10T01:04:59.000Z')
  }), 'active');
  assert.equal(await classifyProjectExecutionLease(lease, {
    nowMs: Date.parse('2026-08-10T01:05:00.000Z')
  }), 'expired');

  const renewed = await renewProjectExecutionLease(cacheDir, {
    executionId,
    owner: 'builtin-imagegen'
  }, {
    state: 'running',
    expiresAt: '2026-08-10T01:10:00.000Z'
  });
  assert.equal(renewed.startedAt, startedAt);
  assert.equal(renewed.state, 'running');
  assert.notEqual(renewed.token, lease.token);
  for (const invalidExpected of [{}, { executionId: 'unsafe' }]) {
    await assert.rejects(
      releaseProjectExecutionLease(cacheDir, invalidExpected),
      /必须提供有效 executionId/u
    );
    assert.equal((await readProjectExecutionLease(cacheDir)).token, renewed.token);
  }
  await assert.rejects(releaseProjectExecutionLease(cacheDir, {
    executionId,
    owner: 'builtin-imagegen',
    token: lease.token
  }), /不属于当前执行会话/u);
  assert.equal((await readProjectExecutionLease(cacheDir)).token, renewed.token);
  assert.equal(await releaseProjectExecutionLease(cacheDir, {
    executionId,
    owner: 'builtin-imagegen',
    token: renewed.token
  }), true);
  assert.equal(await readProjectExecutionLease(cacheDir), null);

  const mutationLock = screenplayStoragePaths(cacheDir).mutationLock;
  await writeFile(mutationLock, `${JSON.stringify({
    ...renewed,
    kind: 'lock_mutation',
    key: 'project-execution.json',
    leaseMode: 'transient',
    processId: 2_147_483_647,
    processStartTime: '2026-08-10T00:00:00.000Z',
    token: 'stale-mutation-guard-token'
  }, null, 2)}\n`, 'utf8');
  assert.equal(await releaseProjectExecutionLease(cacheDir, {
    executionId,
    owner: 'builtin-imagegen',
    token: renewed.token
  }), false, 'false is returned only after the stale mutation guard is drained');
  assert.equal(await lstat(mutationLock).then(() => true).catch((error) => {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }), false);
});

test('worker argument parsers preserve legacy calls and bind an optional execution session', () => {
  const executionId = `execution-${'a'.repeat(32)}`;
  assert.deepEqual(parseImageJobCommandArguments(['.', '--resume', '--execution-id', executionId]), {
    skillRoot: path.resolve('.'), resume: true, onlyKey: '', executionId
  });
  assert.deepEqual(parseImageJobCommandArguments(['.', '--execution-id', executionId, '--only-key', '角色:A']), {
    skillRoot: path.resolve('.'), resume: false, onlyKey: '角色:A', executionId
  });
  assert.deepEqual(parseImageJobCommandArguments(['.', '--only-key', '角色:A', '--resume', '--execution-id', executionId]), {
    skillRoot: path.resolve('.'), resume: true, onlyKey: '角色:A', executionId
  });
  assert.deepEqual(parseImageProgressCommandArguments(['.', '角色:A', 'completed']), {
    skillRoot: path.resolve('.'), key: '角色:A', status: 'completed', executionId: ''
  });
  assert.deepEqual(parseImageProgressCommandArguments([
    '.', '角色:A', 'failed', '--execution-id', executionId
  ]), {
    skillRoot: path.resolve('.'), key: '角色:A', status: 'failed', executionId
  });
  assert.throws(() => parseImageJobCommandArguments(['.', '--execution-id', 'unsafe']));
});

test('ImageGen worker adopts, renews, and completes the handoff lease', async (context) => {
  const cacheDir = await makeCache(context);
  const executionId = `execution-${'b'.repeat(32)}`;
  await acquireProjectExecutionLease(cacheDir, {
    executionId,
    owner: 'builtin-imagegen',
    state: 'prepared',
    phase: 'generation',
    label: '等待内置 ImageGen 接管',
    startedAt: '2026-08-10T01:00:00.000Z',
    expiresAt: '2026-08-10T01:05:00.000Z'
  });

  const adopted = await ensureImageGenerationExecutionSession(cacheDir, executionId, {
    now: () => Date.parse('2026-08-10T01:01:00.000Z')
  });
  assert.equal(adopted.state, 'running');
  assert.equal(adopted.startedAt, '2026-08-10T01:00:00.000Z');
  assert.equal(adopted.expiresAt, '2026-08-10T01:06:00.000Z');

  const renewed = await renewImageGenerationExecutionSession(cacheDir, executionId, {
    now: () => Date.parse('2026-08-10T01:02:00.000Z')
  });
  assert.equal(renewed.expiresAt, '2026-08-10T01:07:00.000Z');
  await assert.rejects(
    completeImageGenerationExecutionSession(cacheDir, adopted),
    /不属于当前执行会话/u
  );
  assert.equal((await readProjectExecutionLease(cacheDir)).token, renewed.token);
  assert.equal(await completeImageGenerationExecutionSession(cacheDir, renewed), true);
  assert.equal(await readProjectExecutionLease(cacheDir), null);
});

test('worker cannot mint a project execution session without a native handoff lease', async (context) => {
  const cacheDir = await makeCache(context);
  await assert.rejects(
    ensureImageGenerationExecutionSession(cacheDir, `execution-${'c'.repeat(32)}`),
    (error) => error.code === 'PROJECT_EXECUTION_LOST'
  );
  assert.equal(await readProjectExecutionLease(cacheDir), null);
});

test('optional execution release never recreates a deleted cache directory', async (context) => {
  const cacheDir = await makeCache(context);
  const executionId = `execution-${'e'.repeat(32)}`;
  await rm(cacheDir, { recursive: true, force: true });
  assert.equal(await releaseProjectExecutionLease(cacheDir, {
    executionId,
    owner: 'builtin-imagegen'
  }), false);
  assert.equal(await lstat(cacheDir).then(() => true).catch((error) => {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }), false);
});

test('optional execution release fails closed for a non-directory lock parent', async (context) => {
  const cacheDir = await makeCache(context);
  const executionId = `execution-${'f'.repeat(32)}`;
  const lockDirectory = path.dirname(projectExecutionLockPath(cacheDir));
  await rm(lockDirectory, { recursive: true, force: true });
  await mkdir(path.dirname(lockDirectory), { recursive: true });
  await writeFile(lockDirectory, 'corrupt lock directory', 'utf8');
  await assert.rejects(
    releaseProjectExecutionLease(cacheDir, { executionId, owner: 'builtin-imagegen' }),
    /锁目录不是普通目录/u
  );
  assert.equal((await lstat(lockDirectory)).isFile(), true);
});
