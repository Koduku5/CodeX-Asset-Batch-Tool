import assert from 'node:assert/strict';
import test from 'node:test';

import { derivePipelineContinuation } from '../src/server/pipeline-task/continuation.mjs';

const decide = (overrides = {}) => derivePipelineContinuation({
  phase: 'analysis',
  executionActive: false,
  executionKnown: true,
  pendingKnown: true,
  pendingCount: 0,
  screenplayKnown: true,
  screenplayCount: 1,
  ...overrides
});

test('server continuation owns the complete start and resume action matrix', () => {
  assert.deepEqual(decide({ phase: 'split' }), {
    canStart: true, canPause: false, nextAction: 'run-full-pipeline', intent: 'start', reason: 'ready'
  });
  for (const phase of ['analysis', 'world-overview']) {
    assert.equal(decide({ phase }).nextAction, 'run-full-pipeline');
    assert.equal(decide({ phase }).intent, 'resume');
  }
  assert.equal(decide({ phase: 'asset-visual-specs' }).nextAction, 'finalize-after-confirmation');
  assert.equal(decide({ phase: 'excel' }).nextAction, 'validate-and-build-workbook');
});

test('pending confirmation, generation-ready, complete and unknown states never fall back to full pipeline', () => {
  assert.deepEqual(decide({ phase: 'asset-visual-specs', pendingCount: 2 }), {
    canStart: false, canPause: false, nextAction: null, intent: 'none', reason: 'pending-assets'
  });
  assert.equal(decide({ phase: 'waiting-generation' }).nextAction, null);
  assert.equal(decide({ phase: 'complete' }).nextAction, null);
  assert.deepEqual(decide({ executionKnown: false }), {
    canStart: false, canPause: false, nextAction: null, intent: 'none', reason: 'execution-unknown'
  });
});

test('live execution disables start and exposes pause only for a task-owned pipeline lease', () => {
  assert.deepEqual(decide({ executionActive: true, canPause: true }), {
    canStart: false, canPause: true, nextAction: null, intent: 'none', reason: 'execution-active'
  });
});
