import assert from 'node:assert/strict';
import test from 'node:test';
import { builtinGenerationPublicStatus } from '../src/server/builtin-generation/public-status.mjs';
const AT = '2026-08-28T08:00:00.000Z';
const PRESET = { confirmedAt: AT };
const HANDOFF = {
  status: 'active', reasonCode: 'BUILTIN_ACTIVE',
  counts: { total: 4, selected: 4, unselected: 0, pending: 2, completed: 1, failed: 0, active: 1 }
};
const ACTIONS = [
  'canStart', 'canPause', 'canContinue', 'canReclassify', 'canCancel',
  'canCancelPendingRebuild'
];
const run = (phase, overrides = {}) => ({
  runId: `builtin-run-${'a'.repeat(32)}`,
  desiredState: phase.startsWith('cancelling') ? 'cancelled'
    : ['pausing', 'paused'].includes(phase) ? 'paused' : 'running',
  mode: 'reuse-or-build', intent: 'incremental',
  postCancelIntent: phase === 'cancelling_rebuild' ? 'rebuild' : 'none',
  phase, presetConfirmedAt: AT, projectIntegrityBlocked: false,
  pendingRebuildConfig: phase === 'cancelling_rebuild' ? { version: 1 } : null,
  updatedAt: '2026-08-28T08:00:01.000Z',
  ...overrides
});
const status = (phase, overrides = {}, preset = PRESET) => builtinGenerationPublicStatus({
  projectId: 'project-a', run: run(phase, overrides), handoff: HANDOFF, preset
});
test('public action flags expose only terminal start, paused continue and valid rebuild cancel', () => {
  for (const phase of [
    'waiting-safe-stop', 'preparing', 'classifying', 'queue-ready', 'dispatching',
    'generating', 'recovering', 'recovering-output', 'pausing', 'paused',
    'cancelling', 'cancelling_rebuild', 'attention-required', 'future_phase'
  ]) assert.equal(status(phase).canStart, false, phase);
  for (const phase of [
    'completed', 'completed_with_failures', 'completed_with_blocked', 'cancelled'
  ]) assert.equal(status(phase).canStart, true, phase);
  assert.equal(builtinGenerationPublicStatus({
    projectId: 'project-a', run: null, handoff: null, preset: PRESET
  }).canStart, true);
  assert.equal(status('paused', {}, { confirmedAt: '2026-08-28T09:00:00.000Z' }).canContinue, true);
  for (const phase of ['pausing', 'attention-required']) {
    assert.equal(status(phase).canContinue, false);
  }
  for (const phase of ['generating', 'recovering-output', 'attention-required']) {
    assert.equal(status(phase).canPause, true);
  }
  assert.equal(status('cancelling_rebuild').canCancelPendingRebuild, true);
  assert.equal(status('attention-required', {
    desiredState: 'cancelled',
    postCancelIntent: 'rebuild',
    pendingRebuildPreparation: { version: 1 }
  }).canCancelPendingRebuild, true);
  assert.equal(status('cancelling_rebuild', { pendingRebuildConfig: null }).canCancelPendingRebuild, false);
  assert.equal(status('cancelling', { pendingRebuildConfig: { version: 1 } }).canCancelPendingRebuild, false);
  assert.equal(status('attention-required', { desiredState: 'cancelled' }).canCancel, false);
});

test('unknown and project-integrity states normalize v4 fields and fail actions closed', () => {
  const unknown = status('future_generation_state', { lastError: 'untrusted' });
  assert.equal(unknown.reasonCode, 'UNKNOWN_RUN_PHASE');
  assert.match(unknown.message, /任务状态暂时无法识别/u);
  for (const key of ACTIONS) assert.equal(unknown[key], false, key);
  const blocked = status('completed', {
    projectIntegrityBlocked: true,
    quarantinedResults: undefined,
    blockedCount: undefined,
    pendingRebuildConfig: undefined
  });
  assert.equal(blocked.reasonCode, 'PROJECT_INTEGRITY_BLOCKED');
  assert.deepEqual(blocked.quarantinedResults, []);
  assert.equal(blocked.blockedCount, 0);
  assert.equal(blocked.pendingRebuildConfig, null);
  for (const key of ACTIONS) assert.equal(blocked[key], false, key);
  assert.deepEqual(Object.keys(unknown).sort(), [
    'blockedCount', 'canCancel', 'canCancelPendingRebuild', 'canContinue', 'canPause',
    'canReclassify', 'canStart', 'cancellation', 'counts', 'desiredState', 'intent',
    'message', 'mode', 'pendingRebuildConfig', 'phase', 'postCancelIntent',
    'presetConfirmedAt', 'projectId', 'projectIntegrityBlocked', 'quarantinedResults',
    'reasonCode', 'recovery', 'retry', 'runId', 'sessionTermination', 'updatedAt', 'version'
  ].sort());
});

test('pausing and cancelling expose active settlement and fixed-deadline counters', () => {
  assert.equal(status('pausing').counts.active, 1);
  const cancelling = status('cancelling', { cancellation: {
    state: 'draining', startedAt: AT, deadlineAt: '2026-08-28T08:01:00.000Z',
    completedAt: null, active: 1, recovered: 2, retryQueued: 0, blocked: 1,
    message: '已停止领取，正在保存已生成图片。'
  } });
  assert.equal(cancelling.message, '已停止领取，正在保存已生成图片。');
  assert.deepEqual([
    cancelling.cancellation.active, cancelling.cancellation.recovered,
    cancelling.cancellation.retryQueued, cancelling.cancellation.blocked,
    cancelling.cancellation.deadlineAt
  ], [1, 2, 0, 1, '2026-08-28T08:01:00.000Z']);
});
