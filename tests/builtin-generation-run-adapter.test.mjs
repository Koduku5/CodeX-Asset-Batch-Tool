import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BuiltinGenerationRunAdapter,
  BuiltinGenerationRunAdapterError,
  builtinGenerationRunDto
} from '../src/ui/services/builtin-generation-run-adapter.mjs';

const status = (overrides = {}) => ({
  version: 1,
  projectId: 'project-a',
  runId: 'builtin-run-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  desiredState: 'running',
  mode: 'reuse-or-build',
  phase: 'classifying',
  reasonCode: 'QUEUE_NOT_BUILT',
  message: '正在判断提示词分支并建立最终队列',
  counts: {
    total: 3, selected: 3, unselected: 0, pending: 3, completed: 0, failed: 0, active: 0
  },
  retry: { attempt: 0, nextRetryAt: null, lastError: '' },
  presetConfirmedAt: '2026-08-20T08:00:00.000Z',
  updatedAt: '2026-08-20T08:00:01.000Z',
  canStart: false,
  canPause: true,
  canContinue: false,
  canReclassify: true,
  canCancel: true,
  ...overrides
});

const response = (data, { ok = true, statusCode = 200 } = {}) => ({
  ok: statusCode >= 200 && statusCode < 300,
  async json() {
    return ok ? { ok: true, data } : { ok: false, error: { code: 'FAILED', message: 'failed' } };
  }
});

test('builtin generation run adapter uses the strict project-scoped command protocol', async () => {
  const calls = [];
  const adapter = new BuiltinGenerationRunAdapter({
    baseUrl: 'http://127.0.0.1:3100/',
    async fetchImpl(url, options) {
      calls.push({ url, options });
      return response(status());
    }
  });

  await adapter.getStatus({ projectId: 'project-a' });
  await adapter.start({
    projectId: 'project-a',
    mode: 'reclassify-selected',
    expectedPresetConfirmedAt: '2026-08-20T08:00:00.000Z'
  });
  await adapter.continueRun({ projectId: 'project-a' });
  await adapter.abandonRecovery({ projectId: 'project-a' });
  await adapter.pause({ projectId: 'project-a' });
  await adapter.cancel({ projectId: 'project-a' });
  await adapter.cancelPendingRebuild({ projectId: 'project-a' });
  await adapter.recheckQuarantinedResult({ projectId: 'project-a', claimId: 'claim-a' });
  await adapter.discardQuarantinedResult({
    projectId: 'project-a', claimId: 'claim-a', requeue: true, confirmed: true
  });

  assert.deepEqual(calls.map(({ url, options }) => [url, options.method]), [
    ['http://127.0.0.1:3100/api/projects/project-a/builtin-generation/run', 'GET'],
    ['http://127.0.0.1:3100/api/projects/project-a/builtin-generation/run/start', 'POST'],
    ['http://127.0.0.1:3100/api/projects/project-a/builtin-generation/run/continue', 'POST'],
    ['http://127.0.0.1:3100/api/projects/project-a/builtin-generation/run/abandon-recovery', 'POST'],
    ['http://127.0.0.1:3100/api/projects/project-a/builtin-generation/run/pause', 'POST'],
    ['http://127.0.0.1:3100/api/projects/project-a/builtin-generation/run', 'DELETE'],
    ['http://127.0.0.1:3100/api/projects/project-a/builtin-generation/run/cancel-pending-rebuild', 'POST'],
    ['http://127.0.0.1:3100/api/projects/project-a/builtin-generation/run/quarantined-results/recheck', 'POST'],
    ['http://127.0.0.1:3100/api/projects/project-a/builtin-generation/run/quarantined-results/discard', 'POST']
  ]);
  assert.deepEqual(JSON.parse(calls[1].options.body), {
    mode: 'reclassify-selected',
    expectedPresetConfirmedAt: '2026-08-20T08:00:00.000Z'
  });
  assert.equal(calls[2].options.body, undefined);
  assert.equal(calls[3].options.body, undefined);
  assert.deepEqual(JSON.parse(calls[7].options.body), { claimId: 'claim-a' });
  assert.deepEqual(JSON.parse(calls[8].options.body), {
    claimId: 'claim-a', requeue: true, confirmed: true
  });
});

