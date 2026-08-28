import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createGalleryImagegenLanePort,
  createGenerationImagegenLanePort
} from '../src/server/imagegen-production-lane-ports.mjs';
import * as generationWorkerModule from '../engine/scripts/lib/image-job/pooled-worker.mjs';
import * as galleryWorkerModule from '../engine/scripts/lib/image-revision/pooled-worker.mjs';

const RUNTIME = 'a'.repeat(32);
const fence = (lane, executionId = 'execution-0123456789abcdef0123456789abcdef') => ({
  projectId: 'project-a',
  lane,
  executionId,
  slot: 1,
  claimId: `claim-${lane}`,
  nonce: '123e4567-e89b-42d3-a456-426614174000',
  fenceEpoch: 0,
  runtimeGeneration: RUNTIME
});

test('pooled claim authority is branded, frozen, and absent from public start surfaces', async () => {
  const generationCapability = generationWorkerModule
    .createPooledImageGenerationCoordinatorCapability();
  const galleryCapability = galleryWorkerModule
    .createPooledImageRevisionCoordinatorCapability();
  assert.equal(Object.isFrozen(generationCapability), true);
  assert.equal(Object.isFrozen(galleryCapability), true);

  const forgedGeneration = Object.freeze({ ...generationCapability });
  const forgedGallery = Object.freeze({ ...galleryCapability });
  await assert.rejects(
    forgedGeneration.claimNext({}),
    (error) => error?.code === 'GLOBAL_SCHEDULER_REQUIRED'
  );
  await assert.rejects(
    forgedGallery.claimNext({}),
    (error) => error?.code === 'GLOBAL_SCHEDULER_REQUIRED'
  );

  const legacyGenerationExport = [
    'start', 'Globally', 'Scheduled', 'Pooled', 'Image', 'Generation', 'Worker'
  ].join('');
  const legacyGalleryExport = [
    'start', 'Globally', 'Scheduled', 'Pooled', 'Image', 'Revision', 'Worker'
  ].join('');
  assert.equal(Object.hasOwn(generationWorkerModule, legacyGenerationExport), false);
  assert.equal(Object.hasOwn(galleryWorkerModule, legacyGalleryExport), false);

  const oldAdmissionOption = ['account', 'Scheduler', 'Managed'].join('');
  for (const moduleUrl of [
    new URL('../engine/scripts/lib/image-job/pooled-worker.mjs', import.meta.url),
    new URL('../engine/scripts/lib/image-revision/pooled-worker.mjs', import.meta.url),
    new URL('../src/server/imagegen-production-lane-ports.mjs', import.meta.url)
  ]) {
    assert.equal((await readFile(moduleUrl, 'utf8')).includes(oldAdmissionOption), false);
  }

  await assert.rejects(
    generationWorkerModule.startPooledImageGenerationWorker({
      [oldAdmissionOption]: true
    }),
    (error) => error?.code === 'GLOBAL_SCHEDULER_REQUIRED'
  );
  await assert.rejects(
    galleryWorkerModule.startPooledImageRevisionWorker({
      [oldAdmissionOption]: true
    }),
    (error) => error?.code === 'GLOBAL_SCHEDULER_REQUIRED'
  );

  for (const property of ['startWorker', 'completeWorker', 'failWorker']) {
    assert.throws(
      () => createGenerationImagegenLanePort({ [property]: async () => ({}) }),
      /injection is disabled/u
    );
    assert.throws(
      () => createGalleryImagegenLanePort({ [property]: async () => ({}) }),
      /injection is disabled/u
    );
  }
});

