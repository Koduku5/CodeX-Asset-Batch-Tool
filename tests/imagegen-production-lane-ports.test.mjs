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
import { screenplayStoragePaths } from '../engine/scripts/lib/project-storage-layout.mjs';
import { ensureCurrentProjectLayoutV4 } from '../src/server/project-storage/current-project-layout.mjs';
import { resolveProjectScreenplayRoot } from '../src/server/project-storage/layout.mjs';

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
  await ensureCurrentProjectLayoutV4(root);
  const calls = [];
  const stagedPath = path.join(root, 'claim-staging', 'generated-output.png');
  let originalGateCalls = 0;
  let observedPublicationAuthority = null;
  let observedVerifyAuthority = null;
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
    renewProjectExecution: async (lease) => {
      const renewed = { ...lease, token: 'lease-token-renewed' };
      calls.push(['renew', lease, renewed]);
      return renewed;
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
      rehydrateClaim: async (input) => {
        calls.push(['rehydrate', input]);
        return {
          done: false,
          claimId: claimFence.claimId,
          claimFence,
          queueItemKey: 'asset-a',
          imagegenRequest: { prompt: 'draw asset a', referenced_image_paths: [] }
        };
      },
      activateDirectedRetry: async (input) => {
        calls.push(['directed-retry', input]);
        return {
          done: false,
          claimId: input.claimFence.claimId,
          claimFence: input.claimFence,
          queueItemKey: input.queueItemKey,
          imagegenRequest: { prompt: 'draw asset a', referenced_image_paths: [] }
        };
      },
      settleCompleted: async (input) => {
        calls.push(['complete', input]);
        return input.withProjectIntegrityClear(async (publicationAuthority) => {
          observedPublicationAuthority = publicationAuthority;
          await input.verifyFenceInTransaction(publicationAuthority);
          return {
            committed: true,
            pngSha256: input.expectedPngSha256,
            recoveryJournalEvidence: {
              stagedPath,
              pngSha256: input.expectedPngSha256
            }
          };
        });
      },
      settleFailed: async (input) => {
        calls.push(['fail', input]);
        return { failed: true };
      },
      settleIsolated: async () => ({ failed: true })
    }
  });

  const actions = await port.listPendingExecutions();
  assert.deepEqual(calls[0], ['list', { consumer: 'app-server-sidecar' }]);
  assert.equal(actions[0].actionKey, 'project-a:run-a');
  const execution = await port.beginExecution(actions[0]);
  assert.equal(execution.workerCount, 4);
  assert.equal(execution.projectName, 'A');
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
  const cacheDir = await resolveProjectScreenplayRoot(root);
  const started = JSON.parse(
    await readFile(screenplayStoragePaths(cacheDir).imageGenerationStarted, 'utf8')
  );
  assert.equal(Number.isFinite(Date.parse(started.startedAt)), true);
  assert.deepEqual({ ...started, startedAt: '<timestamp>' }, {
    version: 1,
    kind: 'image-generation-started',
    startedAt: '<timestamp>',
    lane: 'generation',
    backend: 'builtin'
  });
  const rehydrated = await port.rehydrateClaim({ execution, claimFence });
  assert.equal(rehydrated.queueItemKey, 'asset-a');
  const replacementFence = { ...claimFence, claimId: 'claim-b', nonce: 'nonce-b', fenceEpoch: 1 };
  const directedRetry = await port.activateDirectedRetry({
    execution,
    queueItemKey: 'asset-a',
    previousClaimFence: claimFence,
    claimFence: replacementFence
  });
  assert.equal(directedRetry.queueItemKey, 'asset-a');
  assert.deepEqual(calls.find(([kind]) => kind === 'directed-retry')[1], {
    root,
    executionId,
    slot: 1,
    queueItemKey: 'asset-a',
    previousClaimFence: claimFence,
    claimFence: replacementFence
  });
  assert.equal(calls.filter(([kind]) => kind === 'claim').length, 1);
  assert.equal(calls.filter(([kind]) => kind === 'rehydrate').length, 1);
  assert.equal(
    Object.hasOwn(calls.find(([kind]) => kind === 'claim')[1],
      ['account', 'Scheduler', 'Managed'].join('')),
    false
  );
  const publicationAuthority = Object.freeze({
    accountIdentityHash: 'b'.repeat(64),
    runtimeGeneration: RUNTIME
  });
  const withProjectIntegrityClear = async (operation) => {
    originalGateCalls += 1;
    return operation(publicationAuthority);
  };
  const verifyFenceInTransaction = async (authority) => {
    observedVerifyAuthority = authority;
    return true;
  };
  await port.settleCompleted({
    execution,
    slot: 1,
    claimFence,
    generatedPath: path.join(root, 'generated.png'),
    pngSha256: 'c'.repeat(64),
    generatedImageRoot: path.join(root, 'generated-images'),
    sessionRoots: [path.join(root, 'sessions')],
    withProjectIntegrityClear,
    verifyFenceInTransaction
  });
  await port.settleFailed({ execution, slot: 1, claimFence, errorCode: 'provider-rate-limit' });
  const renewedExecution = await port.renewExecution({ execution });
  await port.finishExecution({ execution: renewedExecution });
  assert.deepEqual(calls.find(([kind]) => kind === 'complete')[1].claimFence, claimFence);
  assert.equal(typeof calls.find(([kind]) => kind === 'complete')[1]
    .withProjectIntegrityClear, 'function');
  assert.notEqual(
    calls.find(([kind]) => kind === 'complete')[1].withProjectIntegrityClear,
    withProjectIntegrityClear
  );
  assert.equal(originalGateCalls, 1);
  assert.equal(observedPublicationAuthority, publicationAuthority);
  assert.equal(observedVerifyAuthority, publicationAuthority);
  assert.equal(
    calls.find(([kind]) => kind === 'complete')[1].verifyFenceInTransaction,
    verifyFenceInTransaction
  );
  assert.equal(
    calls.find(([kind]) => kind === 'complete')[1].expectedPngSha256,
    'c'.repeat(64)
  );
  assert.equal(calls.find(([kind]) => kind === 'fail')[1].errorCode, 'PROVIDER_RATE_LIMIT');
  assert.equal(calls.find(([kind]) => kind === 'renew')[1], execution.executionLease);
  assert.deepEqual(calls.find(([kind]) => kind === 'release')[1], renewedExecution.executionLease);
});

