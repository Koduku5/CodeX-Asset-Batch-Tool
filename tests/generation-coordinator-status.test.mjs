import assert from 'node:assert/strict';
import test from 'node:test';
import { projectGenerationCoordinatorStatus } from '../src/server/builtin-generation/coordinator-status.mjs';
import { deriveCurrentBatchPresentation } from '../src/ui/services/current-batch-presentation.mjs';

const queued = { phase: 'queue-ready', desiredState: 'running', canCancel: true,
  canPause: true, canReclassify: true, counts: { total: 5, completed: 0 },
  retry: { attempt: 0, nextRetryAt: null, lastError: '' } };

test('a blocked coordinator gives the waiting batch a visible error without exposing internals', () => {
  const projected = projectGenerationCoordinatorStatus(queued, {
    lastError: { code: 'RUNTIME_GENERATION_SWITCH_CONFLICT', message: 'secret/path/token' },
    accounts: ['private-account'], claims: 1
  });
  assert.equal(projected.phase, 'attention-required');
  assert.match(projected.message, /旧出图任务恢复/);
  assert.equal(projected.canCancel, true);
  assert.equal(projected.canReclassify, false);
  assert.doesNotMatch(JSON.stringify(projected), /secret|private-account/);
  assert.equal(deriveCurrentBatchPresentation({ run: projected }).state, 'failed');
  assert.equal(queued.phase, 'queue-ready');
  const recovered = projectGenerationCoordinatorStatus(queued, { lastError: null });
  assert.equal(recovered.phase, 'queue-ready');
  assert.match(recovered.message, /后台出图调度/);
});

test('coordinator diagnostics preserve paused, completed and already-running batches', () => {
  for (const phase of ['paused', 'completed', 'generating', 'cancelled', 'attention-required']) {
    const status = { ...queued, phase };
    assert.equal(projectGenerationCoordinatorStatus(status, { lastError: { code: 'FAILED' } }), status);
  }
  assert.equal(projectGenerationCoordinatorStatus(queued, null), queued);
  for (const phase of ['recovering', 'recovering-output']) {
    const status = { ...queued, phase, message: '正在恢复原任务' };
    const blocked = projectGenerationCoordinatorStatus(status, { lastError: { code: 'FORMAL_ASSETS_INVALID' } });
    assert.equal(blocked.phase, 'attention-required');
    assert.match(blocked.message, /FORMAL_ASSETS_INVALID/);
    assert.equal(projectGenerationCoordinatorStatus(status, { lastError: null }), status);
  }
});
