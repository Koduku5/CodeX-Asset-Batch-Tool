import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  GalleryRevisionHandoffError,
  createGalleryRevisionHandoffService
} from '../src/server/gallery-revision-handoff.mjs';
import {
  readManagedImagegenSessions,
  updateManagedImagegenSession
} from '../engine/scripts/lib/managed-imagegen-sessions.mjs';
import { IMAGEGEN_MANAGED_POOL_GENERATION } from '../src/server/imagegen-orchestrator-ticket.mjs';

const PROJECT_ID = 'project-a';
const BATCH_ID = `rev-batch-${'a'.repeat(32)}`;

const makeService = async (context, status = 'ready', overrides = {}) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-gallery-handoff-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const projectRoot = path.join(root, PROJECT_ID);
  await mkdir(projectRoot, { recursive: true });
  const { prepareProject = null, ...serviceOverrides } = overrides;
  if (prepareProject) await prepareProject(projectRoot);
  const workingDirectory = path.resolve('skills');
  return createGalleryRevisionHandoffService({
    resolveNativeWorkerContext: async ({ projectId }) => ({
      projectId,
      projectRoot,
      projectName: '雾都档案',
      softwareScriptsRoot: path.resolve('engine', 'scripts'),
      workingDirectory
    }),
    getBatchStatus: async ({ projectId, batchId }) => ({
      projectId,
      batchId,
      kind: 'revision',
      status,
      pending: status === 'ready' ? 2 : 0,
      message: '',
      concurrency: { configured: 3, effective: 3 }
    }),
    ...serviceOverrides
  });
};

const ticketPathFrom = (handoffText) => {
  const prefix = '$ka-imagegen-orchestrator supervisor --ticket ';
  assert.equal(handoffText.startsWith(prefix), true);
  return JSON.parse(handoffText.slice(prefix.length));
};

test('gallery revision handoff creates a compact Skill ticket without exposing worker payloads', async (context) => {
  const service = await makeService(context);
  const handoff = await service.createNativeBridgeHandoff({
    projectId: PROJECT_ID,
    batchId: BATCH_ID
  });

  assert.equal(handoff.workingDirectory, path.resolve('skills'));
  assert.doesNotMatch(
    handoff.handoffText,
    /KA_IMAGEGEN_WORKER_PAYLOAD|gallery-worker|imagegen_worker|complete-and-next|fail-and-next|雾都档案/u
  );
  const ticket = JSON.parse(await readFile(ticketPathFrom(handoff.handoffText), 'utf8'));
  assert.deepEqual(Object.keys(ticket), [
    'version', 'kind', 'workKind', 'lane', 'projectId', 'projectName', 'dispatcherTitle',
    'projectRoot', 'softwareScriptsRoot', 'executionId', 'batchId', 'concurrency',
    'poolGeneration', 'controllerKey', 'dispatchAttemptId', 'poolCapacity',
    'workerCount', 'resume'
  ]);
  assert.equal(ticket.version, 3);
  assert.equal(ticket.kind, 'ka-imagegen-orchestrator');
  assert.equal(ticket.workKind, 'gallery-revision');
  assert.equal(ticket.projectId, PROJECT_ID);
  assert.equal(ticket.projectName, '雾都档案');
  assert.equal(ticket.lane, 'gallery-revision');
  assert.equal(ticket.dispatcherTitle, '返修调度｜雾都档案｜运行中');
  assert.equal(ticket.executionId, `execution-${'a'.repeat(32)}`);
  assert.equal(ticket.batchId, BATCH_ID);
  assert.equal(ticket.concurrency, 3);
  assert.equal(ticket.poolGeneration, IMAGEGEN_MANAGED_POOL_GENERATION);
  assert.equal(ticket.poolCapacity, 4);
  assert.equal(ticket.workerCount, 2);
  assert.match(ticket.controllerKey, /^[a-f0-9]{32}$/u);
  assert.match(ticket.dispatchAttemptId, /^[a-f0-9]{32}$/u);
  assert.equal(ticket.resume, false);
});

test('gallery handoff enqueues into a healthy managed controller without requesting a new task', async (context) => {
  let projectRoot;
  const service = await makeService(context, 'ready', {
    prepareProject: async (root) => {
      projectRoot = root;
      await updateManagedImagegenSession({
        projectRoot: root,
        projectId: PROJECT_ID,
        lane: 'gallery-revision',
        poolGeneration: IMAGEGEN_MANAGED_POOL_GENERATION,
        role: 'controller',
        action: 'register',
        threadId: 'thread-controller-a',
        hostId: 'host-a',
        executionId: `execution-${'c'.repeat(32)}`,
        state: 'running'
      });
    }
  });
  const handoff = await service.createNativeBridgeHandoff({
    projectId: PROJECT_ID,
    batchId: BATCH_ID
  });
  assert.equal(handoff.dispatchMode, 'managed-controller-mailbox');
  const state = await readManagedImagegenSessions({
    projectRoot,
    projectId: PROJECT_ID,
    poolGeneration: IMAGEGEN_MANAGED_POOL_GENERATION
  });
  assert.equal(state.lanes['gallery-revision'].pendingDispatches.length, 1);
  assert.equal(state.lanes['gallery-revision'].pendingDispatches[0].batchId, BATCH_ID);
});

test('gallery revision handoff rejects completed and malformed batches', async (context) => {
  const completed = await makeService(context, 'complete');
  await assert.rejects(
    completed.createNativeBridgeHandoff({ projectId: PROJECT_ID, batchId: BATCH_ID }),
    (error) => error instanceof GalleryRevisionHandoffError
      && error.code === 'REVISION_BATCH_NOT_READY'
  );
  const ready = await makeService(context);
  await assert.rejects(
    ready.createNativeBridgeHandoff({ projectId: PROJECT_ID, batchId: '../escape' }),
    (error) => error instanceof GalleryRevisionHandoffError
      && error.code === 'INVALID_REVISION_BATCH_ID'
  );
});

test('gallery revision handoff records persistent recovery in the private ticket', async (context) => {
  const calls = [];
  const service = await makeService(context, 'ready', {
    getBatchStatus: null,
    beginDispatch: async (input) => {
      calls.push(input);
      return {
        version: 1,
        projectId: input.projectId,
        batchId: input.batchId,
        kind: 'derivation',
        status: 'active',
        pending: 0,
        active: 1,
        resume: true,
        message: '正在恢复',
        concurrency: { configured: 4, effective: 3 }
      };
    }
  });
  const handoff = await service.createNativeBridgeHandoff({
    projectId: PROJECT_ID,
    batchId: BATCH_ID
  });
  const ticket = JSON.parse(await readFile(ticketPathFrom(handoff.handoffText), 'utf8'));

  assert.deepEqual(calls, [{ projectId: PROJECT_ID, batchId: BATCH_ID }]);
  assert.equal(ticket.workKind, 'gallery-derivation');
  assert.equal(ticket.lane, 'gallery-derivation');
  assert.equal(ticket.dispatcherTitle, '衍生调度｜雾都档案｜运行中');
  assert.equal(ticket.resume, true);
  assert.equal(ticket.concurrency, 4);
  assert.equal(ticket.poolCapacity, 4);
  assert.equal(ticket.workerCount, 1);
});