test('generation lane preparation resolves idempotent and uncertain rollback outcomes', async (context) => {
  const executionId = 'execution-0123456789abcdef0123456789abcdef';
  const lease = {
    projectId: 'project-a',
    executionId,
    owner: 'builtin-imagegen',
    token: 'lease-token-conflict'
  };
  for (const rollback of [
    { name: 'released', result: true },
    { name: 'already absent', result: false },
    { name: 'outcome unknown', error: new Error('release cleanup failed') }
  ]) {
    await context.test(rollback.name, async () => {
      const released = [];
      const port = createGenerationImagegenLanePort({
        builtinGenerationSupervisor: {
          listPendingActions: async () => [],
          prepareManagedDispatch: async () => ({
            lane: 'generation',
            projectId: 'project-a',
            projectRoot: 'D:\\projects\\project-a',
            projectRootIdentity: 'stale-root-identity',
            executionId,
            executionLease: lease,
            workerCount: 1
          })
        },
        resolveProjectRecord: async () => ({
          rootPath: 'D:\\projects\\project-a',
          identity: 'current-root-identity',
          metadata: { projectId: 'project-a' }
        }),
        resolveProjectStateRoot: async () => 'D:\\projects\\project-a\\state',
        releaseProjectExecution: async (observed) => {
          released.push(observed);
          if (rollback.error) throw rollback.error;
          return rollback.result;
        },
        renewProjectExecution: async () => { throw new Error('must not renew'); },
        testOnlyWorkerAdapter: {
          claimNext: async () => { throw new Error('must not claim'); },
          rehydrateClaim: async () => { throw new Error('must not rehydrate'); },
          settleCompleted: async () => { throw new Error('must not complete'); },
          settleFailed: async () => { throw new Error('must not fail'); },
          settleIsolated: async () => { throw new Error('must not isolate'); }
        }
      });

      let observed;
      await assert.rejects(
        port.beginExecution({ projectId: 'project-a', runId: 'run-a' }),
        (error) => {
          observed = error;
          return /crossed the resolved project-root fence/u.test(error.message);
        }
      );
      assert.deepEqual(released, [lease]);
      assert.equal(Boolean(observed.protectedRecovery), Boolean(rollback.error));
      assert.equal(observed.executionReleaseError, rollback.error);
    });
  }
});

