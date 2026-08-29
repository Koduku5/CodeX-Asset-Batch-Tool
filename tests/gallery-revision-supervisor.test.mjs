import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  GalleryRevisionSupervisorError,
  createGalleryRevisionSupervisor
} from '../src/server/gallery-revision-supervisor.mjs';
import {
  createRevisionSupervisorRecovery
} from '../src/server/gallery/revision-supervisor-recovery.mjs';
import { HttpError, serviceHttpError } from '../src/server/server-http.mjs';
import { getImageRevisionPaths } from '../engine/scripts/lib/image-revision/paths.mjs';
import { updateManagedImagegenSession } from '../engine/scripts/lib/managed-imagegen-sessions.mjs';
import { IMAGEGEN_MANAGED_POOL_GENERATION } from '../src/server/imagegen-orchestrator-ticket.mjs';

const PROJECT_ID = 'project-a';
const BATCH_A = `rev-batch-${'a'.repeat(32)}`;
const BATCH_B = `rev-batch-${'b'.repeat(32)}`;
const IMAGE_A = `img-${'1'.repeat(64)}`;
const IMAGE_B = `img-${'2'.repeat(64)}`;

test('revision supervisor errors keep their public HTTP status and code', () => {
  const mapped = serviceHttpError(new GalleryRevisionSupervisorError(
    'REVISION_BATCH_NOT_FOUND',
    'batch missing',
    { status: 404 }
  ));
  assert.equal(mapped instanceof HttpError, true);
  assert.equal(mapped.status, 404);
  assert.equal(mapped.code, 'REVISION_BATCH_NOT_FOUND');
});

test('revision supervisor exposes Prompt redraw preparation failures separately', async (t) => {
  const { root, state, first, create } = await fixture(t);
  first.operation = 'prompt_redraw';
  first.preparation = { status: 'preparation_failed' };
  const supervisor = create();
  let status = await supervisor.getBatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.equal(status.kind, 'prompt_redraw');
  assert.equal(status.preparationFailed, 1);
  assert.equal(status.canRetryPreparation, true);
  assert.deepEqual(status.concurrency, { configured: 3, effective: 3 });
  const paths = getImageRevisionPaths(root);
  await writeFile(paths.poolStatePath, `${JSON.stringify({
    version: 1,
    configuredConcurrency: 3,
    effectiveConcurrency: 1,
    successStreak: 0,
    throttledAt: '2026-08-09T00:00:08.000Z',
    updatedAt: '2026-08-09T00:00:08.000Z'
  })}\n`, 'utf8');
  status = await supervisor.getBatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.deepEqual(status.concurrency, { configured: 3, effective: 1 });
});

test('derivation revisions stay on the separate derivation task identity', async (t) => {
  const { first, create } = await fixture(t);
  first.operation = 'derivation_revision';
  const status = await create().getBatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.equal(status.kind, 'derivation');
});

const queueItem = ({
  batchId = BATCH_A,
  imageId = IMAGE_A,
  createdAt = '2026-08-09T00:00:00.000Z'
} = {}) => ({
  batchId,
  imageId,
  inputFingerprint: imageId.slice(4),
  sourceSha256: imageId.slice(4),
  outputPath: `输出/资产图/返修/角色/CHAR-0001/${imageId}.png`,
  createdAt
});

const progressState = (item, status, overrides = {}) => ({
  batchId: item.batchId,
  imageId: item.imageId,
  inputFingerprint: item.inputFingerprint,
  sourceSha256: item.sourceSha256,
  outputPath: item.outputPath,
  status,
  attempts: 1,
  updatedAt: '2026-08-09T00:00:05.000Z',
  terminal: false,
  ...overrides
});

