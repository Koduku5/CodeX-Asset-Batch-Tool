import assert from 'node:assert/strict';
import test from 'node:test';

import { validateSchedulerState } from '../src/server/screenplay-pipeline/scheduler-state-schema.mjs';

const projectState = (projectId, admissionSequence) => ({
  projectId,
  admissionSequence,
  episodeTicketLimit: 3,
  episodeLastGrantedSequence: 0,
  mergeReady: null
});

test('legacy global scheduler operations migrate to an explicit null project scope', () => {
  const legacy = {
    protocolVersion: 1,
    sequence: 2,
    projects: [projectState('project-a', 1), projectState('project-b', 2)],
    operations: [{
      kind: 'run_scheduler',
      operationId: 'legacy-global-scheduler',
      status: 'running',
      result: null
    }]
  };

  const migrated = validateSchedulerState(legacy);

  assert.equal(migrated.operations[0].projectId, null);
  assert.equal(Object.hasOwn(legacy.operations[0], 'projectId'), false);
});

test('scheduler migration does not accept unrelated malformed operation shapes', () => {
  assert.throws(() => validateSchedulerState({
    protocolVersion: 1,
    sequence: 1,
    projects: [projectState('project-a', 1)],
    operations: [{
      kind: 'run_scheduler',
      operationId: 'malformed-scheduler-operation',
      status: 'running',
      result: null,
      unexpected: true
    }]
  }), { code: 'SCREENPLAY_SCHEDULER_STATE_INVALID' });
});
