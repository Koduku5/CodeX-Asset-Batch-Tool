import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  readManagedImagegenSessions,
  updateManagedImagegenSession
} from '../engine/scripts/lib/managed-imagegen-sessions.mjs';

const PROJECT_ID = 'project-a';
const EXECUTION_A = `execution-${'a'.repeat(32)}`;
const EXECUTION_B = `execution-${'b'.repeat(32)}`;
const BATCH_A = `rev-batch-${'a'.repeat(32)}`;

test('managed ImageGen sessions isolate lanes, slots, generations, and active identities', async (t) => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'ka-managed-imagegen-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const common = {
    projectRoot,
    projectId: PROJECT_ID,
    lane: 'gallery-derivation',
    poolGeneration: 1
  };
  const registered = await updateManagedImagegenSession({
    ...common,
    role: 'controller',
    action: 'register',
    threadId: 'thread-controller-a',
    hostId: 'host-a',
    executionId: EXECUTION_A,
    state: 'running'
  });
  assert.deepEqual(registered.activeExecutionIds, [EXECUTION_A]);
  const sharedController = await updateManagedImagegenSession({
    ...common,
    role: 'controller',
    action: 'register',
    threadId: 'thread-controller-a',
    hostId: 'host-a',
    executionId: EXECUTION_B,
    state: 'running'
  });
  assert.deepEqual(sharedController.activeExecutionIds, [EXECUTION_A, EXECUTION_B]);
  await assert.rejects(
    updateManagedImagegenSession({
      ...common,
      role: 'controller',
      action: 'register',
      threadId: 'thread-controller-b',
      hostId: 'host-b',
      executionId: EXECUTION_B,
      state: 'running'
    }),
    /DUPLICATE_MANAGED_SESSION/u
  );
  const worker = await updateManagedImagegenSession({
    ...common,
    role: 'worker',
    slot: 1,
    action: 'register',
    threadId: 'thread-worker-a',
    hostId: 'host-a',
    executionId: EXECUTION_A,
    batchId: BATCH_A,
    claimId: 'claim-a',
    state: 'running'
  });
  assert.equal(worker.currentExecutionId, EXECUTION_A);
  assert.equal(worker.currentClaimId, 'claim-a');

  await updateManagedImagegenSession({
    ...common,
    role: 'worker',
    slot: 1,
    action: 'terminal',
    threadId: 'thread-worker-a',
    hostId: 'host-a',
    executionId: EXECUTION_A,
    state: 'completed'
  });
  await updateManagedImagegenSession({
    ...common,
    role: 'controller',
    action: 'terminal',
    threadId: 'thread-controller-a',
    hostId: 'host-a',
    executionId: EXECUTION_A,
    state: 'completed'
  });
  const controllerStillRunning = await updateManagedImagegenSession({
    ...common,
    role: 'controller',
    action: 'inspect',
    executionId: EXECUTION_B
  });
  assert.equal(controllerStillRunning.state, 'running');
  assert.deepEqual(controllerStillRunning.activeExecutionIds, [EXECUTION_B]);
  await updateManagedImagegenSession({
    ...common,
    role: 'controller',
    action: 'terminal',
    threadId: 'thread-controller-a',
    hostId: 'host-a',
    executionId: EXECUTION_B,
    state: 'completed'
  });
  const state = await readManagedImagegenSessions(common);
  assert.deepEqual(state.lanes['gallery-derivation'].controller.activeExecutionIds, []);
  assert.equal(state.lanes['gallery-derivation'].workers[0].currentExecutionId, null);
  assert.equal(state.lanes.generation.controller.state, 'idle');

  const nextGeneration = await readManagedImagegenSessions({ ...common, poolGeneration: 2 });
  assert.equal(nextGeneration.poolGeneration, 2);
  assert.equal(nextGeneration.lanes['gallery-derivation'].workers.length, 0);
});