test('generation lane port consumes only the sidecar action channel and forwards exact fences', async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-generation-port-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const calls = [];
  const executionId = 'execution-0123456789abcdef0123456789abcdef';
  const claimFence = fence('generation', executionId);
  const port = createGenerationImagegenLanePort({
    builtinGenerationSupervisor: {
      listPendingActions: async (input) => {
        calls.push(['list', input]);
        return [{ projectId: 'project-a', runId: 'run-a', action: 'dispatch' }];
      },
      prepareManagedDispatch: async (input) => {
        calls.push(['begin', input]);
        return {
          lane: 'generation',
          projectId: 'project-a',
          projectRoot: root,
          projectRootIdentity: 'root-identity-a',
          projectName: 'A',
          executionId,
          executionLease: {
            projectId: 'project-a',
            executionId,
            owner: 'builtin-imagegen',
            token: 'lease-token-a'
          },
          workerCount: 4
        };
      }
    },
    resolveProjectRecord: async () => ({
      rootPath: root,
      identity: 'root-identity-a',
      metadata: { projectId: 'project-a' }
    }),
    releaseProjectExecution: async (lease) => {
      calls.push(['release', lease]);
      return true;
    },
    resolveProjectStateRoot: async () => path.join(root, 'state-generation'),
    testOnlyWorkerAdapter: {
      claimNext: async (input) => {
        calls.push(['claim', input]);
        return {
          done: false,
          claimId: claimFence.claimId,
          claimFence,
          queueItemKey: 'asset-a',
          imagegenRequest: { prompt: 'draw asset a', referenced_image_paths: [] }
        };
      },
      settleCompleted: async (input) => {
        calls.push(['complete', input]);
        return { committed: true };
      },
      settleFailed: async (input) => {
        calls.push(['fail', input]);
        return { failed: true };
      }
    }
  });

  const actions = await port.listPendingExecutions();
  assert.deepEqual(calls[0], ['list', { consumer: 'app-server-sidecar' }]);
  assert.equal(actions[0].actionKey, 'project-a:run-a');
  const execution = await port.beginExecution(actions[0]);
  assert.equal(execution.workerCount, 4);
  assert.equal(execution.projectStateRoot, path.join(root, 'state-generation'));
  const claimsBeforeMismatch = calls.filter(([kind]) => kind === 'claim').length;
  await assert.rejects(
    port.claimNext({
      execution,
      slot: 1,
      claimFence: { ...claimFence, projectId: 'project-forged' }
    }),
    (error) => error?.code === 'CLAIM_FENCE_SCOPE_MISMATCH'
  );
  assert.equal(calls.filter(([kind]) => kind === 'claim').length, claimsBeforeMismatch);
  const claimed = await port.claimNext({ execution, slot: 1, claimFence });
  assert.equal(claimed.queueItemKey, 'asset-a');
  assert.equal(
    Object.hasOwn(calls.find(([kind]) => kind === 'claim')[1],
      ['account', 'Scheduler', 'Managed'].join('')),
    false
  );
  await port.settleCompleted({
    execution,
    slot: 1,
    claimFence,
    generatedPath: path.join(root, 'generated.png'),
    generatedImageRoot: path.join(root, 'generated-images'),
    sessionRoots: [path.join(root, 'sessions')]
  });
  await port.settleFailed({ execution, slot: 1, claimFence, errorCode: 'provider-rate-limit' });
  await port.finishExecution({ execution });
  assert.deepEqual(calls.find(([kind]) => kind === 'complete')[1].claimFence, claimFence);
  assert.equal(calls.find(([kind]) => kind === 'fail')[1].errorCode, 'PROVIDER_RATE_LIMIT');
  assert.equal(calls.find(([kind]) => kind === 'release')[1], execution.executionLease);
});

test('Gallery revision and derivation ports retain distinct canonical lanes over one supervisor', async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-gallery-ports-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const calls = [];
  const revisionBatch = `rev-batch-${'1'.repeat(32)}`;
  const derivationBatch = `rev-batch-${'2'.repeat(32)}`;
  const supervisor = {
    listPendingActions: async (input) => {
      calls.push(['list', input]);
      return [
        { projectId: 'project-a', batchId: revisionBatch, lane: 'gallery-revision' },
        { projectId: 'project-a', batchId: derivationBatch, lane: 'gallery-derivation' }
      ];
    },
    beginManagedDispatch: async (action) => {
      calls.push(['begin', action]);
      return {
        projectId: action.projectId,
        batchId: action.batchId,
        pending: 3,
        active: 0,
        concurrency: { configured: action.lane === 'gallery-derivation' ? 4 : 3 }
      };
    }
  };
  const resolveProjectRecord = async () => ({
    rootPath: root,
    identity: 'root-identity-gallery',
    metadata: { projectId: 'project-a', displayName: 'Project A' }
  });
  const make = (lane) => createGalleryImagegenLanePort({
    lane,
    galleryRevisionSupervisor: supervisor,
    resolveProjectRecord,
    resolveProjectStateRoot: async (_root, selectedLane) => path.join(root, 'state', selectedLane),
    testOnlyWorkerAdapter: {
      claimNext: async (input) => {
        calls.push(['claim', lane, input]);
        return {
          done: false,
          claimId: input.claimFence.claimId,
          claimFence: input.claimFence,
          queueItemKey: `${input.batchId}:image-a`,
          imagegenRequest: { prompt: `draw ${lane}`, referenced_image_paths: [] }
        };
      },
      settleCompleted: async (input) => {
        calls.push(['complete', lane, input]);
        return {};
      },
      settleFailed: async (input) => {
        calls.push(['fail', lane, input]);
        return {};
      }
    }
  });
  const revision = make('gallery-revision');
  const derivation = make('gallery-derivation');
  const revisionAction = (await revision.listPendingExecutions())[0];
  const derivationAction = (await derivation.listPendingExecutions())[0];
  assert.equal(revisionAction.batchId, revisionBatch);
  assert.equal(derivationAction.batchId, derivationBatch);
  const revisionExecution = await revision.beginExecution(revisionAction);
  const derivationExecution = await derivation.beginExecution(derivationAction);
  assert.equal(revisionExecution.executionId, `execution-${'1'.repeat(32)}`);
  assert.equal(derivationExecution.executionId, `execution-${'2'.repeat(32)}`);
  assert.equal(revisionExecution.workerCount, 3);
  assert.equal(derivationExecution.workerCount, 3, 'actionable work limits derivation slots');
  const revisionFence = fence('gallery-revision', revisionExecution.executionId);
  const derivationFence = fence('gallery-derivation', derivationExecution.executionId);
  await revision.claimNext({ execution: revisionExecution, slot: 1, claimFence: revisionFence });
  await derivation.claimNext({ execution: derivationExecution, slot: 1, claimFence: derivationFence });
  const claimCalls = calls.filter(([kind]) => kind === 'claim');
  assert.equal(
    Object.hasOwn(claimCalls[0][2], ['account', 'Scheduler', 'Managed'].join('')),
    false
  );
  assert.equal(claimCalls[0][2].claimFence.lane, 'gallery-revision');
  assert.equal(claimCalls[1][2].claimFence.lane, 'gallery-derivation');
});
