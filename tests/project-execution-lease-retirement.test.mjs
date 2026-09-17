import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  acquireProjectExecutionLease,
  readProjectExecutionLease,
  releaseProjectExecutionLease
} from '../engine/scripts/lib/pipeline_runtime.mjs';
import { retireInactiveProjectExecutionLease } from '../src/server/project-execution-lease-retirement.mjs';

const expiredLease = (cacheDir, executionId) => acquireProjectExecutionLease(cacheDir, {
  executionId,
  owner: 'builtin-imagegen',
  state: 'prepared',
  phase: 'generation',
  label: 'expired handoff',
  startedAt: '2026-08-10T00:00:00.000Z',
  expiresAt: '2026-08-10T00:05:00.000Z'
});

test('inactive execution lease retirement owns lifecycle mechanics and leaves policy to its adapter', async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-lease-retirement-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const nowMs = new Date('2026-08-10T01:00:00.000Z').getTime();

  const lease = await expiredLease(root, `execution-${'1'.repeat(32)}`);
  let inspectedId = null;
  await retireInactiveProjectExecutionLease({
    cacheDir: root,
    leaseValue: lease,
    nowMs,
    assertRetirable: async (candidate) => { inspectedId = candidate.executionId; }
  });
  assert.equal(inspectedId, lease.executionId);
  assert.equal(await readProjectExecutionLease(root), null);

  const active = await acquireProjectExecutionLease(root, {
    executionId: `execution-${'2'.repeat(32)}`,
    owner: 'builtin-imagegen', state: 'prepared', phase: 'generation', label: 'active handoff',
    startedAt: '2026-08-10T00:59:00.000Z', expiresAt: '2026-08-10T01:05:00.000Z'
  });
  let inspectedActive = false;
  await assert.rejects(
    retireInactiveProjectExecutionLease({
      cacheDir: root, leaseValue: active, nowMs,
      assertRetirable: async () => { inspectedActive = true; }
    }),
    (error) => error.code === 'PROJECT_TASK_BUSY' && error.status === 409
  );
  assert.equal(inspectedActive, false);
  await releaseProjectExecutionLease(root, active);

  await assert.rejects(
    retireInactiveProjectExecutionLease({
      cacheDir: root, leaseValue: { damaged: true }, nowMs,
      context: 'external-asset-registration', assertRetirable: async () => {}
    }),
    (error) => error.code === 'PROJECT_TASK_BUSY'
      && error.message === '项目执行租约无效，外部资产表未注册'
  );

  const racing = await expiredLease(root, `execution-${'3'.repeat(32)}`);
  let replacement;
  await assert.rejects(
    retireInactiveProjectExecutionLease({
      cacheDir: root, leaseValue: racing, nowMs,
      assertRetirable: async () => {
        await releaseProjectExecutionLease(root, racing);
        replacement = await expiredLease(root, `execution-${'4'.repeat(32)}`);
      }
    }),
    (error) => error.code === 'PROJECT_TASK_BUSY'
      && error.message === '项目执行租约在恢复期间发生变化，请重试'
  );
  assert.equal((await readProjectExecutionLease(root)).executionId, replacement.executionId);
  await releaseProjectExecutionLease(root, replacement);
});
