import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applyGenerationPauseSummary,
  applyGenerationCancellationSummary,
  beginGenerationCancellation,
  bindGenerationControl,
  GenerationControlPortError,
  runBoundGenerationControl,
  validateGenerationRecoverySummary
} from '../src/server/builtin-generation/generation-control-port.mjs';
import { createQuarantinedResult } from '../src/server/builtin-generation/quarantined-result-contract.mjs';
import { createPendingRebuildConfig } from '../src/server/builtin-generation/pending-rebuild-config-contract.mjs';
import { createBuiltinGenerationRun, validateBuiltinGenerationRun } from '../src/server/builtin-generation/supervisor-state.mjs';

const STARTED_AT = '2026-08-29T01:00:00.000Z';
const DEADLINE_AT = '2026-08-29T01:01:00.000Z';
const EXECUTION_ID = `execution-${'e'.repeat(32)}`;
const run = () => createBuiltinGenerationRun({
  runId: `builtin-run-${'a'.repeat(32)}`,
  mode: 'reuse-or-build',
  presetConfirmedAt: STARTED_AT,
  now: STARTED_AT
});
const quarantine = (state) => createQuarantinedResult({
  claimId: `claim-${'c'.repeat(32)}`,
  executionId: EXECUTION_ID,
  lane: 'generation',
  assetKey: 'asset-control-test',
  reasonCode: state === 'project_integrity_blocked'
    ? 'FORMAL_OUTPUT_HASH_CONFLICT'
    : 'PNG_SHA256_MISMATCH',
  message: state,
  generatedImagePath: null,
  pngSha256: null,
  threadId: null,
  turnId: null,
  itemId: null,
  createdAt: STARTED_AT,
  availableActions: ['recheck_quarantined_result', 'discard_quarantined_result']
});
const summary = (state, overrides = {}) => {
  const quarantinedResults = state.includes('integrity_blocked') ? [quarantine(state)] : [];
  return {
    state,
    detected: 1,
    recovered: state === 'recovered' ? 1 : 0,
    retryQueued: 0,
    blocked: quarantinedResults.length,
    nextRetryAt: state === 'retry_wait' ? '2026-08-29T01:00:30.000Z' : null,
    message: state,
    quarantinedResults,
    blockedCount: quarantinedResults.length,
    projectIntegrityBlocked: state === 'project_integrity_blocked',
    ...overrides
  };
};
const pendingRebuild = () => createPendingRebuildConfig({
  version: 1,
  pendingRunId: `builtin-run-${'b'.repeat(32)}`,
  confirmedAt: STARTED_AT,
  completionPolicy: 'rebuild',
  promptPresetId: 'control-port-test',
  basePromptFingerprint: '1'.repeat(64),
  styleFingerprint: '2'.repeat(64),
  referenceFingerprint: '3'.repeat(64),
  enabledSheets: ['角色'],
  generationLimit: 4,
  batchFingerprint: '4'.repeat(64),
  candidateFingerprint: '5'.repeat(64),
  createdAt: STARTED_AT
});

const cancellingRun = ({ postCancelIntent = 'none' } = {}) => beginGenerationCancellation({
  run: run(),
  postCancelIntent,
  pendingRebuildConfig: postCancelIntent === 'rebuild' ? pendingRebuild() : null,
  observedAt: STARTED_AT
});

test('generation control consumes the complete unified RecoveryPort verdict', () => {
  assert.equal(validateGenerationRecoverySummary(summary('recovered')).state, 'recovered');
  assert.throws(
    () => validateGenerationRecoverySummary({ ...summary('recovered'), executionIsolated: true }),
    (error) => error instanceof GenerationControlPortError
      && error.code === 'GENERATION_CONTROL_RESULT_INVALID'
  );
  assert.throws(
    () => validateGenerationRecoverySummary(summary('legacy_recovery_pending')),
    (error) => error?.code === 'GENERATION_CONTROL_RESULT_INVALID'
  );
  assert.throws(
    () => validateGenerationRecoverySummary(summary('retry_wait', { nextRetryAt: null })),
    (error) => error?.code === 'GENERATION_CONTROL_RESULT_INVALID'
  );
});

test('pausing with a claim-local quarantine ends completed_with_blocked and cannot continue', () => {
  const blocked = applyGenerationPauseSummary({
    run: { ...run(), desiredState: 'paused', phase: 'pausing' },
    summary: summary('integrity_blocked'),
    executionId: EXECUTION_ID,
    observedAt: DEADLINE_AT
  });
  assert.equal(blocked.phase, 'completed_with_blocked');
  assert.equal(blocked.blockedCount, 1);
  assert.equal(blocked.quarantinedResults.length, 1);
  assert.equal(blocked.persistenceRecovery.state, 'blocked');
  assert.equal(blocked.sessionTermination.state, 'isolated');
});