test('normal and recovery lane adapters preserve the final project gate and authority fence', async () => {
  const publicationAuthority = Object.freeze({
    accountIdentityHash: 'b'.repeat(64),
    runtimeGeneration: RUNTIME
  });
  const transactionToken = Object.freeze({ committed: true });
  const cases = [
    {
      lane: 'generation',
      execution: {
        projectId: 'project-a',
        projectRoot: 'D:\\projects\\project-a',
        projectRootIdentity: 'root-identity-a',
        executionId: 'execution-0123456789abcdef0123456789abcdef',
        workerCount: 1
      }
    },
    {
      lane: 'gallery-revision',
      execution: {
        projectId: 'project-a',
        projectRoot: 'D:\\projects\\project-a',
        projectRootIdentity: 'root-identity-a',
        executionId: 'execution-0123456789abcdef0123456789abcdef',
        batchId: 'rev-batch-0123456789abcdef0123456789abcdef',
        concurrency: 3,
        workerCount: 1
      }
    }
  ];
  for (const entry of cases) {
    const claimFence = fence(entry.lane, entry.execution.executionId);
    const fullFence = {
      accountIdentityHash: publicationAuthority.accountIdentityHash,
      projectRootIdentity: entry.execution.projectRootIdentity,
      ...claimFence
    };
    let workerInput = null;
    let observedFence = null;
    let observedAuthority = null;
    let originalGateCalls = 0;
    const worker = {
      claimNext: async () => ({ done: true }),
      rehydrateClaim: async () => ({ done: true }),
      settleCompleted: async (input) => {
        workerInput = input;
        return input.withProjectIntegrityClear(async (authority) => {
          await input.verifyFenceInTransaction(authority);
          return {
            committed: true,
            pngSha256: input.expectedPngSha256,
            recoveryJournalEvidence: {
              stagedPath: input.publicationSourcePath,
              pngSha256: input.expectedPngSha256
            }
          };
        });
      },
      settleFailed: async () => ({ failed: true }),
      settleIsolated: async () => ({ failed: true })
    };
    const common = {
      resolveProjectRecord: async () => ({
        rootPath: entry.execution.projectRoot,
        identity: entry.execution.projectRootIdentity,
        metadata: { projectId: entry.execution.projectId }
      }),
      resolveProjectStateRoot: async () => 'D:\\projects\\project-a\\state',
      testOnlyWorkerAdapter: worker
    };
    const port = entry.lane === 'generation'
      ? createGenerationImagegenLanePort({
          ...common,
          builtinGenerationSupervisor: {
            listPendingActions: async () => [],
            prepareManagedDispatch: async () => entry.execution
          },
          releaseProjectExecution: async () => true,
          renewProjectExecution: async (lease) => lease
        })
      : createGalleryImagegenLanePort({
          ...common,
          lane: entry.lane,
          galleryRevisionSupervisor: {
            listPendingActions: async () => [],
            beginManagedDispatch: async () => ({})
          }
        });
    const withProjectIntegrityClear = (operation) => {
      originalGateCalls += 1;
      return operation(publicationAuthority);
    };
    const promptSha256 = 'a'.repeat(64);
    const sourceImageFingerprint = { byteLength: 1, sha256: 'b'.repeat(64) };
    const referenceFingerprints = [];
    const receipt = {
      threadId: 'thread-recovered',
      turnId: 'turn-recovered',
      itemId: 'item-recovered',
      savedPath: 'D:\\generated\\output.png',
      pngSha256: 'c'.repeat(64),
      promptSha256,
      sourceImageFingerprint,
      referenceFingerprints,
      imageCompletedAt: '2026-08-20T00:00:00.000Z',
      revisedPrompt: 'exact recovered prompt'
    };
    const staged = {
      stagedPath: 'D:\\recovery-staged\\output.png',
      pngSha256: 'c'.repeat(64)
    };
    const evidenceSummary = {
      threadId: receipt.threadId,
      turnId: receipt.turnId,
      itemId: receipt.itemId,
      promptSha256,
      sourceImageFingerprint,
      referenceFingerprints,
      stagedPath: staged.stagedPath,
      pngSha256: staged.pngSha256
    };
    const recoveryInput = {
      execution: entry.execution,
      fullFence,
      assetKey: 'asset-a',
      receipt,
      staged,
      evidenceSummary,
      generatedImageRoot: 'D:\\generated',
      sessionRoots: ['D:\\sessions'],
      withProjectIntegrityClear,
      verifyFenceInTransaction: async (observed, authority) => {
        observedFence = observed;
        observedAuthority = authority;
        return transactionToken;
      }
    };
    await assert.rejects(port.commitRecovered({
      ...recoveryInput,
      evidenceSummary: { ...evidenceSummary, promptSha256: 'f'.repeat(64) }
    }), { reasonCode: 'PROMPT_EVIDENCE_MISMATCH' });
    assert.equal(originalGateCalls, 0);
    const result = await port.commitRecovered(recoveryInput);
    assert.equal(typeof workerInput.withProjectIntegrityClear, 'function');
    assert.notEqual(workerInput.withProjectIntegrityClear, withProjectIntegrityClear);
    assert.equal(originalGateCalls, 1);
    assert.deepEqual(observedFence, fullFence);
    assert.equal(observedAuthority, publicationAuthority);
    assert.equal(result.transactionFenceToken, transactionToken);
    assert.equal(workerInput.generatedPath, 'D:\\generated\\output.png');
    assert.equal(workerInput.publicationSourcePath, 'D:\\recovery-staged\\output.png');
    assert.equal(workerInput.expectedPngSha256, 'c'.repeat(64));
    assert.equal(workerInput.recoveryExpectedPromptSha256, promptSha256);
    assert.equal(workerInput.recoveryPromptEvidence.claimId, 'asset-a');
    assert.equal(result.pngSha256, 'c'.repeat(64));
  }
});