const fixture = async (t, { twoBatches = false } = {}) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'gallery-revision-supervisor-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = queueItem();
  const second = queueItem({
    batchId: BATCH_B,
    imageId: IMAGE_B,
    createdAt: '2026-08-09T00:00:01.000Z'
  });
  const state = {
    now: new Date('2026-08-09T00:00:10.000Z'),
    queue: { items: twoBatches ? [first, second] : [first] },
    progress: { items: {} },
    lock: null,
    lockOwner: 'alive',
    projectBusy: false,
    derivationAllowed: true,
    idleCalls: 0,
    derivationAdmissionCalls: 0,
    queueReads: 0,
    queueReadTotal: 0,
    maxConcurrentQueueReads: 0,
    queueReadDelayMs: 0
  };
  const create = (overrides = {}) => createGalleryRevisionSupervisor({
    resolveProjectRoot: async () => root,
    scanProjects: async () => [{ metadata: { projectId: PROJECT_ID }, rootPath: root }],
    readQueue: async () => {
      state.queueReads += 1;
      state.queueReadTotal += 1;
      state.maxConcurrentQueueReads = Math.max(state.maxConcurrentQueueReads, state.queueReads);
      try {
        if (state.queueReadDelayMs) {
          await new Promise((resolve) => setTimeout(resolve, state.queueReadDelayMs));
        }
        return state.queue;
      } finally {
        state.queueReads -= 1;
      }
    },
    readProgress: async () => state.progress,
    readLock: async () => state.lock,
    classifyLockOwner: async () => state.lockOwner,
    hasActiveTask: () => state.projectBusy,
    canDispatchDerivation: () => state.derivationAllowed,
    withDerivationAdmission: async (_projectId, operation) => {
      state.derivationAdmissionCalls += 1;
      if (!state.derivationAllowed) {
        throw Object.assign(new Error('busy'), { code: 'PROJECT_TASK_BUSY' });
      }
      return operation();
    },
    withProjectIdle: async (_projectId, operation) => {
      state.idleCalls += 1;
      if (state.projectBusy) {
        throw Object.assign(new Error('busy'), { code: 'PROJECT_TASK_BUSY' });
      }
      return operation();
    },
    now: () => new Date(state.now),
    dispatchLeaseMs: 1_000,
    activeRedispatchMs: 1_000,
    retryBaseMs: 200,
    maxDispatchAttempts: 2,
    ...overrides
  });
  return { root, state, first, second, create };
};

test('revision supervisor completes project layout preparation before opening revision storage', async (t) => {
  const { create } = await fixture(t);
  const events = [];
  const supervisor = create({
    migrateProjectLayout: async () => {
      events.push('migrate');
      return { deferred: false };
    },
    readQueue: async () => {
      events.push('queue');
      return { items: [queueItem()] };
    }
  });

  await supervisor.listBatches({ projectId: PROJECT_ID });
  assert.deepEqual(events.slice(0, 2), ['migrate', 'queue']);
});

test('revision supervisor does not create or lock revision paths while layout migration is deferred', async (t) => {
  const { create } = await fixture(t);
  let queueRead = false;
  const supervisor = create({
    migrateProjectLayout: async () => ({ deferred: true }),
    readQueue: async () => {
      queueRead = true;
      return { items: [] };
    }
  });

  await assert.rejects(
    supervisor.listBatches({ projectId: PROJECT_ID }),
    (error) => error instanceof GalleryRevisionSupervisorError
      && error.code === 'REVISION_PROJECT_BUSY'
      && error.status === 409
  );
  assert.equal(queueRead, false);
});

