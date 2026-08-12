import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createTaskStartGate,
  findLatestActiveProjectTask,
} from '../src/ui/services/task-start-coordination.mjs';

test('task start gate rejects repeated submissions until the first request leaves', () => {
  const gate = createTaskStartGate();

  assert.equal(gate.tryEnter(), true);
  assert.equal(gate.tryEnter(), false);
  gate.leave();
  assert.equal(gate.tryEnter(), true);
});

test('busy reconciliation selects the newest task that still owns execution', () => {
  const tasks = [
    { taskId: 'old', status: 'failed' },
    { taskId: 'current', status: 'pausing' },
    { taskId: 'newer-terminal', status: 'paused' },
  ];

  assert.equal(findLatestActiveProjectTask(tasks)?.taskId, 'current');
  assert.equal(findLatestActiveProjectTask([{ taskId: 'done', status: 'succeeded' }]), null);
});
