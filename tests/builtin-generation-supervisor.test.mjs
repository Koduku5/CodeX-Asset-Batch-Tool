import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { createBuiltinGenerationSupervisor } from '../src/server/builtin-generation-supervisor.mjs';

const counts = (overrides = {}) => ({
  total: 2,
  selected: 2,
  unselected: 0,
  pending: 2,
  completed: 0,
  failed: 0,
  active: 0,
  ...overrides
});

const handoff = (status, reasonCode, overrides = {}) => ({
  version: 3,
  projectId: 'project-a',
  status,
  reasonCode,
  message: reasonCode,
  queueEstablished: true,
  presetConfigured: true,
  counts: counts(),
  quota: { limit: 0, claimed: 0, remaining: null },
  activeBackend: null,
  enabledSheets: ['角色'],
  concurrency: { configured: 4, effective: 4 },
  ...overrides
});

const fixture = async ({
  initialHandoff = handoff('blocked', 'BATCH_OUT_OF_SYNC'),
  startTaskError = null,
  discardQueueError = null
} = {}) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-builtin-supervisor-'));
  const preset = { confirmedAt: '2026-08-20T08:00:00.000Z' };
  const tasks = [];
  let currentHandoff = structuredClone(initialHandoff);
  let invalidations = 0;
  let pauses = 0;
  let cancels = 0;
  let discards = 0;
  let resumes = 0;
  let uuid = 0;
  let clock = new Date('2026-08-20T08:00:00.000Z');
  let currentStartTaskError = startTaskError;
  let currentDiscardQueueError = discardQueueError;
  const taskRunner = {
    listTasks: () => tasks.map((task) => ({ ...task })),
    hasActiveTask: () => tasks.some((task) => ['queued', 'running', 'pausing'].includes(task.status)),
    startTask(input) {
      if (currentStartTaskError) throw currentStartTaskError;
      const task = { ...input, taskId: `task-${tasks.length + 1}`, status: 'running' };
      tasks.push(task);
      return { ...task };
    },
    async pauseTask(taskId) {
      const task = tasks.find((candidate) => candidate.taskId === taskId);
      task.status = 'paused';
      return { ...task };
    }
  };
  const imagegenHandoffService = {
    async getStatus() { return structuredClone(currentHandoff); },
    async pauseCurrent() {
      pauses += 1;
      currentHandoff = handoff('blocked', 'USER_PAUSED', {
        counts: currentHandoff.counts,
        activeBackend: currentHandoff.counts.active ? 'builtin' : null
      });
      return { projectId: 'project-a', paused: true };
    },
    async resumeCurrent() {
      resumes += 1;
      currentHandoff = handoff('ready', 'READY', { counts: currentHandoff.counts });
      return { projectId: 'project-a', resumed: true };
    },
    async cancelCurrent() {
      cancels += 1;
      currentHandoff = handoff('ready', 'READY', {
        counts: { ...currentHandoff.counts, active: 0 },
        activeBackend: null
      });
      return { projectId: 'project-a', cancelled: true };
    },
    async discardQueue() {
      if (currentDiscardQueueError) throw currentDiscardQueueError;
      discards += 1;
      currentHandoff = handoff('cancelled', 'QUEUE_CANCELLED');
      return { projectId: 'project-a', discarded: true };
    },
    async createNativeBridgeHandoff() {
      currentHandoff = handoff('blocked', 'HANDOFF_PENDING');
      return { handoffText: 'ticket', workingDirectory: root };
    }
  };
  const createSupervisor = () => createBuiltinGenerationSupervisor({
    resolveProjectRoot: async () => ({ rootPath: root }),
    scanProjects: async () => [{ metadata: { projectId: 'project-a' }, rootPath: root }],
    builtinBatchService: {
      async readPreset() { return { ...preset }; },
      async invalidateClassificationCache() {
        invalidations += 1;
        return { invalidatedCount: 2, enabledSheets: ['角色'] };
      }
    },
    imagegenHandoffService,
    taskRunner,
    createUuid: () => `${String(++uuid).padStart(8, '0')}-0000-0000-0000-000000000000`,
    random: () => 0.5,
    now: () => new Date(clock)
  });
  const supervisor = createSupervisor();
  return {
    root,
    preset,
    supervisor,
    createSupervisor,
    setPresetConfirmedAt(value) { preset.confirmedAt = value; },
    setStartTaskError(value) { currentStartTaskError = value; },
    setDiscardQueueError(value) { currentDiscardQueueError = value; },
    tasks,
    advance(milliseconds) { clock = new Date(clock.getTime() + milliseconds); },
    setHandoff(value) { currentHandoff = structuredClone(value); },
    stats: () => ({ invalidations, pauses, cancels, discards, resumes })
  };
};