test('revision supervisor persists queued, dispatched, active, and review phases across restart', async (t) => {
  const { state, first, create } = await fixture(t);
  const supervisor = create();

  state.lock = { kind: 'image_generation_batch', key: 'ordinary' };
  assert.equal((await supervisor.getBatch({ projectId: PROJECT_ID, batchId: BATCH_A })).status, 'waiting_idle');
  await assert.rejects(
    supervisor.beginDispatch({ projectId: PROJECT_ID, batchId: BATCH_A }),
    (error) => error instanceof GalleryRevisionSupervisorError
      && error.code === 'REVISION_BATCH_NOT_READY'
  );

  state.lock = null;
  const queued = await supervisor.getBatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.equal(queued.status, 'queued');
  assert.equal(queued.canDispatch, true);

  const dispatched = await supervisor.beginDispatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.equal(dispatched.status, 'dispatched');
  assert.equal(dispatched.dispatchAttempts, 1);
  assert.equal(state.idleCalls, 2);

  const restarted = create();
  assert.equal((await restarted.getBatch({ projectId: PROJECT_ID, batchId: BATCH_A })).status, 'dispatched');

  state.progress.items[first.imageId] = progressState(first, 'generating');
  state.lock = { kind: 'image_revision', key: first.imageId, batchId: BATCH_A };
  assert.equal((await restarted.getBatch({ projectId: PROJECT_ID, batchId: BATCH_A })).status, 'active');

  state.progress.items[first.imageId] = progressState(first, 'completed');
  state.lock = null;
  const review = await restarted.getBatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.equal(review.status, 'review');
  assert.equal(review.completed, 1);
  assert.equal(review.canDispatch, false);
});

test('desktop pending actions expose queued gallery work without a mounted React page', async (t) => {
  const { create } = await fixture(t);
  const supervisor = create();
  const [action] = await supervisor.listPendingActions();
  assert.deepEqual(action, {
    projectId: PROJECT_ID,
    batchId: BATCH_A,
    kind: 'revision',
    lane: 'gallery-revision',
    action: 'dispatch'
  });
  await supervisor.beginDispatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.deepEqual(await supervisor.listPendingActions(), []);
});

test('desktop pending actions elect one oldest batch from each Gallery lane', async (t) => {
  const { second, create } = await fixture(t, { twoBatches: true });
  second.operation = 'derivation';
  second.presetSnapshot = { id: 'character-turnaround', version: 2, title: '角色三视图' };
  assert.deepEqual(await create().listPendingActions(), [{
    projectId: PROJECT_ID,
    batchId: BATCH_A,
    kind: 'revision',
    lane: 'gallery-revision',
    action: 'dispatch'
  }, {
    projectId: PROJECT_ID,
    batchId: BATCH_B,
    kind: 'derivation',
    lane: 'gallery-derivation',
    action: 'dispatch'
  }]);
});

test('desktop pending actions keep one cold-start relay per lane and reuse a live controller', async (t) => {
  const { root, create } = await fixture(t, { twoBatches: true });
  const supervisor = create();
  await supervisor.beginDispatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.deepEqual(await supervisor.listPendingActions(), []);

  await updateManagedImagegenSession({
    projectRoot: root,
    projectId: PROJECT_ID,
    lane: 'gallery-revision',
    poolGeneration: IMAGEGEN_MANAGED_POOL_GENERATION,
    role: 'controller',
    action: 'register',
    threadId: 'thread-gallery-revision',
    hostId: 'host-gallery-revision',
    executionId: `execution-${BATCH_A.slice('rev-batch-'.length)}`,
    state: 'running'
  });
  assert.deepEqual(await supervisor.listPendingActions(), [{
    projectId: PROJECT_ID,
    batchId: BATCH_B,
    kind: 'revision',
    lane: 'gallery-revision',
    action: 'dispatch'
  }]);
});

test('desktop dispatch receipt is attempt-bound, idempotent, and records controller acceptance', async (t) => {
  const { create } = await fixture(t);
  const supervisor = create();
  const dispatched = await supervisor.beginDispatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.match(dispatched.dispatchAttemptId, /^[a-f0-9]{32}$/u);
  const receipt = {
    projectId: PROJECT_ID,
    batchId: BATCH_A,
    lane: 'gallery-revision',
    dispatchAttemptId: dispatched.dispatchAttemptId,
    sessionDispatched: true,
    controllerAccepted: true,
    dispatchMode: 'codex-desktop-task'
  };
  const accepted = await supervisor.recordDispatchReceipt(receipt);
  assert.equal(accepted.dispatchState, 'controller_active');
  assert.equal((await supervisor.recordDispatchReceipt(receipt)).dispatchState, 'controller_active');
  await assert.rejects(
    supervisor.recordDispatchReceipt({ ...receipt, sessionDispatched: false }),
    (error) => error instanceof GalleryRevisionSupervisorError
      && error.code === 'GALLERY_DISPATCH_RECEIPT_CONFLICT'
  );
});

