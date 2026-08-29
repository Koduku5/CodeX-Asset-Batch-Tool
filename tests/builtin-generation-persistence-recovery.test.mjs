import assert from 'node:assert/strict';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import {
  createLegacyHandoffRecoveryPort,
  createPersistenceRecoveryController
} from '../src/server/builtin-generation/persistence-recovery.mjs';
import { createQuarantinedResult } from '../src/server/builtin-generation/quarantined-result-contract.mjs';
import { beginGenerationCancellation } from '../src/server/builtin-generation/generation-control-port.mjs';
import { createBuiltinGenerationRun } from '../src/server/builtin-generation/supervisor-state.mjs';

const makeClock = () => {
  let milliseconds = Date.parse('2026-08-29T00:00:00.000Z');
  return () => new Date(milliseconds++);
};

const initialRun = (now) => {
  const run = createBuiltinGenerationRun({
    runId: `builtin-run-${'a'.repeat(32)}`,
    mode: 'reuse-or-build',
    presetConfirmedAt: '2026-08-28T00:00:00.000Z',
    now: now().toISOString()
  });
  return {
    ...run,
    phase: 'recovering-output',
    persistenceRecovery: {
      ...run.persistenceRecovery,
      state: 'pending',
      detected: 1
    }
  };
};

const runController = async (decision, {
  schedules = 1,
  rescheduleAfterDone = false
} = {}) => {
  const now = makeClock();
  let run = initialRun(now);
  let portCalls = 0;
  let writes = 0;
  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });
  const controller = createPersistenceRecoveryController({
    async readRun() { return run; },
    async commitObservedRun(_projectId, observed, mutate) {
      if (!isDeepStrictEqual(run, observed)) return { committed: false, run };
      run = mutate(run);
      writes += 1;
      if (writes >= 2) resolveDone();
      return { committed: true, run };
    },
    withProjectSerial: async (_projectId, operation) => operation(),
    recoveryPort: {
      async recoverProject(input) {
        portCalls += 1;
        assert.equal(input.projectId, 'project-a');
        if (decision instanceof Error) throw decision;
        return decision;
      }
    },
    now
  });
  for (let index = 0; index < schedules; index += 1) controller.schedule('project-a');
  await Promise.race([
    done,
    new Promise((_, reject) => setTimeout(
      () => reject(new Error('controller did not finish')),
      2_000
    ))
  ]);
  if (rescheduleAfterDone) {
    await new Promise((resolve) => setImmediate(resolve));
    controller.schedule('project-a');
    await new Promise((resolve) => setImmediate(resolve));
  }
  return { portCalls, run, writes };
};

test('generation controller consumes RecoveryPort once and never invents retry quota', async () => {
  const result = await runController({
    state: 'recovered',
    detected: 1,
    recovered: 1,
    retryQueued: 0,
    blocked: 0,
    nextRetryAt: null,
    message: 'original image recovered',
    quarantinedResults: [],
    blockedCount: 0,
    projectIntegrityBlocked: false
  }, { schedules: 2 });
  assert.equal(result.portCalls, 1, 'same-project schedules must be single-flight');
  assert.equal(result.run.persistenceRecovery.state, 'recovered');
  assert.equal(result.run.persistenceRecovery.retryQueued, 0);
  assert.equal(result.run.phase, 'recovering');
});

test('a recovery result that loses the run CAS cannot overwrite peer cancellation intent', async () => {
  const now = makeClock();
  let run = initialRun(now);
  let releaseRecovery;
  let markRecoveryEntered;
  let markFinalCommitAttempted;
  const recoveryEntered = new Promise((resolve) => { markRecoveryEntered = resolve; });
  const finalCommitAttempted = new Promise((resolve) => { markFinalCommitAttempted = resolve; });
  let commits = 0;
  const controller = createPersistenceRecoveryController({
    async readRun() { return run; },
    async commitObservedRun(_projectId, observed, mutate) {
      commits += 1;
      if (!isDeepStrictEqual(run, observed)) {
        if (commits === 2) markFinalCommitAttempted();
        return { committed: false, run };
      }
      run = mutate(run);
      if (commits === 2) markFinalCommitAttempted();
      return { committed: true, run };
    },
    withProjectSerial: async (_projectId, operation) => operation(),
    recoveryPort: {
      async recoverProject() {
        markRecoveryEntered();
        return new Promise((resolve) => {
          releaseRecovery = () => resolve({
            state: 'recovered',
            detected: 1,
            recovered: 1,
            retryQueued: 0,
            blocked: 0,
            nextRetryAt: null,
            message: 'original image recovered',
            quarantinedResults: [],
            blockedCount: 0,
            projectIntegrityBlocked: false
          });
        });
      }
    },
    now
  });

  controller.schedule('project-a');
  await recoveryEntered;
  run = beginGenerationCancellation({
    run,
    postCancelIntent: 'none',
    pendingRebuildConfig: null,
    observedAt: now().toISOString()
  });
  const cancellation = structuredClone(run.cancellation);
  releaseRecovery();
  await finalCommitAttempted;

  assert.equal(run.desiredState, 'cancelled');
  assert.equal(run.postCancelIntent, 'none');
  assert.deepEqual(run.cancellation, cancellation);
});

test('retry_wait preserves the original claim and uses the port retry time', async () => {
  const nextRetryAt = '2026-08-29T00:00:10.000Z';
  const { run } = await runController({
    state: 'retry_wait',
    detected: 1,
    recovered: 0,
    retryQueued: 0,
    blocked: 0,
    nextRetryAt,
    message: 'filesystem temporarily unavailable',
    quarantinedResults: [],
    blockedCount: 0,
    projectIntegrityBlocked: false
  });
  assert.equal(run.persistenceRecovery.state, 'retry_wait');
  assert.equal(run.persistenceRecovery.nextRetryAt, nextRetryAt);
  assert.equal(run.persistenceRecovery.retryQueued, 0);
  assert.equal(run.phase, 'recovering-output');
});