test('one start intent classifies, dispatches and reaches a non-reusable terminal state', async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  let status = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  assert.equal(status.phase, 'classifying');
  assert.equal(f.tasks.length, 1);

  f.tasks[0].status = 'succeeded';
  f.setHandoff(handoff('ready', 'READY'));
  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'queue-ready');
  const [action] = await f.supervisor.listPendingActions();
  assert.equal(action.action, 'dispatch');
  const dispatch = await f.supervisor.prepareDispatch(action);
  status = await f.supervisor.recordDispatch({
    projectId: 'project-a',
    runId: action.runId,
    attemptId: dispatch.attemptId,
    sessionDispatched: true,
    codexOpened: true,
    dispatchMode: 'codex-desktop-task'
  });
  assert.equal(status.phase, 'dispatching');

  f.setHandoff(handoff('active', 'BUILTIN_ACTIVE', {
    activeBackend: 'builtin',
    counts: counts({ pending: 1, active: 1 })
  }));
  assert.equal((await f.supervisor.getStatus({ projectId: 'project-a' })).phase, 'generating');
  f.setHandoff(handoff('completed', 'QUEUE_TERMINAL', {
    counts: counts({ pending: 0, completed: 2 })
  }));
  assert.equal((await f.supervisor.getStatus({ projectId: 'project-a' })).phase, 'completed');
  assert.deepEqual(await f.supervisor.listPendingActions(), []);
});

test('an in-flight reuse-or-build classification cannot inherit an old queue terminal state', async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  let status = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  assert.equal(status.phase, 'classifying');

  f.setHandoff(handoff('completed', 'QUEUE_TERMINAL', {
    counts: counts({ pending: 0, completed: 2 })
  }));
  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'classifying');

  f.tasks[0].status = 'succeeded';
  f.setHandoff(handoff('ready', 'READY'));
  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'queue-ready');
});

test('a succeeded classification treats delayed queue visibility as recoverable', async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });

  f.tasks[0].status = 'succeeded';
  let status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'recovering');
  assert.equal(status.retry.attempt, 1);
  assert.notEqual(status.phase, 'attention-required');

  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.retry.attempt, 1);
  f.advance(5_000);
  f.setHandoff(handoff('ready', 'READY'));
  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'queue-ready');
});

test('reclassification drains active claims and invalidates selected cache exactly once', async (t) => {
  const f = await fixture({
    initialHandoff: handoff('blocked', 'BATCH_OUT_OF_SYNC', {
      activeBackend: 'builtin',
      counts: counts({ pending: 1, active: 1 })
    })
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  let status = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reclassify-selected',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  assert.equal(status.phase, 'waiting-safe-stop');
  assert.equal(f.stats().pauses, 1);
  assert.equal(f.stats().invalidations, 0);

  f.setHandoff(handoff('blocked', 'USER_PAUSED', { counts: counts({ pending: 1, active: 0 }) }));
  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'classifying');
  assert.equal(f.stats().invalidations, 1);
  assert.equal(f.stats().cancels, 1);
  await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(f.stats().invalidations, 1);
});

test('reclassification waits for the previous task lease instead of reporting recovery failure', async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });

  const busy = Object.assign(new Error('previous execution lease is still closing'), {
    code: 'PROJECT_TASK_BUSY'
  });
  f.setStartTaskError(busy);
  let status = await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reclassify-selected',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  assert.equal(status.phase, 'waiting-safe-stop');
  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'waiting-safe-stop');
  assert.equal(status.retry.attempt, 0);
  assert.equal(status.retry.lastError, '');

  f.setStartTaskError(null);
  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'classifying');
  assert.equal(f.tasks.length, 2);
});