test('discard adapter refuses unconfirmed or ambiguous destructive requests locally', async () => {
  let requests = 0;
  const adapter = new BuiltinGenerationRunAdapter({
    async fetchImpl() { requests += 1; return response(status()); }
  });
  assert.throws(
    () => adapter.discardQuarantinedResult({
      projectId: 'project-a', claimId: 'claim-a', requeue: true, confirmed: false
    }),
    (error) => error.code === 'QUARANTINE_DISCARD_CONFIRMATION_REQUIRED'
  );
  assert.throws(
    () => adapter.discardQuarantinedResult({
      projectId: 'project-a', claimId: 'claim-a', requeue: 'yes', confirmed: true
    }),
    (error) => error.code === 'INVALID_QUARANTINE_ACTION'
  );
  assert.equal(requests, 0);
});

test('builtin generation run DTO rejects protocol drift and unknown fields', () => {
  const compatible = builtinGenerationRunDto(status());
  assert.equal(compatible.version, 4);
  assert.equal(compatible.recovery.state, 'idle');
  assert.equal(compatible.cancellation.state, 'idle');
  assert.equal(compatible.sessionTermination.state, 'idle');
  assert.deepEqual(compatible.quarantinedResults, []);
  assert.equal(compatible.blockedCount, 0);
  assert.equal(compatible.projectIntegrityBlocked, false);
  assert.equal(compatible.pendingRebuildConfig, null);
  assert.throws(
    () => builtinGenerationRunDto({ ...status(), version: 2 }),
    (error) => error instanceof BuiltinGenerationRunAdapterError
      && error.code === 'INVALID_RESPONSE'
  );
  assert.throws(
    () => builtinGenerationRunDto({ ...status(), workerPayload: 'secret' }),
    (error) => error instanceof BuiltinGenerationRunAdapterError
      && error.code === 'INVALID_RESPONSE'
  );
  assert.throws(
    () => builtinGenerationRunDto(status({ runId: 'bad-run-id' })),
    (error) => error instanceof BuiltinGenerationRunAdapterError
      && error.code === 'INVALID_RESPONSE'
  );
});

test('v4 DTO fails closed to a generic presentation for unknown blocked phases', () => {
  const compatible = structuredClone(builtinGenerationRunDto(status()));
  const blocked = builtinGenerationRunDto({
    ...compatible,
    phase: 'future_integrity_hold',
    reasonCode: 'FUTURE_BLOCK_STATE',
    message: 'untrusted future message'
  });
  assert.equal(blocked.phase, 'attention-required');
  assert.equal(blocked.reasonCode, 'UNKNOWN_INTEGRITY_BLOCK');
  assert.match(blocked.message, /无法识别的安全阻断状态/u);
  assert.equal(blocked.canStart, false);
});

test('v4 DTO independently normalizes omitted safety fields before presenting a blocked state', () => {
  const current = structuredClone(builtinGenerationRunDto(status()));
  delete current.quarantinedResults;
  current.blockedCount = 2;
  delete current.pendingRebuildConfig;
  delete current.canCancelPendingRebuild;
  current.phase = 'future_integrity_hold';
  current.projectIntegrityBlocked = true;

  const blocked = builtinGenerationRunDto(current);
  assert.deepEqual(blocked.quarantinedResults, []);
  assert.equal(blocked.blockedCount, 2);
  assert.equal(blocked.pendingRebuildConfig, null);
  assert.equal(blocked.canCancelPendingRebuild, false);
  assert.equal(blocked.phase, 'attention-required');
  assert.match(blocked.message, /无法识别的安全阻断状态/u);
});

test('builtin generation run adapter rejects stale project and invalid start snapshots', async () => {
  const adapter = new BuiltinGenerationRunAdapter({
    async fetchImpl() { return response(status({ projectId: 'project-b' })); }
  });
  await assert.rejects(
    adapter.getStatus({ projectId: 'project-a' }),
    (error) => error instanceof BuiltinGenerationRunAdapterError
      && error.code === 'PROJECT_MISMATCH'
  );
  assert.throws(
    () => adapter.start({
      projectId: 'project-a',
      mode: 'reuse-or-build',
      expectedPresetConfirmedAt: 'not-a-time'
    }),
    (error) => error instanceof BuiltinGenerationRunAdapterError
      && error.code === 'INVALID_RUN_REQUEST'
  );
});