test('generation finalization reconciles committed renewals and releases with unknown outcomes', async (context) => {
  const executionId = 'execution-abcdefabcdefabcdefabcdefabcdefab';
  const initialLease = {
    projectId: 'project-a',
    executionId,
    owner: 'builtin-imagegen',
    token: 'lease-token-initial'
  };
  const execution = {
    lane: 'generation',
    projectId: 'project-a',
    projectRoot: 'D:\\projects\\project-a',
    projectRootIdentity: 'root-identity-a',
    projectStateRoot: 'D:\\projects\\project-a\\state',
    executionId,
    executionLease: initialLease,
    workerCount: 1
  };
  const createPort = ({ renewProjectExecution, releaseProjectExecution }) => (
    createGenerationImagegenLanePort({
      builtinGenerationSupervisor: {
        listPendingActions: async () => [],
        prepareManagedDispatch: async () => { throw new Error('must not begin'); }
      },
      resolveProjectRecord: async () => { throw new Error('must not resolve'); },
      resolveProjectStateRoot: async () => { throw new Error('must not resolve state root'); },
      renewProjectExecution,
      releaseProjectExecution,
      testOnlyWorkerAdapter: {
        claimNext: async () => { throw new Error('must not claim'); },
        rehydrateClaim: async () => { throw new Error('must not rehydrate'); },
        settleCompleted: async () => { throw new Error('must not complete'); },
        settleFailed: async () => { throw new Error('must not fail'); },
        settleIsolated: async () => { throw new Error('must not isolate'); }
      }
    })
  );

  await context.test('renewal committed before cleanup failure', async () => {
    let persisted = initialLease;
    let renewals = 0;
    const port = createPort({
      renewProjectExecution: async () => {
        renewals += 1;
        persisted = { ...persisted, token: `lease-token-renewed-${renewals}` };
        if (renewals === 1) throw new Error('renewal cleanup failed');
        return persisted;
      },
      releaseProjectExecution: async (observed) => {
        if (observed.token !== persisted?.token) throw new Error('lease belongs to a newer token');
        persisted = null;
        return true;
      }
    });

    await assert.rejects(
      port.finishExecution({ execution }),
      (error) => /renewal cleanup failed/u.test(error.message)
        && /newer token/u.test(error.releaseError?.message ?? '')
    );
    const result = await port.finishExecution({ execution });
    assert.equal(result.released, true);
    assert.equal(result.alreadyReleased, false);
    assert.equal(persisted, null);
    assert.equal(renewals, 2);
  });

  await context.test('release committed before cleanup failure', async () => {
    let persisted = initialLease;
    let releaseAttempts = 0;
    const port = createPort({
      renewProjectExecution: async () => {
        if (!persisted) throw new Error('execution lease is absent');
        persisted = { ...persisted, token: 'lease-token-final' };
        return persisted;
      },
      releaseProjectExecution: async (observed) => {
        releaseAttempts += 1;
        if (!persisted) return false;
        if (observed.token !== persisted.token) throw new Error('lease token mismatch');
        persisted = null;
        throw new Error('release cleanup failed');
      }
    });

    await assert.rejects(port.finishExecution({ execution }), /release cleanup failed/u);
    const result = await port.finishExecution({ execution });
    assert.equal(result.released, true);
    assert.equal(result.alreadyReleased, true);
    assert.equal(persisted, null);
    assert.equal(releaseAttempts, 2);
  });
});

