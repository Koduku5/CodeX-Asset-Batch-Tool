import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  enqueueManagedImagegenDispatch,
  readManagedImagegenSessions,
  updateManagedImagegenSession
} from '../engine/scripts/lib/managed-imagegen-sessions.mjs';

const PROJECT_ID = 'project-a';
const EXECUTION_A = `execution-${'a'.repeat(32)}`;
const EXECUTION_B = `execution-${'b'.repeat(32)}`;
const BATCH_A = `rev-batch-${'a'.repeat(32)}`;
const BATCH_B = `rev-batch-${'b'.repeat(32)}`;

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

test('managed controller mailbox is idempotent and binds dequeued work to the live controller', async (t) => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'ka-managed-mailbox-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const common = {
    projectRoot,
    projectId: PROJECT_ID,
    lane: 'gallery-derivation',
    poolGeneration: 1
  };
  await updateManagedImagegenSession({
    ...common,
    role: 'controller',
    action: 'register',
    threadId: 'thread-controller-a',
    hostId: 'host-a',
    executionId: EXECUTION_A,
    state: 'running'
  });
  const ticketPath = path.join(projectRoot, '.ka', 'cache', 'image-revisions', 'ticket-b.json');
  await mkdir(path.dirname(ticketPath), { recursive: true });
  await writeFile(ticketPath, '{}\n', 'utf8');
  const request = {
    ...common,
    executionId: EXECUTION_B,
    batchId: BATCH_B,
    dispatchAttemptId: 'c'.repeat(32),
    ticketPath
  };
  const enqueued = await enqueueManagedImagegenDispatch(request);
  assert.equal(enqueued.enqueued, true);
  assert.equal(enqueued.duplicate, false);
  assert.equal((await enqueueManagedImagegenDispatch(request)).duplicate, true);
  const replaced = await enqueueManagedImagegenDispatch({
    ...request,
    dispatchAttemptId: 'd'.repeat(32)
  });
  assert.equal(replaced.replaced, true);
  assert.equal(
    (await readManagedImagegenSessions(common)).lanes['gallery-derivation'].pendingDispatches.length,
    1
  );

  const dequeued = await updateManagedImagegenSession({
    ...common,
    role: 'controller',
    action: 'dequeue',
    threadId: 'thread-controller-a',
    hostId: 'host-a',
    executionId: EXECUTION_A,
    state: 'running'
  });
  assert.equal(dequeued.dispatch.executionId, EXECUTION_B);
  assert.equal(dequeued.dispatch.dispatchAttemptId, 'd'.repeat(32));
  assert.equal(dequeued.dispatch.ticketPath, await realpath(ticketPath));
  assert.deepEqual(dequeued.controller.activeExecutionIds, [EXECUTION_A]);
  assert.equal(
    (await readManagedImagegenSessions(common)).lanes['gallery-derivation'].pendingDispatches.length,
    1
  );
  await assert.rejects(
    updateManagedImagegenSession({
      ...common,
      role: 'controller',
      action: 'register',
      threadId: 'thread-controller-a',
      hostId: 'host-a',
      executionId: EXECUTION_B,
      dispatchAttemptId: 'c'.repeat(32),
      state: 'running'
    }),
    /STALE_MANAGED_DISPATCH/u
  );
  const accepted = await updateManagedImagegenSession({
    ...common,
    role: 'controller',
    action: 'register',
    threadId: 'thread-controller-a',
    hostId: 'host-a',
    executionId: EXECUTION_B,
    dispatchAttemptId: 'd'.repeat(32),
    state: 'running'
  });
  assert.deepEqual(accepted.activeExecutionIds, [EXECUTION_A, EXECUTION_B]);
  assert.equal(
    (await readManagedImagegenSessions(common)).lanes['gallery-derivation'].pendingDispatches.length,
    1
  );
  const acknowledged = await updateManagedImagegenSession({
    ...common,
    role: 'controller',
    action: 'ack',
    threadId: 'thread-controller-a',
    hostId: 'host-a',
    executionId: EXECUTION_B,
    dispatchAttemptId: 'd'.repeat(32),
    state: 'running'
  });
  assert.equal(acknowledged.acknowledged, true);
  assert.equal(
    (await readManagedImagegenSessions(common)).lanes['gallery-derivation'].pendingDispatches.length,
    0
  );
  const activeDuplicate = await enqueueManagedImagegenDispatch({
    ...request,
    dispatchAttemptId: 'e'.repeat(32)
  });
  assert.equal(activeDuplicate.enqueued, true);
  assert.equal(activeDuplicate.alreadyActive, true);
  assert.equal(
    (await readManagedImagegenSessions(common)).lanes['gallery-derivation'].pendingDispatches.length,
    1
  );
  await updateManagedImagegenSession({
    ...common,
    role: 'controller',
    action: 'register',
    threadId: 'thread-controller-a',
    hostId: 'host-a',
    executionId: EXECUTION_B,
    dispatchAttemptId: 'e'.repeat(32),
    state: 'running'
  });
  const duplicateAck = await updateManagedImagegenSession({
    ...common,
    role: 'controller',
    action: 'ack',
    threadId: 'thread-controller-a',
    hostId: 'host-a',
    executionId: EXECUTION_B,
    dispatchAttemptId: 'e'.repeat(32),
    state: 'running'
  });
  assert.equal(duplicateAck.acknowledged, true);
});

test('controller mailbox and duplicate-session protection share one liveness lease', async (t) => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'ka-managed-lease-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const common = {
    projectRoot,
    projectId: PROJECT_ID,
    lane: 'gallery-revision',
    poolGeneration: 1
  };
  await updateManagedImagegenSession({
    ...common,
    role: 'controller',
    action: 'register',
    threadId: 'thread-controller-a',
    hostId: 'host-a',
    executionId: EXECUTION_A,
    state: 'running'
  });
  const statePath = path.join(projectRoot, '.ka', 'state', 'imagegen', 'managed-sessions.v1.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  const heartbeatAt = new Date(Date.now() - 60_000).toISOString();
  state.lanes['gallery-revision'].controller.heartbeatAt = heartbeatAt;
  state.lanes['gallery-revision'].controller.updatedAt = heartbeatAt;
  await writeFile(statePath, `${JSON.stringify(state)}\n`, 'utf8');

  const ticketPath = path.join(projectRoot, '.ka', 'cache', 'image-revisions', 'ticket-b.json');
  await mkdir(path.dirname(ticketPath), { recursive: true });
  await writeFile(ticketPath, '{}\n', 'utf8');
  const enqueued = await enqueueManagedImagegenDispatch({
    ...common,
    executionId: EXECUTION_B,
    batchId: BATCH_B,
    dispatchAttemptId: 'e'.repeat(32),
    ticketPath
  });
  assert.equal(enqueued.enqueued, true);
  await assert.rejects(
    updateManagedImagegenSession({
      ...common,
      role: 'controller',
      action: 'register',
      threadId: 'thread-controller-b',
      hostId: 'host-b',
      executionId: EXECUTION_B,
      dispatchAttemptId: 'e'.repeat(32),
      state: 'running'
    }),
    /DUPLICATE_MANAGED_SESSION/u
  );
});