test('bound control preserves the authoritative old execution scope', async () => {
  let resolverInput;
  const adapter = {
    scope: {
      projectRootIdentity: 'sha256:project-root-a',
      projectId: 'project-a',
      lane: 'generation',
      executionId: EXECUTION_ID
    },
    async reconcile() { return summary('recovered'); },
    async resumeGeneration() {}
  };
  const control = await bindGenerationControl({
    resolveGenerationControl: async (input) => {
      resolverInput = input;
      return adapter;
    },
    projectId: 'project-a',
    run: run()
  });
  assert.deepEqual(resolverInput, {
    projectId: 'project-a',
    runId: `builtin-run-${'a'.repeat(32)}`,
    expectedExecutionId: null,
    generationControlFence: {
      runId: `builtin-run-${'a'.repeat(32)}`,
      revision: 0,
      desiredState: 'running'
    }
  });
  assert.notEqual(control.scope, adapter.scope, 'scope is normalized instead of aliasing mutable input');
  assert.equal(control.scope.executionId, EXECUTION_ID);
  await assert.rejects(
    bindGenerationControl({
      resolveGenerationControl: async () => ({
        ...adapter,
        scope: { ...adapter.scope, projectId: 'project-b' }
      }),
      projectId: 'project-a',
      run: run()
    }),
    (error) => error?.code === 'GENERATION_CONTROL_SCOPE_INVALID'
  );
});

test('pause sends no cancellation clock and never expires locally', async () => {
  const calls = [];
  const control = {
    async reconcile(input) {
      calls.push(input);
      return summary('retry_wait', { nextRetryAt: '2026-08-29T04:00:00.000Z' });
    }
  };
  const result = await runBoundGenerationControl({
    control,
    mode: 'pause',
    observedAt: '2026-08-29T03:59:00.000Z'
  });
  assert.equal(result.state, 'retry_wait');
  assert.deepEqual(calls, [{
    mode: 'pause',
    startedAt: null,
    deadlineAt: null,
    observedAt: '2026-08-29T03:59:00.000Z'
  }]);
});

test('cancel reuses the persisted deadline and fails closed at exactly sixty seconds', async () => {
  const control = { async reconcile() { return summary('retry_wait'); } };
  assert.equal((await runBoundGenerationControl({
    control,
    mode: 'cancel',
    startedAt: STARTED_AT,
    deadlineAt: DEADLINE_AT,
    observedAt: '2026-08-29T01:00:59.999Z'
  })).state, 'retry_wait');
  await assert.rejects(
    runBoundGenerationControl({
      control,
      mode: 'cancel',
      startedAt: STARTED_AT,
      deadlineAt: DEADLINE_AT,
      observedAt: DEADLINE_AT
    }),
    (error) => error?.code === 'GENERATION_CONTROL_DEADLINE_UNRESOLVED'
  );
});

test('cancel never accepts a RecoveryPort result that requeues the old claim', async () => {
  await assert.rejects(
    runBoundGenerationControl({
      control: {
        async reconcile() { return summary('no_trusted_image', { retryQueued: 1 }); }
      },
      mode: 'cancel',
      startedAt: STARTED_AT,
      deadlineAt: DEADLINE_AT,
      observedAt: DEADLINE_AT
    }),
    (error) => error?.code === 'GENERATION_CONTROL_RESULT_INVALID'
  );
});

test('first cancel fixes one deadline and later transition attempts cannot restart it', () => {
  const first = cancellingRun({ postCancelIntent: 'rebuild' });
  const repeated = beginGenerationCancellation({
    run: first,
    postCancelIntent: 'rebuild',
    pendingRebuildConfig: first.pendingRebuildConfig,
    observedAt: '2026-08-29T01:00:40.000Z'
  });
  assert.equal(first.cancellation.startedAt, STARTED_AT);
  assert.equal(first.cancellation.deadlineAt, DEADLINE_AT);
  assert.equal(repeated.cancellation.startedAt, STARTED_AT);
  assert.equal(repeated.cancellation.deadlineAt, DEADLINE_AT);
  assert.deepEqual(repeated.pendingRebuildConfig, first.pendingRebuildConfig);
  const waiting = applyGenerationCancellationSummary({
    run: first, summary: summary('retry_wait'), executionId: EXECUTION_ID, observedAt: STARTED_AT
  });
  assert.equal(waiting.cancellation.active, 1);
});

test('claim-local integrity isolation permits rebuild but project integrity blocks it', () => {
  const local = applyGenerationCancellationSummary({
    run: cancellingRun({ postCancelIntent: 'rebuild' }),
    summary: summary('integrity_blocked'),
    executionId: EXECUTION_ID,
    observedAt: DEADLINE_AT
  });
  assert.equal(local.phase, 'cancelling_rebuild');
  assert.equal(validateBuiltinGenerationRun({ ...local, phase: 'cancelled' }).phase, 'cancelling_rebuild');
  assert.equal(local.postCancelIntent, 'rebuild');
  assert.equal(local.projectIntegrityBlocked, false);
  assert.equal(local.sessionTermination.state, 'isolated');

  const project = applyGenerationCancellationSummary({
    run: cancellingRun({ postCancelIntent: 'rebuild' }),
    summary: summary('project_integrity_blocked'),
    executionId: EXECUTION_ID,
    observedAt: DEADLINE_AT
  });
  assert.equal(project.phase, 'attention-required');
  assert.equal(project.projectIntegrityBlocked, true);
  assert.equal(project.cancellation.state, 'blocked');
  assert.equal(project.sessionTermination.state, 'blocked');
});

test('no trusted image isolates the old execution without scheduling regeneration', () => {
  const result = applyGenerationCancellationSummary({
    run: cancellingRun(),
    summary: summary('no_trusted_image'),
    executionId: EXECUTION_ID,
    observedAt: DEADLINE_AT
  });
  assert.equal(result.phase, 'cancelled');
  assert.equal(result.cancellation.retryQueued, 0);
  assert.equal(result.sessionTermination.state, 'isolated');
});