test('Gallery revision and derivation ports retain distinct canonical lanes over one supervisor', async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-gallery-ports-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  await ensureCurrentProjectLayoutV4(root);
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
      rehydrateClaim: async (input) => {
        calls.push(['rehydrate', lane, input]);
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
      },
      settleIsolated: async () => ({ failed: true })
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
  const cacheDir = await resolveProjectScreenplayRoot(root);
  const startedPath = screenplayStoragePaths(cacheDir).imageGenerationStarted;
  const firstStarted = JSON.parse(await readFile(startedPath, 'utf8'));
  assert.equal(firstStarted.lane, 'gallery-revision');
  assert.equal(firstStarted.backend, 'builtin');
  await derivation.claimNext({ execution: derivationExecution, slot: 1, claimFence: derivationFence });
  assert.deepEqual(JSON.parse(await readFile(startedPath, 'utf8')), firstStarted);
  await revision.rehydrateClaim({ execution: revisionExecution, claimFence: revisionFence });
  await derivation.rehydrateClaim({ execution: derivationExecution, claimFence: derivationFence });
  const claimCalls = calls.filter(([kind]) => kind === 'claim');
  assert.equal(
    Object.hasOwn(claimCalls[0][2], ['account', 'Scheduler', 'Managed'].join('')),
    false
  );
  assert.equal(claimCalls[0][2].claimFence.lane, 'gallery-revision');
  assert.equal(claimCalls[1][2].claimFence.lane, 'gallery-derivation');
  const rehydrateCalls = calls.filter(([kind]) => kind === 'rehydrate');
  assert.equal(rehydrateCalls.length, 2);
  assert.deepEqual(rehydrateCalls.map(([, selectedLane]) => selectedLane), [
    'gallery-revision',
    'gallery-derivation'
  ]);
});