test('cancellation waits for a closing project lease and then discards the queue', async (t) => {
  const busy = Object.assign(new Error('previous execution lease is still closing'), {
    code: 'PROJECT_TASK_BUSY'
  });
  const f = await fixture({ discardQueueError: busy });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });

  let status = await f.supervisor.cancel({ projectId: 'project-a' });
  assert.equal(status.phase, 'pausing');
  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'pausing');
  assert.equal(status.retry.attempt, 0);

  f.setDiscardQueueError(null);
  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'cancelled');
  assert.equal(f.stats().discards, 1);
});

test('cancellation force-recovers active image claims before discarding the queue', async (t) => {
  const f = await fixture({
    initialHandoff: handoff('active', 'BUILTIN_ACTIVE', {
      activeBackend: 'builtin',
      counts: counts({ pending: 1, active: 1 })
    })
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });

  const status = await f.supervisor.cancel({ projectId: 'project-a' });
  assert.equal(status.phase, 'cancelled');
  assert.deepEqual(f.stats(), {
    invalidations: 0, pauses: 1, cancels: 1, discards: 1, resumes: 0
  });
});

test('continue force-recovers a paused active claim before redispatching the same queue', async (t) => {
  const f = await fixture({
    initialHandoff: handoff('active', 'BUILTIN_ACTIVE', {
      activeBackend: 'builtin',
      counts: counts({ pending: 1, active: 1 })
    })
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.start({
    projectId: 'project-a',
    mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  assert.equal((await f.supervisor.pause({ projectId: 'project-a' })).phase, 'pausing');

  const status = await f.supervisor.continueRun({ projectId: 'project-a' });
  assert.equal(status.phase, 'queue-ready');
  assert.equal(status.desiredState, 'running');
  assert.equal(f.stats().cancels, 1);
  assert.equal(f.stats().resumes, 0);
});

test('legacy ready queues wait for explicit continue and manual pause survives reconciliation', async (t) => {
  const f = await fixture({ initialHandoff: handoff('ready', 'READY') });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  let status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'idle');
  assert.equal(status.canContinue, true);
  assert.deepEqual(await f.supervisor.listPendingActions(), []);

  status = await f.supervisor.continueRun({ projectId: 'project-a' });
  assert.equal(status.phase, 'queue-ready');
  status = await f.supervisor.pause({ projectId: 'project-a' });
  assert.equal(status.phase, 'paused');
  assert.deepEqual(await f.supervisor.listPendingActions(), []);
  status = await f.supervisor.continueRun({ projectId: 'project-a' });
  assert.equal(status.phase, 'queue-ready');
});

test('a failed automatic dispatch revokes the prepared handoff and enters bounded recovery', async (t) => {
  const f = await fixture({ initialHandoff: handoff('ready', 'READY') });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const ready = await f.supervisor.continueRun({ projectId: 'project-a' });
  const dispatch = await f.supervisor.prepareDispatch({
    projectId: 'project-a', runId: ready.runId
  });
  const status = await f.supervisor.recordDispatch({
    projectId: 'project-a',
    runId: ready.runId,
    attemptId: dispatch.attemptId,
    sessionDispatched: false,
    codexOpened: false,
    dispatchMode: 'codex-desktop-task'
  });
  assert.equal(status.phase, 'recovering');
  assert.equal(status.retry.attempt, 1);
  assert.equal(f.stats().cancels, 1);
  assert.equal(Date.parse(status.retry.nextRetryAt) > Date.parse('2026-08-20T08:00:00.000Z'), true);
  assert.deepEqual(await f.supervisor.listPendingActions(), []);
  await assert.rejects(
    f.supervisor.recordDispatch({
      projectId: 'project-a', runId: ready.runId, attemptId: dispatch.attemptId,
      sessionDispatched: true, codexOpened: true, dispatchMode: 'codex-desktop-task'
    }),
    (error) => error?.code === 'DISPATCH_RECEIPT_STALE'
  );
});

test('a missing worker claim is reclaimed after the handoff window and then backs off', async (t) => {
  const f = await fixture({ initialHandoff: handoff('ready', 'READY') });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const ready = await f.supervisor.continueRun({ projectId: 'project-a' });
  const dispatch = await f.supervisor.prepareDispatch({
    projectId: 'project-a', runId: ready.runId
  });
  let status = await f.supervisor.recordDispatch({
    projectId: 'project-a', runId: ready.runId, attemptId: dispatch.attemptId,
    sessionDispatched: true, codexOpened: true, dispatchMode: 'codex-desktop-task'
  });
  assert.equal(status.phase, 'dispatching');
  f.advance(30_001);
  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'dispatching');
  assert.equal(f.stats().cancels, 0);
  f.advance(9 * 60_000 + 30_000);
  status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'recovering');
  assert.equal(status.retry.attempt, 1);
  assert.equal(f.stats().cancels, 1);
});

test('an orphaned active claim stops automatic redispatch until the user explicitly continues', async (t) => {
  const f = await fixture({
    initialHandoff: handoff('blocked', 'ACTIVE_STATE_UNOWNED', {
      activeBackend: 'builtin', counts: counts({ pending: 1, active: 1 })
    })
  });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  let status = await f.supervisor.start({
    projectId: 'project-a', mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  assert.equal(status.phase, 'attention-required');
  assert.match(status.message, /已停止自动重新派发/u);
  assert.deepEqual(await f.supervisor.listPendingActions(), []);
  assert.equal(f.stats().cancels, 0);

  status = await f.supervisor.continueRun({ projectId: 'project-a' });
  assert.equal(status.phase, 'queue-ready');
  assert.equal(f.stats().cancels, 1);
});

test('an immediate transient start failure still returns a durable recovering intent', async (t) => {
  const error = Object.assign(new Error('temporary task runner outage'), { code: 'TASK_RUNNER_STOPPING' });
  const f = await fixture({ startTaskError: error });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const status = await f.supervisor.start({
    projectId: 'project-a', mode: 'reuse-or-build',
    expectedPresetConfirmedAt: f.preset.confirmedAt
  });
  assert.equal(status.phase, 'recovering');
  assert.equal(status.retry.attempt, 1);
  assert.match(status.retry.lastError, /temporary task runner outage/u);
});

test('manual pause remains authoritative after a supervisor restart', async (t) => {
  const f = await fixture({ initialHandoff: handoff('ready', 'READY') });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.continueRun({ projectId: 'project-a' });
  const paused = await f.supervisor.pause({ projectId: 'project-a' });
  assert.equal(paused.phase, 'paused');

  const restarted = f.createSupervisor();
  const restored = await restarted.getStatus({ projectId: 'project-a' });
  assert.equal(restored.phase, 'paused');
  assert.equal(restored.desiredState, 'paused');
  assert.equal(restored.canContinue, true);
  assert.deepEqual(await restarted.listPendingActions(), []);
});

test('a paused run with a changed preset is offered as a new start, never as continue', async (t) => {
  const f = await fixture({ initialHandoff: handoff('ready', 'READY') });
  t.after(() => rm(f.root, { recursive: true, force: true }));
  await f.supervisor.continueRun({ projectId: 'project-a' });
  await f.supervisor.pause({ projectId: 'project-a' });
  f.setPresetConfirmedAt('2026-08-20T09:00:00.000Z');

  const status = await f.supervisor.getStatus({ projectId: 'project-a' });
  assert.equal(status.phase, 'paused');
  assert.equal(status.reasonCode, 'PRESET_REVISION_MISMATCH');
  assert.equal(status.canContinue, false);
  assert.equal(status.canStart, true);
});