test('desktop dispatch receipt retains a bounded controller acceptance lease', async (t) => {
  const { state, create } = await fixture(t);
  const supervisor = create();
  const dispatched = await supervisor.beginDispatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  const accepting = await supervisor.recordDispatchReceipt({
    projectId: PROJECT_ID,
    batchId: BATCH_A,
    lane: 'gallery-revision',
    dispatchAttemptId: dispatched.dispatchAttemptId,
    sessionDispatched: true,
    controllerAccepted: false,
    dispatchMode: 'codex-desktop-task'
  });
  assert.equal(accepting.reason, 'controller_accepting');
  assert.equal(accepting.canRedispatch, false);
  await assert.rejects(
    supervisor.requestRedispatch({ projectId: PROJECT_ID, batchId: BATCH_A }),
    (error) => error instanceof GalleryRevisionSupervisorError
      && error.code === 'REVISION_BATCH_NOT_READY'
  );

  state.now = new Date('2026-08-09T00:00:11.100Z');
  const backoff = await supervisor.getBatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.equal(backoff.reason, 'dispatch_backoff');
  assert.equal(backoff.dispatchState, 'dispatch_backoff');

  state.now = new Date('2026-08-09T00:00:11.400Z');
  const queued = await supervisor.getBatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.equal(queued.status, 'queued');
  assert.equal(queued.dispatchState, 'queued');
  assert.equal(queued.canDispatch, true);
});

test('a delivered controller mailbox attempt cannot open another task on the short dispatch lease', async (t) => {
  const { state, create } = await fixture(t);
  const supervisor = create({ activeRedispatchMs: 5_000 });
  const dispatched = await supervisor.beginDispatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  const accepting = await supervisor.recordDispatchReceipt({
    projectId: PROJECT_ID,
    batchId: BATCH_A,
    lane: 'gallery-revision',
    dispatchAttemptId: dispatched.dispatchAttemptId,
    sessionDispatched: true,
    controllerAccepted: false,
    dispatchMode: 'managed-controller-mailbox'
  });
  assert.equal(accepting.reason, 'controller_accepting');

  state.now = new Date('2026-08-09T00:00:11.100Z');
  const stillAccepting = await supervisor.getBatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.equal(stillAccepting.reason, 'controller_accepting');
  assert.equal(stillAccepting.canDispatch, false);
  assert.deepEqual(await supervisor.listPendingActions(), []);
});

test('fresh legacy workers remain active when another lane has v3 managed sessions', async (t) => {
  const { root, state, first, create } = await fixture(t);
  const legacyExecution = `execution-${'c'.repeat(32)}`;
  state.progress.items[first.imageId] = progressState(first, 'generating', {
    backend: 'builtin',
    workerExecutionId: legacyExecution,
    workerSlot: 1,
    updatedAt: '2026-08-09T00:00:09.500Z'
  });
  await updateManagedImagegenSession({
    projectRoot: root,
    projectId: PROJECT_ID,
    lane: 'generation',
    poolGeneration: IMAGEGEN_MANAGED_POOL_GENERATION,
    role: 'controller',
    action: 'register',
    threadId: 'thread-v3-generation',
    hostId: 'host-v3-generation',
    executionId: `execution-${'d'.repeat(32)}`,
    state: 'running'
  });

  const status = await create().getBatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.equal(status.status, 'active');
  assert.equal(status.reason, 'worker_active');
  assert.equal(status.canRedispatch, false);
});