test('retry_wait keeps claim-local quarantines visible while other claims continue recovery', async () => {
  const quarantined = createQuarantinedResult({
    claimId: 'claim-local-block',
    executionId: 'execution-a',
    lane: 'generation',
    assetKey: 'asset-a',
    reasonCode: 'PNG_SHA256_MISMATCH',
    message: 'local mismatch',
    createdAt: '2026-08-29T00:00:00.000Z'
  });
  const nextRetryAt = '2026-08-29T00:00:10.000Z';
  const { run } = await runController({
    state: 'retry_wait',
    detected: 2,
    recovered: 0,
    retryQueued: 0,
    blocked: 1,
    nextRetryAt,
    message: 'one claim blocked while another waits',
    quarantinedResults: [quarantined],
    blockedCount: 1,
    projectIntegrityBlocked: false
  });
  assert.equal(run.phase, 'recovering-output');
  assert.equal(run.persistenceRecovery.state, 'retry_wait');
  assert.equal(run.persistenceRecovery.blocked, 1);
  assert.equal(run.persistenceRecovery.nextRetryAt, nextRetryAt);
  assert.deepEqual(run.quarantinedResults, [quarantined]);
  assert.equal(run.blockedCount, 1);
});

test('controller retries only classified environment errors and fails closed otherwise', async () => {
  const local = new Error('filesystem unavailable');
  local.code = 'EPERM';
  const localRun = (await runController(local)).run;
  assert.equal(localRun.phase, 'recovering-output');
  assert.equal(localRun.persistenceRecovery.state, 'retry_wait');
  assert.notEqual(localRun.persistenceRecovery.nextRetryAt, null);

  const integrity = new Error('formal output conflict');
  integrity.code = 'IMAGEGEN_RECOVERY_INTEGRITY_CONFLICT';
  integrity.reasonCode = 'FORMAL_OUTPUT_HASH_CONFLICT';
  const integrityResult = await runController(integrity, { rescheduleAfterDone: true });
  const integrityRun = integrityResult.run;
  assert.equal(integrityRun.phase, 'attention-required');
  assert.equal(integrityRun.persistenceRecovery.state, 'blocked');
  assert.equal(integrityRun.persistenceRecovery.nextRetryAt, null);
  assert.equal(integrityResult.portCalls, 1, 'blocked recovery must not loop');

  const malformedDecisionRun = (await runController({ state: 'future' })).run;
  assert.equal(malformedDecisionRun.phase, 'attention-required');
  assert.equal(malformedDecisionRun.persistenceRecovery.state, 'blocked');
  assert.equal(malformedDecisionRun.persistenceRecovery.nextRetryAt, null);
});

test('claim and project integrity decisions finish as completed_with_blocked', async () => {
  for (const [reasonCode, state, projectIntegrityBlocked] of [
    ['PNG_SHA256_MISMATCH', 'integrity_blocked', false],
    ['FORMAL_OUTPUT_HASH_CONFLICT', 'project_integrity_blocked', true]
  ]) {
    const quarantined = createQuarantinedResult({
      claimId: `claim-${state.replaceAll('_', '-')}`,
      executionId: 'execution-a',
      lane: 'generation',
      assetKey: 'asset-a',
      reasonCode,
      message: reasonCode,
      createdAt: '2026-08-29T00:00:00.000Z'
    });
    const { run } = await runController({
      state,
      detected: 1,
      recovered: 0,
      retryQueued: 0,
      blocked: 1,
      nextRetryAt: null,
      message: reasonCode,
      quarantinedResults: [quarantined],
      blockedCount: 1,
      projectIntegrityBlocked
    });
    assert.equal(run.phase, 'completed_with_blocked', state);
    assert.equal(run.blockedCount, 1, state);
    assert.equal(run.projectIntegrityBlocked, projectIntegrityBlocked, state);
    assert.equal(run.persistenceRecovery.retryQueued, 0, state);
  }
});

test('no_trusted_image requires attention without auto-requeue', async () => {
  const { run } = await runController({
    state: 'no_trusted_image',
    detected: 1,
    recovered: 0,
    retryQueued: 0,
    blocked: 0,
    nextRetryAt: null,
    message: 'old turn terminated without a trusted image',
    quarantinedResults: [],
    blockedCount: 0,
    projectIntegrityBlocked: false
  });
  assert.equal(run.phase, 'attention-required');
  assert.equal(run.persistenceRecovery.state, 'blocked');
  assert.equal(run.persistenceRecovery.retryQueued, 0);
});

test('legacy compatibility adapter disables expiry and rejects automatic requeue', async () => {
  const calls = [];
  const now = makeClock();
  const handoff = {
    async getStatus() { return { reasonCode: 'ACTIVE_STATE_UNOWNED' }; },
    async recoverCurrent(input) {
      calls.push(input);
      return { recoveryPending: true, detected: 1, recovered: 0 };
    }
  };
  const port = createLegacyHandoffRecoveryPort({ imagegenHandoffService: handoff, now });
  const pending = await port.recoverProject({ projectId: 'project-a', attempt: 1 });
  assert.equal(calls[0].expireTransient, false);
  assert.equal(pending.state, 'retry_wait');
  handoff.recoverCurrent = async () => ({ retryQueuedDuringRecovery: 1 });
  await assert.rejects(
    port.recoverProject({ projectId: 'project-a', attempt: 2 }),
    (error) => error.code === 'RECOVERY_AUTO_REQUEUE_FORBIDDEN'
  );
});