test('clipboard fallback persists as a manual handoff without automatic redispatch', async (t) => {
  const { state, create } = await fixture(t);
  const supervisor = create();

  await supervisor.beginDispatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  const manual = await supervisor.markManualHandoff({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.equal(manual.status, 'dispatched');
  assert.equal(manual.reason, 'manual_handoff');
  assert.equal(manual.dispatchAttempts, 1);
  assert.equal(manual.nextRetryAt, null);
  assert.equal(manual.canDispatch, false);
  assert.equal(manual.canRedispatch, true);

  state.now = new Date('2026-08-09T01:00:00.000Z');
  const restarted = create();
  const durable = await restarted.getBatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.equal(durable.reason, 'manual_handoff');
  assert.equal(durable.dispatchAttempts, 1);

  const queued = await restarted.requestRedispatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.equal(queued.status, 'queued');
  assert.equal(queued.reason, 'queued');
  assert.equal(queued.canDispatch, true);
});

test('revision supervisor dispatches revision and derivation batches independently while the worker pool caps claims', async (t) => {
  const { state, first, second, create } = await fixture(t, { twoBatches: true });
  const supervisor = create();

  const initial = await supervisor.listBatches({ projectId: PROJECT_ID });
  const firstStatus = initial.batches.find((batch) => batch.batchId === BATCH_A);
  const secondStatus = initial.batches.find((batch) => batch.batchId === BATCH_B);
  assert.equal(firstStatus.status, 'queued');
  assert.equal(secondStatus.status, 'queued');
  assert.equal(secondStatus.canDispatch, true);
  await supervisor.beginDispatch({ projectId: PROJECT_ID, batchId: BATCH_B });

  await supervisor.beginDispatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  state.now = new Date('2026-08-09T00:00:11.100Z');
  const backoff = await supervisor.getBatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.equal(backoff.status, 'waiting_idle');
  assert.equal(backoff.reason, 'dispatch_backoff');

  state.now = new Date('2026-08-09T00:00:11.400Z');
  assert.equal((await supervisor.getBatch({ projectId: PROJECT_ID, batchId: BATCH_A })).status, 'queued');
  await supervisor.beginDispatch({ projectId: PROJECT_ID, batchId: BATCH_A });

  state.progress.items[first.imageId] = progressState(first, 'completed');
  state.progress.items[second.imageId] = progressState(second, 'generating');
  state.lock = { kind: 'image_revision', key: second.imageId, batchId: BATCH_B };
  const activeList = await supervisor.listBatches({ projectId: PROJECT_ID });
  assert.equal(activeList.batches.find((batch) => batch.batchId === BATCH_A).status, 'review');
  assert.equal(activeList.batches.find((batch) => batch.batchId === BATCH_B).status, 'active');
});

test('dispatch retry exhaustion stays reachable and releases the next batch', async (t) => {
  const { state, create } = await fixture(t, { twoBatches: true });
  const supervisor = create();

  await supervisor.beginDispatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  state.now = new Date('2026-08-09T00:00:11.100Z');
  assert.equal((await supervisor.getBatch({ projectId: PROJECT_ID, batchId: BATCH_A })).reason, 'dispatch_backoff');
  state.now = new Date('2026-08-09T00:00:11.400Z');
  await supervisor.beginDispatch({ projectId: PROJECT_ID, batchId: BATCH_A });

  state.now = new Date('2026-08-09T00:00:12.500Z');
  const exhaustedList = await supervisor.listBatches({ projectId: PROJECT_ID });
  const exhausted = exhaustedList.batches.find((batch) => batch.batchId === BATCH_A);
  const next = exhaustedList.batches.find((batch) => batch.batchId === BATCH_B);
  assert.equal(exhausted.status, 'failed');
  assert.equal(exhausted.reason, 'dispatch_retry_exhausted');
  assert.equal(exhausted.canRedispatch, true);
  assert.equal(next.status, 'queued');
  assert.equal(next.canDispatch, true);

  const retried = await supervisor.requestRedispatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.equal(retried.status, 'queued');
  assert.equal(retried.dispatchAttempts, 0);
  assert.equal(retried.canDispatch, true);
});

test('revision supervisor exposes durable resume redispatch without bypassing terminal generation failures', async (t) => {
  const { state, first, create } = await fixture(t);
  const supervisor = create();
  state.progress.items[first.imageId] = progressState(first, 'generating', {
    updatedAt: '2026-08-09T00:00:00.000Z'
  });
  state.lock = { kind: 'image_generation_batch', key: 'ordinary' };
  const blockedRecovery = await supervisor.getBatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.equal(blockedRecovery.canRedispatch, false);
  await assert.rejects(
    supervisor.requestRedispatch({ projectId: PROJECT_ID, batchId: BATCH_A }),
    (error) => error instanceof GalleryRevisionSupervisorError
      && error.code === 'REVISION_BATCH_NOT_READY'
  );

  state.lock = null;
  const missingLock = await supervisor.getBatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.equal(missingLock.reason, 'worker_recovery_required');
  assert.equal(missingLock.canRedispatch, false);

  state.lock = { kind: 'image_revision', key: first.imageId, batchId: BATCH_A };

  const stale = await supervisor.getBatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.equal(stale.status, 'active');
  assert.equal(stale.canRedispatch, true);
  const requested = await supervisor.requestRedispatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.equal(requested.status, 'active');
  assert.equal(requested.canDispatch, true);
  const resumed = await supervisor.beginDispatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.equal(resumed.status, 'active');
  assert.equal(resumed.resume, true);

  state.progress.items[first.imageId] = progressState(first, 'failed', {
    attempts: 2,
    terminal: true
  });
  state.lock = null;
  const failed = await supervisor.getBatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.reason, 'terminal_failed');
  await assert.rejects(
    supervisor.requestRedispatch({ projectId: PROJECT_ID, batchId: BATCH_A }),
    (error) => error instanceof GalleryRevisionSupervisorError
      && error.code === 'REVISION_BATCH_TERMINAL'
  );
});

test('production sidecar leaves worker recovery to the shared RecoveryPort without legacy timers', async (t) => {
  const { state, first, create } = await fixture(t);
  const supervisor = create({ productionCoordinatorEnabled: true });
  state.progress.items[first.imageId] = progressState(first, 'generating', {
    updatedAt: '2026-08-09T00:00:00.000Z'
  });
  state.lock = null;

  const queueReadsBeforeStatus = state.queueReadTotal;
  const status = await supervisor.getBatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.equal(status.reason, 'worker_recovery_required');
  assert.equal(status.recovery.state, 'idle');
  assert.equal(Object.hasOwn(status.recovery, 'outcomes'), false);
  assert.equal(Object.hasOwn(status.recovery, 'legacyRecovered'), false);
  assert.equal(Object.hasOwn(status.recovery, 'legacyBlocked'), false);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(state.queueReadTotal, queueReadsBeforeStatus + 1);

  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(state.queueReadTotal, queueReadsBeforeStatus + 1);
});

test('production recovery guard returns before every legacy recovery dependency', async () => {
  const recovery = createRevisionSupervisorRecovery({
    runSnapshot: () => assert.fail('production recovery must not open a legacy snapshot'),
    resolveRoot: () => assert.fail('production recovery must not resolve a legacy root'),
    now: () => assert.fail('production recovery must return before reading the legacy clock'),
    iso: () => assert.fail('production recovery must not format legacy timestamps'),
    productionCoordinatorEnabled: true
  });

  recovery.triggerRecoveries({
    projectId: PROJECT_ID,
    statuses: [{
      batchId: BATCH_A,
      reason: 'worker_recovery_required',
      recovery: { state: 'idle', nextRetryAt: null }
    }]
  });
  await Promise.resolve();
});

test('revision supervisor reports task-runner occupancy before native handoff', async (t) => {
  const { state, create } = await fixture(t);
  const supervisor = create();
  state.projectBusy = true;
  const waiting = await supervisor.getBatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.equal(waiting.status, 'waiting_idle');
  assert.equal(waiting.reason, 'project_task_active');
  await assert.rejects(
    supervisor.beginDispatch({ projectId: PROJECT_ID, batchId: BATCH_A }),
    (error) => error instanceof GalleryRevisionSupervisorError
      && error.code === 'REVISION_BATCH_NOT_READY'
  );
});

test('derivation dispatch bypasses ordinary generation occupancy through its dedicated admission gate', async (t) => {
  const { state, first, create } = await fixture(t);
  first.operation = 'derivation';
  first.presetSnapshot = { id: 'character-turnaround', version: 1, title: '角色三视图' };
  state.projectBusy = true;
  const supervisor = create();

  state.lock = {
    protocolVersion: 2,
    leaseMode: 'durable',
    kind: 'image_generation_batch',
    key: 'api-batch'
  };
  const blocked = await supervisor.getBatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.equal(blocked.status, 'waiting_idle');
  assert.equal(blocked.reason, 'pipeline_locked');
  assert.equal(blocked.canDispatch, false);

  state.lock = {
    protocolVersion: 2,
    leaseMode: 'durable',
    kind: 'image_generation',
    key: '角色:CHAR-001-EP1'
  };
  const queued = await supervisor.getBatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.equal(queued.kind, 'derivation');
  assert.equal(queued.status, 'queued');
  assert.equal(queued.canDispatch, true);
  assert.equal(queued.concurrency.configured, 4);
  assert.deepEqual(await supervisor.listPendingActions(), [{
    projectId: PROJECT_ID,
    batchId: BATCH_A,
    kind: 'derivation',
    lane: 'gallery-derivation',
    action: 'dispatch'
  }]);

  const dispatched = await supervisor.beginDispatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.equal(dispatched.status, 'dispatched');
  assert.equal(state.derivationAdmissionCalls, 1);
  assert.equal(state.idleCalls, 0);
});

test('derivation dispatch does not treat its own admission guard as project occupancy', async (t) => {
  const { state, first, create } = await fixture(t);
  first.operation = 'derivation';
  first.presetSnapshot = { id: 'character-turnaround', version: 2, title: '角色三视图' };
  const supervisor = create({
    withDerivationAdmission: async (_projectId, operation) => {
      state.derivationAdmissionCalls += 1;
      const previousBusy = state.projectBusy;
      const previousAllowed = state.derivationAllowed;
      state.projectBusy = true;
      state.derivationAllowed = false;
      try {
        return await operation();
      } finally {
        state.projectBusy = previousBusy;
        state.derivationAllowed = previousAllowed;
      }
    }
  });

  const queued = await supervisor.getBatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.equal(queued.status, 'queued');
  assert.equal(queued.canDispatch, true);

  const dispatched = await supervisor.beginDispatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.equal(dispatched.status, 'dispatched');
  assert.equal(dispatched.reason, 'dispatch_in_flight');
  assert.equal(state.derivationAdmissionCalls, 1);
});

test('revision supervisor serializes concurrent status reads and ignores dead transient owners', async (t) => {
  const { state, create } = await fixture(t);
  const supervisor = create();
  state.queueReadDelayMs = 20;

  const statuses = await Promise.all(Array.from({ length: 4 }, () => (
    supervisor.getBatch({ projectId: PROJECT_ID, batchId: BATCH_A })
  )));
  assert.equal(statuses.every((status) => status.status === 'queued'), true);
  assert.equal(state.maxConcurrentQueueReads, 1);
  assert.equal(state.queueReadTotal, 1);

  state.lock = {
    protocolVersion: 2,
    leaseMode: 'transient',
    kind: 'stale_operation',
    key: 'old-owner'
  };
  state.lockOwner = 'dead';
  const recoverable = await supervisor.getBatch({ projectId: PROJECT_ID, batchId: BATCH_A });
  assert.equal(recoverable.status, 'queued');
  assert.equal(recoverable.canDispatch, true);
});
