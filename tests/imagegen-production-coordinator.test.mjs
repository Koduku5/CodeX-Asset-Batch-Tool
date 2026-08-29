import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { openImagegenGlobalScheduler } from '../src/server/imagegen-global-scheduler.mjs';
import { createImagegenProductionCoordinator } from '../src/server/imagegen-production-coordinator.mjs';
import { normalizeClaimResult } from '../src/server/imagegen-production-coordinator-contracts.mjs';
import { createImagegenProductionGrantController } from '../src/server/imagegen-production-grant-controller.mjs';

const ACCOUNT = 'a'.repeat(64);
const RUNTIME = 'b'.repeat(32);
const PNG_SHA = 'c'.repeat(64);

test('production claim contract accepts multiline prompts and rejects unsafe controls', () => {
  const claimFence = {
    projectId: 'project-multiline-prompt',
    lane: 'generation',
    executionId: 'execution-multiline-prompt',
    slot: 1,
    claimId: 'claim-multiline-prompt',
    nonce: 'nonce-multiline-prompt',
    fenceEpoch: 1,
    runtimeGeneration: RUNTIME
  };
  const prompt = 'Use case: stylized-concept\nPrimary request:\t绘制角色设定图';
  const normalized = normalizeClaimResult({
    done: false,
    claimFence,
    queueItemKey: '角色:CHAR-001-EP1',
    imagegenRequest: { prompt, referenced_image_paths: [] }
  }, claimFence);
  assert.equal(normalized.imagegenRequest.prompt, prompt);
  assert.throws(() => normalizeClaimResult({
    done: false,
    claimFence,
    queueItemKey: '角色:CHAR-001-EP1',
    imagegenRequest: {
      prompt: 'unsafe\u0000prompt',
      referenced_image_paths: []
    }
  }, claimFence), /prompt-safe/u);
});

test('restart rehydrates a persisted scheduler reservation into an exact recovery context', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'imagegen-coordinator-rehydrate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectRoot = path.join(root, 'project-a');
  const projectStateRoot = path.join(projectRoot, 'state');
  const generatedRoot = path.join(root, 'generated-images');
  await Promise.all([
    mkdir(projectStateRoot, { recursive: true }),
    mkdir(generatedRoot, { recursive: true })
  ]);
  const identity = {
    projectId: 'project-a',
    projectRootIdentity: 'project-root-a',
    lane: 'generation',
    executionId: `execution-${'9'.repeat(32)}`,
    slot: 1,
    claimId: 'claim-restart-a',
    nonce: 'nonce-restart-a',
    fenceEpoch: 0,
    runtimeGeneration: RUNTIME,
    threadId: null,
    turnId: null,
    itemId: null
  };
  const scheduler = await openImagegenGlobalScheduler({
    applicationStateRoot: root,
    accountIdentityHash: ACCOUNT,
    initialRuntimeGeneration: RUNTIME
  });
  await scheduler.enqueue(identity);
  const dispatched = await scheduler.dispatch({ runtimeGeneration: RUNTIME });
  assert.equal(dispatched.grants.length, 1);
  const claimFence = Object.fromEntries(Object.entries(identity).filter(([key]) => ![
    'projectRootIdentity', 'threadId', 'turnId', 'itemId'
  ].includes(key)));
  const claim = {
    done: false,
    claimFence,
    queueItemKey: '角色:CHAR-001-EP1',
    imagegenRequest: { prompt: 'restart recovery prompt', referenced_image_paths: [] }
  };
  const noActions = async () => [];
  const basePort = (lane) => ({
    lane,
    listPendingExecutions: noActions,
    beginExecution: async () => { throw new Error('must not begin a new execution'); },
    claimNext: async () => ({ done: true }),
    settleCompleted: async () => {},
    settleFailed: async () => {}
  });
  const generationPort = {
    ...basePort('generation'),
    renewExecution: async ({ execution }) => execution,
    rehydrateExecution: async () => ({
      lane: 'generation',
      projectId: identity.projectId,
      projectRoot,
      projectRootIdentity: identity.projectRootIdentity,
      projectStateRoot,
      executionId: identity.executionId,
      workerCount: 1
    }),
    rehydrateClaim: async () => claim
  };
  const workspace = await createWorkspace(root, []);
  const coordinator = createImagegenProductionCoordinator({
    applicationStateRoot: root,
    codexAppServerManager: createManager([]),
    managedCodexWorkspace: workspace,
    managedCodexThreadStartCoordinator: {},
    lanePorts: [
      generationPort,
      basePort('gallery-revision'),
      basePort('gallery-derivation')
    ],
    runAppServerAttempt: async () => { throw new Error('must not restart ImageGen'); },
    createPinAdapter: () => ({ supported: false }),
    resolveGeneratedImagesRoot: async () => generatedRoot,
    openScheduler: async () => scheduler,
    createJournal: () => ({
      inspect: async () => ({ queueItemKey: claim.queueItemKey })
    }),
    createReceipt: () => ({
      readSnapshot: async () => ({
        projectId: identity.projectId,
        projectRootIdentity: identity.projectRootIdentity,
        lane: identity.lane,
        executionId: identity.executionId,
        slot: identity.slot,
        claimId: identity.claimId,
        nonce: identity.nonce,
        fenceEpoch: identity.fenceEpoch,
        runtimeGeneration: identity.runtimeGeneration
      })
    }),
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {}
  });
  const result = await coordinator.pollOnce();
  assert.notEqual(result.status, 'blocked', JSON.stringify(result));
  const recovered = coordinator.listProjectClaims({ projectId: identity.projectId });
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].fence.claimId, identity.claimId);
  assert.equal(recovered[0].preparationState, 'protected_recovery');
  assert.equal(coordinator.inspect().claims, 1);
});

test('a changed runtime rehydrates old claims without ImageGen and releases them before switching', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'imagegen-coordinator-runtime-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const nextRuntime = 'e'.repeat(32);
  const projectRoot = path.join(root, 'project-runtime-recovery');
  const projectStateRoot = path.join(projectRoot, 'state');
  const generatedRoot = path.join(root, 'generated-images');
  await Promise.all([
    mkdir(projectStateRoot, { recursive: true }),
    mkdir(generatedRoot, { recursive: true })
  ]);
  const identity = {
    projectId: 'project-runtime-recovery',
    projectRootIdentity: 'project-root-runtime-recovery',
    lane: 'generation',
    executionId: `execution-${'5'.repeat(32)}`,
    slot: 1,
    claimId: 'claim-old-runtime',
    nonce: 'nonce-old-runtime',
    fenceEpoch: 0,
    runtimeGeneration: RUNTIME,
    threadId: null,
    turnId: null,
    itemId: null
  };
  const scheduler = await openImagegenGlobalScheduler({
    applicationStateRoot: root,
    accountIdentityHash: ACCOUNT,
    initialRuntimeGeneration: RUNTIME
  });
  await scheduler.enqueue(identity);
  assert.equal((await scheduler.dispatch({ runtimeGeneration: RUNTIME })).grants.length, 1);
  const claimFence = Object.fromEntries(Object.entries(identity).filter(([key]) => ![
    'projectRootIdentity', 'threadId', 'turnId', 'itemId'
  ].includes(key)));
  const claim = {
    done: false,
    claimFence,
    queueItemKey: 'asset-old-runtime',
    imagegenRequest: { prompt: 'must not be regenerated', referenced_image_paths: [] }
  };
  let imagegenCalls = 0;
  let finished = 0;
  const basePort = (lane) => ({
    lane,
    listPendingExecutions: async () => [],
    beginExecution: async () => { throw new Error('must not begin'); },
    claimNext: async () => { throw new Error('must not claim'); },
    settleCompleted: async () => {},
    settleFailed: async () => {}
  });
  const generationPort = {
    ...basePort('generation'),
    rehydrateExecution: async () => ({
      lane: 'generation',
      projectId: identity.projectId,
      projectRoot,
      projectRootIdentity: identity.projectRootIdentity,
      projectStateRoot,
      executionId: identity.executionId,
      workerCount: 1
    }),
    rehydrateClaim: async () => claim,
    renewExecution: async ({ execution }) => execution,
    finishExecution: async () => { finished += 1; }
  };
  const coordinator = createImagegenProductionCoordinator({
    applicationStateRoot: root,
    codexAppServerManager: createManager([], { runtimeGeneration: nextRuntime }),
    managedCodexWorkspace: await createWorkspace(root, []),
    managedCodexThreadStartCoordinator: {},
    lanePorts: [
      generationPort,
      basePort('gallery-revision'),
      basePort('gallery-derivation')
    ],
    runAppServerAttempt: async () => { imagegenCalls += 1; },
    createPinAdapter: () => ({ supported: false }),
    resolveGeneratedImagesRoot: async () => generatedRoot,
    openScheduler: async () => scheduler,
    createJournal: () => ({ inspect: async () => ({ queueItemKey: claim.queueItemKey }) }),
    createReceipt: () => ({ readSnapshot: async () => ({ ...identity }) }),
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {}
  });
  const poll = await coordinator.pollOnce();
  assert.equal(poll.status, 'runtime_recovery_required');
  assert.equal(imagegenCalls, 0);
  assert.equal(coordinator.listProjectClaims({ projectId: identity.projectId }).length, 1);
  await coordinator.releaseRecoveryClaim({
    fullFence: { accountIdentityHash: ACCOUNT, ...claimFence,
      projectRootIdentity: identity.projectRootIdentity },
    state: 'no_trusted_image'
  });
  const settled = await scheduler.inspect();
  assert.equal(settled.runtimeGeneration, nextRuntime);
  assert.equal(settled.pendingRuntimeGeneration, null);
  assert.equal(settled.reservations.length, 0);
  assert.equal(finished, 1);
  assert.equal(imagegenCalls, 0);
});

test('a pending-only old runtime retires its withdrawn local claim after the atomic switch', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'imagegen-pending-runtime-switch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const nextRuntime = '9'.repeat(32);
  const projectRoot = path.join(root, 'project-pending-runtime');
  const projectStateRoot = path.join(projectRoot, 'state');
  const generatedRoot = path.join(root, 'generated');
  await Promise.all([
    mkdir(projectStateRoot, { recursive: true }),
    mkdir(generatedRoot, { recursive: true })
  ]);
  const identity = {
    projectId: 'project-pending-runtime',
    projectRootIdentity: 'project-root-pending-runtime',
    lane: 'generation',
    executionId: `execution-${'2'.repeat(32)}`,
    slot: 1,
    claimId: 'claim-pending-old-runtime',
    nonce: 'nonce-pending-old-runtime',
    fenceEpoch: 0,
    runtimeGeneration: RUNTIME,
    threadId: null,
    turnId: null,
    itemId: null
  };
  const scheduler = await openImagegenGlobalScheduler({
    applicationStateRoot: root,
    accountIdentityHash: ACCOUNT,
    initialRuntimeGeneration: RUNTIME
  });
  await scheduler.enqueue(identity);
  const claimFence = Object.fromEntries(Object.entries(identity).filter(([key]) => ![
    'projectRootIdentity', 'threadId', 'turnId', 'itemId'
  ].includes(key)));
  let isolated = 0;
  let imagegenCalls = 0;
  const generationPort = {
    lane: 'generation',
    listPendingExecutions: async () => [],
    beginExecution: async () => { throw new Error('must not begin'); },
    claimNext: async () => { throw new Error('must not claim'); },
    rehydrateExecution: async () => ({
      lane: 'generation',
      projectId: identity.projectId,
      projectRoot,
      projectRootIdentity: identity.projectRootIdentity,
      projectStateRoot,
      executionId: identity.executionId,
      workerCount: 1
    }),
    rehydrateClaim: async () => ({
      done: false,
      claimFence,
      queueItemKey: 'asset-pending-old-runtime',
      imagegenRequest: { prompt: 'must be retired without ImageGen', referenced_image_paths: [] }
    }),
    settleCompleted: async () => {},
    settleFailed: async () => {},
    settleIsolated: async () => { isolated += 1; },
    renewExecution: async ({ execution }) => execution,
    finishExecution: async () => {}
  };
  const emptyPort = (lane) => ({
    lane,
    listPendingExecutions: async () => [],
    beginExecution: async () => { throw new Error('must not begin'); },
    claimNext: async () => { throw new Error('must not claim'); },
    settleCompleted: async () => {},
    settleFailed: async () => {}
  });
  const coordinator = createImagegenProductionCoordinator({
    applicationStateRoot: root,
    codexAppServerManager: createManager([], { runtimeGeneration: nextRuntime }),
    managedCodexWorkspace: await createWorkspace(root, []),
    managedCodexThreadStartCoordinator: {},
    lanePorts: [
      generationPort,
      emptyPort('gallery-revision'),
      emptyPort('gallery-derivation')
    ],
    runAppServerAttempt: async () => { imagegenCalls += 1; },
    createPinAdapter: () => ({ supported: false }),
    resolveGeneratedImagesRoot: async () => generatedRoot,
    openScheduler: async () => scheduler,
    createJournal: () => ({
      inspect: async () => ({ queueItemKey: 'asset-pending-old-runtime' }),
      retire: async () => {}
    }),
    createReceipt: () => ({
      readSnapshot: async () => ({ ...identity }),
      retire: async () => {}
    }),
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {}
  });
  const result = await coordinator.pollOnce();
  assert.notEqual(result.status, 'blocked', JSON.stringify(result));
  assert.equal(isolated, 1);
  assert.equal(imagegenCalls, 0);
  assert.equal(coordinator.inspect().claims, 0);
  const snapshot = await scheduler.inspect();
  assert.equal(snapshot.runtimeGeneration, nextRuntime);
  assert.equal(snapshot.pendingRuntimeGeneration, null);
  assert.deepEqual(await scheduler.listPendingWithdrawals(), []);
});

test('an account switch fails closed while the prior account still owns a durable claim', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'imagegen-account-switch-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const priorAccount = 'f'.repeat(64);
  const scheduler = await openImagegenGlobalScheduler({
    applicationStateRoot: root,
    accountIdentityHash: priorAccount,
    initialRuntimeGeneration: RUNTIME
  });
  await scheduler.enqueue({
    projectId: 'project-prior-account',
    projectRootIdentity: 'project-root-prior-account',
    lane: 'generation',
    executionId: `execution-${'3'.repeat(32)}`,
    slot: 1,
    claimId: 'claim-prior-account',
    nonce: 'nonce-prior-account',
    fenceEpoch: 0,
    runtimeGeneration: RUNTIME,
    threadId: null,
    turnId: null,
    itemId: null
  });
  let imagegenCalls = 0;
  const emptyPort = (lane) => ({
    lane,
    listPendingExecutions: async () => [],
    beginExecution: async () => { throw new Error('must not begin'); },
    claimNext: async () => { throw new Error('must not claim'); },
    settleCompleted: async () => {},
    settleFailed: async () => {},
    ...(lane === 'generation' ? { renewExecution: async ({ execution }) => execution } : {})
  });
  const coordinator = createImagegenProductionCoordinator({
    applicationStateRoot: root,
    codexAppServerManager: createManager([]),
    managedCodexWorkspace: await createWorkspace(root, []),
    managedCodexThreadStartCoordinator: {},
    lanePorts: [
      emptyPort('generation'),
      emptyPort('gallery-revision'),
      emptyPort('gallery-derivation')
    ],
    runAppServerAttempt: async () => { imagegenCalls += 1; },
    createPinAdapter: () => ({ supported: false }),
    resolveGeneratedImagesRoot: async () => path.join(root, 'generated'),
    createJournal: () => { throw new Error('must not create journal'); },
    createReceipt: () => { throw new Error('must not create receipt'); },
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {}
  });
  const result = await coordinator.pollOnce();
  assert.equal(result.status, 'blocked');
  assert.equal(result.error.code, 'IMAGEGEN_ACCOUNT_SWITCH_RECOVERY_REQUIRED');
  assert.equal(result.error.protectedRecovery, true);
  assert.equal(imagegenCalls, 0);
  assert.equal((await scheduler.inspect()).queues[0].pending.length, 1);
});

const waitFor = async (predicate, timeoutMs = 5_000) => {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('timed out waiting for coordinator');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

test('live settlement rechecks the durable project gate inside the final transaction', async () => {
  const fence = {
    projectId: 'project-gated',
    lane: 'generation',
    executionId: `execution-${'8'.repeat(32)}`,
    slot: 1,
    claimId: 'claim-gated',
    nonce: 'nonce-gated',
    fenceEpoch: 0,
    runtimeGeneration: RUNTIME
  };
  const identity = {
    ...fence,
    projectRootIdentity: 'project-root-gated',
    threadId: null,
    turnId: null,
    itemId: null
  };
  const errors = [];
  let businessCommitAttempted = false;
  const record = {
    fence,
    identity,
    execution: { projectId: fence.projectId, projectName: 'Gated project' },
    claim: { queueItemKey: 'asset-gated' },
    staged: { input: [] },
    generatedImagesRoot: 'C:\\generated',
    sessionRoots: ['C:\\sessions'],
    authorities: {
      identity: { ...fence, projectRootIdentity: identity.projectRootIdentity },
      journal: { advanceStable: async () => {} },
      receipt: { readSnapshot: async () => { throw new Error('unused'); } }
    },
    port: {
      settleCompleted: async ({ verifyFenceInTransaction }) => {
        await verifyFenceInTransaction();
        businessCommitAttempted = true;
      }
    }
  };
  const controller = createImagegenProductionGrantController({
    manager: {
      withAccountScopedClientAdmission: async (operation) => operation({}, {
        accountIdentityHash: ACCOUNT,
        runtimeGeneration: RUNTIME,
        cliVersion: '0.150.0-alpha.8',
        cliSha256: 'd'.repeat(64)
      })
    },
    workspaceRoot: 'C:\\managed',
    managedCodexThreadStartCoordinator: {},
    runAppServerAttempt: async () => ({
      threadId: 'thread-gated',
      turnId: 'turn-gated',
      itemId: 'item-gated',
      evidence: { savedPath: 'C:\\generated\\gated.png' },
      receipt: {
        state: 'image_recorded',
        savedPath: 'C:\\generated\\gated.png',
        pngSha256: PNG_SHA
      }
    }),
    createPinAdapter: () => ({ supported: false }),
    readTrustedTerminalOutcome: () => null,
    readNow: () => new Date('2026-08-29T00:00:00.000Z'),
    isClosed: () => false,
    setLastError: (error) => errors.push(error),
    setLastWarning: () => {},
    findClaim: () => record,
    listClaims: () => [record],
    removeClaim: () => {},
    finishExecutionSlot: async () => {},
    claimNext: async () => {},
    shouldClaimNext: () => true,
    verifyProjectGateInTransaction: async () => {
      const error = new Error('project gate became active');
      error.code = 'PROJECT_INTEGRITY_GATE_ACTIVE';
      throw error;
    }
  });
  controller.routeGrants([{
    reservationToken: 'reservation-gated',
    identity
  }], {
    settleReservation: async () => { throw new Error('must not release as success'); }
  }, {
    accountIdentityHash: ACCOUNT,
    runtimeGeneration: RUNTIME
  });
  await waitFor(() => errors.length === 1);
  assert.equal(errors[0].code, 'PROJECT_INTEGRITY_GATE_ACTIVE');
  assert.equal(record.preparationState, 'protected_recovery');
  assert.equal(businessCommitAttempted, false);
});

test('a terminal claim drains its execution slot while project claiming is paused', async () => {
  const fence = {
    projectId: 'project-paused-drain',
    lane: 'generation',
    executionId: `execution-${'6'.repeat(32)}`,
    slot: 1,
    claimId: 'claim-paused-drain',
    nonce: 'nonce-paused-drain',
    fenceEpoch: 0,
    runtimeGeneration: RUNTIME
  };
  const identity = {
    ...fence,
    projectRootIdentity: 'project-root-paused-drain',
    threadId: null,
    turnId: null,
    itemId: null
  };
  const record = {
    port: {
      settleCompleted: async ({ verifyFenceInTransaction }) => {
        await verifyFenceInTransaction();
        return { committed: true };
      }
    },
    execution: {
      projectId: fence.projectId,
      projectName: 'Paused drain',
      executionId: fence.executionId
    },
    executionKey: 'generation\0paused-drain',
    fence,
    identity,
    claim: { queueItemKey: 'asset-paused-drain' },
    staged: { input: [] },
    generatedImagesRoot: 'C:\\generated-images',
    sessionRoots: ['C:\\sessions'],
    authorities: {
      identity,
      journal: { advanceStable: async () => {} },
      receipt: { readSnapshot: async () => { throw new Error('attempt supplies receipt'); } }
    },
    preparationState: 'scheduler_queued'
  };
  let removed = false;
  let drained = 0;
  let claimNextCalls = 0;
  const controllerErrors = [];
  let paused = false;
  let releaseAttempt;
  let markAttemptStarted;
  const attemptStarted = new Promise((resolve) => { markAttemptStarted = resolve; });
  const attemptRelease = new Promise((resolve) => { releaseAttempt = resolve; });
  const controller = createImagegenProductionGrantController({
    manager: {
      withAccountScopedClientAdmission: async (operation) => operation({}, {
        accountIdentityHash: ACCOUNT,
        runtimeGeneration: RUNTIME,
        cliVersion: '0.150.0-alpha.8',
        cliSha256: 'd'.repeat(64)
      })
    },
    workspaceRoot: 'C:\\managed-workspace',
    managedCodexThreadStartCoordinator: {},
    runAppServerAttempt: async ({ onTurnBound, onImageStarted }) => {
      markAttemptStarted();
      await attemptRelease;
      await onTurnBound({ threadId: 'thread-paused-drain', turnId: 'turn-paused-drain' });
      await onImageStarted({
        threadId: 'thread-paused-drain',
        turnId: 'turn-paused-drain',
        itemId: 'item-paused-drain'
      });
      return {
        threadId: 'thread-paused-drain',
        turnId: 'turn-paused-drain',
        itemId: 'item-paused-drain',
        evidence: { savedPath: 'C:\\generated-images\\paused-drain.png' },
        receipt: {
          state: 'image_recorded',
          savedPath: 'C:\\generated-images\\paused-drain.png',
          pngSha256: PNG_SHA
        },
        finalize: async () => ({ cleanupComplete: true, cleanupErrors: [] })
      };
    },
    createPinAdapter: () => ({ supported: false }),
    readTrustedTerminalOutcome: () => null,
    readNow: () => new Date('2026-08-29T00:00:00.000Z'),
    isClosed: () => false,
    setLastError: (error) => { controllerErrors.push(error); },
    setLastWarning: () => {},
    findClaim: () => record,
    listClaims: () => removed ? [] : [record],
    removeClaim: () => { removed = true; },
    finishExecutionSlot: async () => { drained += 1; },
    claimNext: async () => { claimNextCalls += 1; },
    shouldClaimNext: () => !paused,
    verifyProjectGateInTransaction: async () => true
  });
  const scheduler = {
    bindTurnIdentity: async ({ turnIdentity }) => ({
      reservation: { identity: { ...identity, ...turnIdentity } }
    }),
    bindImageIdentity: async ({ turnBoundIdentity, itemIdentity }) => ({
      reservation: { identity: { ...turnBoundIdentity, ...itemIdentity } }
    }),
    settleReservation: async () => ({ grants: [] }),
    dispatch: async () => ({ grants: [] })
  };
  controller.routeGrants([{
    reservationToken: 'reservation-paused-drain',
    identity
  }], scheduler, { accountIdentityHash: ACCOUNT, runtimeGeneration: RUNTIME });
  await attemptStarted;
  paused = true;
  releaseAttempt();
  await waitFor(() => controller.snapshot().activeGrants === 0);
  assert.deepEqual(controllerErrors, []);
  assert.equal(removed, true);
  assert.equal(claimNextCalls, 0);
  assert.equal(drained, 1);
});

test('closed terminal release failure retains the scheduler reservation as restart authority', async () => {
  const fence = {
    projectId: 'project-closed-finish-recovery',
    lane: 'generation',
    executionId: `execution-${'1'.repeat(32)}`,
    slot: 1,
    claimId: 'claim-closed-finish-recovery',
    nonce: 'nonce-closed-finish-recovery',
    fenceEpoch: 0,
    runtimeGeneration: RUNTIME
  };
  const identity = {
    ...fence,
    projectRootIdentity: 'project-root-closed-finish-recovery',
    threadId: null,
    turnId: null,
    itemId: null
  };
  const record = {
    port: {
      settleCompleted: async () => ({ committed: true })
    },
    execution: {
      projectId: fence.projectId,
      projectName: 'Closed finish recovery',
      executionId: fence.executionId
    },
    executionKey: 'generation\0closed-finish-recovery',
    fence,
    identity,
    claim: { queueItemKey: 'asset-closed-finish-recovery' },
    staged: { input: [] },
    generatedImagesRoot: 'C:\\generated-images',
    sessionRoots: ['C:\\sessions'],
    authorities: {
      identity,
      journal: { advanceStable: async () => {} },
      receipt: { readSnapshot: async () => { throw new Error('attempt supplies receipt'); } }
    },
    preparationState: 'scheduler_queued'
  };
  let closed = false;
  let removed = false;
  let schedulerSettlements = 0;
  let finishAttempts = 0;
  let startAttempt;
  let releaseAttempt;
  const attemptStarted = new Promise((resolve) => { startAttempt = resolve; });
  const attemptRelease = new Promise((resolve) => { releaseAttempt = resolve; });
  const errors = [];
  const controller = createImagegenProductionGrantController({
    manager: {
      withAccountScopedClientAdmission: async (operation) => operation({}, {
        accountIdentityHash: ACCOUNT,
        runtimeGeneration: RUNTIME,
        cliVersion: '0.150.0-alpha.8',
        cliSha256: 'd'.repeat(64)
      })
    },
    workspaceRoot: 'C:\\managed-workspace',
    managedCodexThreadStartCoordinator: {},
    runAppServerAttempt: async ({ onTurnBound, onImageStarted }) => {
      startAttempt();
      await attemptRelease;
      await onTurnBound({ threadId: 'thread-closed', turnId: 'turn-closed' });
      await onImageStarted({
        threadId: 'thread-closed',
        turnId: 'turn-closed',
        itemId: 'item-closed'
      });
      return {
        threadId: 'thread-closed',
        turnId: 'turn-closed',
        itemId: 'item-closed',
        evidence: { savedPath: 'C:\\generated-images\\closed.png' },
        receipt: {
          state: 'image_recorded',
          savedPath: 'C:\\generated-images\\closed.png',
          pngSha256: PNG_SHA
        },
        finalize: async () => ({ cleanupComplete: true, cleanupErrors: [] })
      };
    },
    createPinAdapter: () => ({ supported: false }),
    readTrustedTerminalOutcome: () => null,
    readNow: () => new Date('2026-08-29T00:00:00.000Z'),
    isClosed: () => closed,
    setLastError: (error) => { errors.push(error); },
    setLastWarning: () => {},
    findClaim: () => record,
    listClaims: () => removed ? [] : [record],
    removeClaim: () => { removed = true; },
    finishExecutionSlot: async () => {
      finishAttempts += 1;
      throw new Error('transient exact execution release failure');
    },
    claimNext: async () => { throw new Error('must not claim replacement'); },
    shouldClaimNext: () => true,
    verifyProjectGateInTransaction: async () => true
  });
  const scheduler = {
    bindTurnIdentity: async ({ turnIdentity }) => ({
      reservation: { identity: { ...identity, ...turnIdentity } }
    }),
    bindImageIdentity: async ({ turnBoundIdentity, itemIdentity }) => ({
      reservation: { identity: { ...turnBoundIdentity, ...itemIdentity } }
    }),
    settleReservation: async () => {
      schedulerSettlements += 1;
      return { grants: [] };
    },
    dispatch: async () => ({ grants: [] })
  };
  controller.routeGrants([{
    reservationToken: 'reservation-closed-finish-recovery',
    identity
  }], scheduler, { accountIdentityHash: ACCOUNT, runtimeGeneration: RUNTIME });
  await attemptStarted;
  closed = true;
  releaseAttempt();
  await waitFor(() => controller.snapshot().activeGrants === 0);
  assert.equal(finishAttempts, 1);
  assert.equal(schedulerSettlements, 0, 'scheduler authority must remain until slot release succeeds');
  assert.equal(removed, false, 'the exact claim owner must remain recoverable');
  assert.equal(record.preparationState, 'protected_recovery');
  assert.equal(errors.length, 1);
});

test('cancelling durably withdraws and retires a pending local claim before return', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'imagegen-coordinator-cancel-pending-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = await createWorkspace(root, []);
  const generatedRoot = path.join(root, 'generated');
  await mkdir(generatedRoot, { recursive: true });
  const isolated = [];
  let listed = false;
  const generationPort = {
    lane: 'generation',
    listPendingExecutions: async () => {
      if (listed) return [];
      listed = true;
      return [{ projectId: 'project-cancel', actionKey: 'run-cancel' }];
    },
    beginExecution: async () => ({
      lane: 'generation',
      projectId: 'project-cancel',
      projectRoot: path.join(root, 'project-cancel'),
      projectRootIdentity: 'project-root-cancel',
      projectStateRoot: path.join(root, 'project-cancel', 'state'),
      executionId: `execution-${'7'.repeat(32)}`,
      workerCount: 2
    }),
    claimNext: async ({ claimFence, slot }) => ({
      done: false,
      claimFence,
      queueItemKey: `asset-cancel-${slot}`,
      imagegenRequest: { prompt: `cancel pending ${slot}`, referenced_image_paths: [] }
    }),
    settleCompleted: async () => {},
    settleFailed: async () => {},
    settleIsolated: async (input) => { isolated.push(input); },
    renewExecution: async ({ execution }) => execution,
    finishExecution: async () => {}
  };
  const emptyPort = (lane) => ({
    lane,
    listPendingExecutions: async () => [],
    beginExecution: async () => { throw new Error('unused'); },
    claimNext: async () => ({ done: true }),
    settleCompleted: async () => {},
    settleFailed: async () => {}
  });
  let id = 0;
  const coordinator = createImagegenProductionCoordinator({
    applicationStateRoot: root,
    codexAppServerManager: createManager([]),
    managedCodexWorkspace: workspace,
    managedCodexThreadStartCoordinator: {},
    lanePorts: [
      generationPort,
      emptyPort('gallery-revision'),
      emptyPort('gallery-derivation')
    ],
    runAppServerAttempt: async () => new Promise(() => {}),
    createPinAdapter: () => ({ supported: false }),
    resolveGeneratedImagesRoot: async () => generatedRoot,
    openScheduler: (options) => openImagegenGlobalScheduler({
      ...options,
      initialEffectiveTotalCapacity: 1
    }),
    ...createAuthorities([]),
    createClaimId: () => `claim-cancel-${++id}`,
    createNonce: () => `nonce-cancel-${id}`,
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {}
  });
  const first = await coordinator.pollOnce();
  assert.notEqual(first.status, 'blocked', JSON.stringify(first));
  assert.equal(coordinator.listProjectClaims({ projectId: 'project-cancel' }).length, 2);
  const result = await coordinator.setProjectAdmission({
    projectId: 'project-cancel',
    state: 'cancelling',
    operationId: 'cancel-project-pending-0001'
  });
  assert.equal(result.removedPending, 1);
  assert.equal(isolated.length, 1);
  assert.equal(isolated[0].claimFence.claimId, result.removedPendingClaims[0].claimId);
  const remaining = coordinator.listProjectClaims({ projectId: 'project-cancel' });
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].preparationState, 'app_server_running');
  const replay = await coordinator.setProjectAdmission({
    projectId: 'project-cancel',
    state: 'cancelling',
    operationId: 'cancel-project-pending-0001'
  });
  assert.equal(replay.removedPending, 1);
  assert.equal(isolated.length, 1, 'an acknowledged withdrawal must not retire twice');
  assert.equal(coordinator.listProjectClaims({ projectId: 'project-cancel' }).length, 1);
  await coordinator.setProjectAdmission({
    projectId: 'project-cancel',
    state: 'cancelled',
    operationId: 'cancel-project-pending-terminal-0001'
  });
  assert.equal(coordinator.inspect().projectClaimingStates['project-cancel'], 'cancelled');
});

test('a rejected stale generation close restores the coordinator to the scheduler admission', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'imagegen-coordinator-control-fence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const events = [];
  const emptyPort = (lane) => ({
    lane,
    listPendingExecutions: async () => [],
    beginExecution: async () => { throw new Error('unused'); },
    claimNext: async () => ({ done: true }),
    settleCompleted: async () => {},
    settleFailed: async () => {},
    ...(lane === 'generation' ? { renewExecution: async ({ execution }) => execution } : {})
  });
  const coordinator = createImagegenProductionCoordinator({
    applicationStateRoot: root,
    codexAppServerManager: createManager(events),
    managedCodexWorkspace: await createWorkspace(root, events),
    managedCodexThreadStartCoordinator: {},
    lanePorts: [
      emptyPort('generation'),
      emptyPort('gallery-revision'),
      emptyPort('gallery-derivation')
    ],
    runAppServerAttempt: async () => { throw new Error('unused'); },
    createPinAdapter: () => ({ supported: false }),
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {}
  });
  const runId = `builtin-run-${'d'.repeat(32)}`;
  await coordinator.setProjectAdmission({
    projectId: 'project-control-fence',
    state: 'paused',
    operationId: 'control-fence-pause-r1',
    generationControlFence: { runId, revision: 1, desiredState: 'paused' }
  });
  await coordinator.setProjectAdmission({
    projectId: 'project-control-fence',
    state: 'open',
    operationId: 'control-fence-open-r2',
    generationControlFence: { runId, revision: 2, desiredState: 'running' }
  });

  await assert.rejects(
    coordinator.setProjectAdmission({
      projectId: 'project-control-fence',
      state: 'paused',
      operationId: 'control-fence-late-pause-r1',
      generationControlFence: { runId, revision: 1, desiredState: 'paused' }
    }),
    { code: 'GENERATION_CONTROL_FENCE_STALE' }
  );
  assert.equal(
    coordinator.inspect().projectClaimingStates['project-control-fence'],
    undefined
  );

  const cancellationFence = { runId, revision: 3, desiredState: 'cancelled' };
  await coordinator.setProjectAdmission({
    projectId: 'project-control-fence',
    state: 'cancelling',
    operationId: 'control-fence-cancelling-r3',
    generationControlFence: cancellationFence
  });
  await coordinator.setProjectAdmission({
    projectId: 'project-control-fence',
    state: 'cancelled',
    operationId: 'control-fence-cancelled-r3',
    generationControlFence: cancellationFence
  });
  await coordinator.setProjectAdmission({
    projectId: 'project-control-fence',
    state: 'open',
    operationId: 'control-fence-unfenced-reopen'
  });
  await assert.rejects(
    coordinator.setProjectAdmission({
      projectId: 'project-control-fence',
      state: 'cancelled',
      operationId: 'control-fence-late-cancelled-r3',
      generationControlFence: cancellationFence
    }),
    { code: 'GENERATION_CONTROL_FENCE_STALE' }
  );
  assert.equal(
    coordinator.inspect().projectClaimingStates['project-control-fence'],
    undefined
  );

  await coordinator.setProjectAdmission({
    projectId: 'project-control-fence',
    state: 'project_integrity_blocked',
    operationId: 'control-fence-project-integrity-block'
  });
  for (const request of [
    {
      state: 'paused',
      operationId: 'control-fence-pause-while-integrity-blocked',
      generationControlFence: { runId, revision: 4, desiredState: 'paused' }
    },
    {
      state: 'open',
      operationId: 'control-fence-open-while-integrity-blocked',
      generationControlFence: { runId, revision: 4, desiredState: 'running' }
    }
  ]) {
    coordinator.setProjectClaimingState({
      projectId: 'project-control-fence',
      state: 'project_integrity_blocked'
    });
    await assert.rejects(
      coordinator.setProjectAdmission({
        projectId: 'project-control-fence',
        ...request
      }),
      { code: 'PROJECT_INTEGRITY_BLOCKED' }
    );
    assert.equal(
      coordinator.inspect().projectClaimingStates['project-control-fence'],
      'project_integrity_blocked'
    );
  }
});

test('restart acknowledges a withdrawn claim whose local settlement already committed', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'imagegen-withdrawal-replay-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectRoot = path.join(root, 'project-withdrawal-replay');
  const projectStateRoot = path.join(projectRoot, 'state');
  const generatedRoot = path.join(root, 'generated');
  await Promise.all([
    mkdir(projectStateRoot, { recursive: true }),
    mkdir(generatedRoot, { recursive: true })
  ]);
  const identity = {
    projectId: 'project-withdrawal-replay',
    projectRootIdentity: 'project-root-withdrawal-replay',
    lane: 'generation',
    executionId: `execution-${'4'.repeat(32)}`,
    slot: 1,
    claimId: 'claim-withdrawal-replay',
    nonce: 'nonce-withdrawal-replay',
    fenceEpoch: 0,
    runtimeGeneration: RUNTIME,
    threadId: null,
    turnId: null,
    itemId: null
  };
  const scheduler = await openImagegenGlobalScheduler({
    applicationStateRoot: root,
    accountIdentityHash: ACCOUNT,
    initialRuntimeGeneration: RUNTIME,
    initialEffectiveTotalCapacity: 1
  });
  await scheduler.enqueue(identity);
  const withdrawal = await scheduler.setProjectAdmission({
    operationId: 'cancel-before-restart-0001',
    projectId: identity.projectId,
    runtimeGeneration: RUNTIME,
    state: 'cancelling'
  });
  assert.equal(withdrawal.removedPending, 1);
  let settleIsolatedCalls = 0;
  let journalRetires = 0;
  let receiptRetires = 0;
  let finished = 0;
  const claimFence = Object.fromEntries(Object.entries(identity).filter(([key]) => ![
    'projectRootIdentity', 'threadId', 'turnId', 'itemId'
  ].includes(key)));
  const generationPort = {
    lane: 'generation',
    listPendingExecutions: async () => [],
    beginExecution: async () => { throw new Error('must not begin'); },
    claimNext: async () => { throw new Error('must not claim'); },
    rehydrateExecution: async () => ({
      lane: 'generation',
      projectId: identity.projectId,
      projectRoot,
      projectRootIdentity: identity.projectRootIdentity,
      projectStateRoot,
      executionId: identity.executionId,
      workerCount: 1
    }),
    rehydrateClaim: async () => ({
      done: true,
      recoveryState: 'terminal',
      queueItemKey: 'asset-withdrawal-replay',
      claimFence
    }),
    settleCompleted: async () => {},
    settleFailed: async () => {},
    settleIsolated: async () => { settleIsolatedCalls += 1; },
    renewExecution: async ({ execution }) => execution,
    finishExecution: async () => { finished += 1; }
  };
  const emptyPort = (lane) => ({
    lane,
    listPendingExecutions: async () => [],
    beginExecution: async () => { throw new Error('must not begin'); },
    claimNext: async () => { throw new Error('must not claim'); },
    settleCompleted: async () => {},
    settleFailed: async () => {},
    ...(lane === 'generation' ? { renewExecution: async ({ execution }) => execution } : {})
  });
  const coordinator = createImagegenProductionCoordinator({
    applicationStateRoot: root,
    codexAppServerManager: createManager([]),
    managedCodexWorkspace: await createWorkspace(root, []),
    managedCodexThreadStartCoordinator: {},
    lanePorts: [
      generationPort,
      emptyPort('gallery-revision'),
      emptyPort('gallery-derivation')
    ],
    runAppServerAttempt: async () => { throw new Error('must not run ImageGen'); },
    createPinAdapter: () => ({ supported: false }),
    resolveGeneratedImagesRoot: async () => generatedRoot,
    openScheduler: async () => scheduler,
    createJournal: () => ({
      inspect: async () => ({ queueItemKey: 'asset-withdrawal-replay' }),
      retire: async () => { journalRetires += 1; }
    }),
    createReceipt: () => ({
      readSnapshot: async () => ({ ...identity }),
      retire: async () => { receiptRetires += 1; }
    }),
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {}
  });
  const result = await coordinator.pollOnce();
  assert.notEqual(result.status, 'blocked', JSON.stringify(result));
  assert.equal(settleIsolatedCalls, 0, 'terminal local settlement must not be repeated');
  assert.equal(journalRetires, 1);
  assert.equal(receiptRetires, 1);
  assert.equal(finished, 1);
  assert.equal(coordinator.inspect().claims, 0);
  assert.deepEqual(await scheduler.listPendingWithdrawals(), []);
});

test('integrity reopen prepares scheduler admission without activating local dispatch', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'imagegen-integrity-reopen-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scheduler = await openImagegenGlobalScheduler({
    applicationStateRoot: root,
    accountIdentityHash: ACCOUNT,
    initialRuntimeGeneration: RUNTIME
  });
  await scheduler.setProjectAdmission({
    operationId: 'integrity-block-before-reopen',
    projectId: 'project-integrity-reopen',
    runtimeGeneration: RUNTIME,
    state: 'project_integrity_blocked'
  });
  const emptyPort = (lane) => ({
    lane,
    listPendingExecutions: async () => [],
    beginExecution: async () => { throw new Error('must not begin'); },
    claimNext: async () => { throw new Error('must not claim'); },
    settleCompleted: async () => {},
    settleFailed: async () => {},
    ...(lane === 'generation' ? { renewExecution: async ({ execution }) => execution } : {})
  });
  const coordinator = createImagegenProductionCoordinator({
    applicationStateRoot: root,
    codexAppServerManager: createManager([]),
    managedCodexWorkspace: await createWorkspace(root, []),
    managedCodexThreadStartCoordinator: {},
    lanePorts: [
      emptyPort('generation'),
      emptyPort('gallery-revision'),
      emptyPort('gallery-derivation')
    ],
    runAppServerAttempt: async () => { throw new Error('must not run ImageGen'); },
    createPinAdapter: () => ({ supported: false }),
    resolveGeneratedImagesRoot: async () => path.join(root, 'generated'),
    openScheduler: async () => scheduler,
    createJournal: () => { throw new Error('must not create journal'); },
    createReceipt: () => { throw new Error('must not create receipt'); },
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {}
  });
  coordinator.setProjectClaimingState({
    projectId: 'project-integrity-reopen',
    state: 'project_integrity_blocked'
  });
  await coordinator.setProjectAdmission({
    projectId: 'project-integrity-reopen',
    state: 'open',
    operationId: 'integrity-prepare-reopen',
    deferActivation: true
  });
  assert.equal(
    coordinator.inspect().projectClaimingStates['project-integrity-reopen'],
    'project_integrity_blocked'
  );
  assert.equal(
    (await scheduler.inspect()).projectAdmissions.some(
      ({ projectId }) => projectId === 'project-integrity-reopen'
    ),
    false,
    'scheduler default-open admission is prepared while local dispatch stays blocked'
  );
  await coordinator.setProjectAdmission({
    projectId: 'project-integrity-reopen',
    state: 'open',
    operationId: 'integrity-activate-reopen'
  });
  assert.equal(
    coordinator.inspect().projectClaimingStates['project-integrity-reopen'],
    undefined
  );
});

const createManager = (events, identityOverrides = {}) => ({
  withAccountScopedClientAdmission: async (operation) => {
    events.push('manager/admit');
    return operation({ threadPinning: { supported: true } }, {
      accountIdentityHash: ACCOUNT,
      runtimeGeneration: RUNTIME,
      cliVersion: '0.150.0-alpha.8',
      cliSha256: 'd'.repeat(64),
      codexHome: 'C:\\CodexHome',
      ...identityOverrides
    });
  }
});

const createWorkspace = async (root, events) => {
  const workspaceRoot = path.join(root, 'managed-workspace');
  await mkdir(workspaceRoot, { recursive: true });
  return {
    workspaceRoot,
    prepare: async () => { events.push('workspace/prepare'); },
    prepareClaimStaging: async ({ projectId, lane, executionId, claimId }) => {
      const stagingPath = path.join(workspaceRoot, projectId, lane, executionId, claimId);
      await mkdir(stagingPath, { recursive: true });
      return { stagingPath };
    },
    copyInput: async () => { throw new Error('test claims have no image inputs'); }
  };
};

const createAuthorities = (events) => ({
  createJournal: () => ({
    initializeClaim: async ({ fence }) => { events.push(`journal/init:${fence.claimId}`); },
    advanceStable: async (fence, state) => { events.push(`journal/${state}:${fence.claimId}`); },
    applyOverlay: async (fence, state) => { events.push(`journal/${state}:${fence.claimId}`); },
    retire: async (fence) => { events.push(`journal/retired:${fence.claimId}`); }
  }),
  createReceipt: () => ({
    initializeClaim: async ({ identity }) => { events.push(`receipt/init:${identity.claimId}`); },
    readSnapshot: async () => { throw new Error('attempt returns its exact receipt snapshot'); },
    retire: async ({ identity }) => { events.push(`receipt/retired:${identity.claimId}`); }
  })
});

const makeLanePort = ({
  lane,
  root,
  events,
  fenceLog,
  settled,
  projects,
  claimsPerSlot = 2,
  allowProviderFailure = false
}) => {
  const actionDone = new Set();
  const claimed = new Map();
  return {
    lane,
    listPendingExecutions: async () => projects
      .filter((projectId) => !actionDone.has(projectId))
      .map((projectId) => ({ actionKey: projectId, projectId })),
    beginExecution: async ({ projectId }) => {
      actionDone.add(projectId);
      events.push(`begin:${projectId}:${lane}`);
      return {
        lane,
        projectId,
        projectRoot: path.join(root, 'projects', projectId),
        projectRootIdentity: `identity:${projectId}`,
        projectStateRoot: path.join(root, 'projects', projectId, 'state', lane),
        executionId: `execution-${projectId}-${lane}`,
        workerCount: 1
      };
    },
    claimNext: async ({ execution, slot, claimFence }) => {
      const localKey = `${execution.projectId}:${lane}:${slot}`;
      const claimIndex = (claimed.get(localKey) ?? 0) + 1;
      if (claimIndex > claimsPerSlot) return { done: true };
      claimed.set(localKey, claimIndex);
      fenceLog.push(claimFence);
      events.push(`claim:${execution.projectId}:${lane}:${claimFence.claimId}`);
      return {
        done: false,
        claimFence,
        queueItemKey: `asset:${execution.projectId}:${lane}:${claimIndex}`,
        imagegenRequest: {
          prompt: `draw ${execution.projectId} ${lane} ${claimIndex}`,
          referenced_image_paths: []
        }
      };
    },
    settleCompleted: async ({ execution, claimFence, generatedPath, pngSha256 }) => {
      assert.equal(claimFence.projectId, execution.projectId);
      assert.equal(claimFence.lane, lane);
      assert.equal(pngSha256, PNG_SHA);
      assert.match(generatedPath, /generated-[^.]+\.png$/u);
      settled.push(`${execution.projectId}:${lane}`);
      events.push(`settled:${execution.projectId}:${lane}:${claimFence.claimId}`);
      return { committed: true, projectId: execution.projectId, lane };
    },
    settleFailed: async ({ execution, claimFence, errorCode }) => {
      if (!allowProviderFailure) throw new Error('unexpected failure settlement');
      assert.equal(errorCode, 'PROVIDER_RATE_LIMIT');
      events.push(`failed:${execution.projectId}:${lane}:${claimFence.claimId}`);
      return { failed: true };
    },
    ...(lane === 'generation' ? {
      renewExecution: async ({ execution }) => execution
    } : {}),
    finishExecution: async ({ execution }) => {
      events.push(`finish:${execution.projectId}:${lane}`);
    }
  };
};

test('all three production lanes share one scheduler and every next claim re-enters it', async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-imagegen-production-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const events = [];
  const fenceLog = [];
  const settled = [];
  const workspace = await createWorkspace(root, events);
  const projects = ['project-a', 'project-b'];
  for (const projectId of projects) {
    await mkdir(path.join(root, 'projects', projectId), { recursive: true });
  }
  let identityCounter = 0;
  let enqueueCount = 0;
  let dispatchCount = 0;
  let schedulerUnderTest = null;
  const openScheduler = async (options) => {
    const scheduler = await openImagegenGlobalScheduler(options);
    schedulerUnderTest = scheduler;
    return Object.freeze({
      enqueue: async (identity) => {
        enqueueCount += 1;
        return scheduler.enqueue(identity);
      },
      dispatch: async (input) => {
        dispatchCount += 1;
        return scheduler.dispatch(input);
      },
      bindTurnIdentity: scheduler.bindTurnIdentity,
      bindImageIdentity: scheduler.bindImageIdentity,
      bindInvocationIdentity: scheduler.bindInvocationIdentity,
      abortUnboundReservation: scheduler.abortUnboundReservation,
      closeTurnWithoutImage: scheduler.closeTurnWithoutImage,
      release: scheduler.release,
      ...(typeof scheduler.settleReservation === 'function'
        ? { settleReservation: scheduler.settleReservation }
        : {}),
      setProjectAdmission: scheduler.setProjectAdmission,
      setEffectiveTotalCapacity: scheduler.setEffectiveTotalCapacity,
      switchRuntimeGeneration: scheduler.switchRuntimeGeneration,
      acknowledgeWithdrawal: scheduler.acknowledgeWithdrawal,
      listPendingWithdrawals: scheduler.listPendingWithdrawals,
      inspect: scheduler.inspect
    });
  };
  const generatedRoot = path.join(root, 'generated-images');
  await mkdir(generatedRoot, { recursive: true });
  let activeAttempts = 0;
  let maximumActiveAttempts = 0;
  const capacityAtAttemptStart = [];
  const activeThreadNames = [];
  const terminalThreadNames = [];
  const runAppServerAttempt = async ({
    claimIdentity,
    activeName,
    onTurnBound,
    onImageStarted
  }) => {
    activeThreadNames.push(activeName);
    activeAttempts += 1;
    maximumActiveAttempts = Math.max(maximumActiveAttempts, activeAttempts);
    const schedulerSnapshot = await schedulerUnderTest.inspect();
    capacityAtAttemptStart.push(schedulerSnapshot.effectiveTotalCapacity);
    assert.equal(
      activeAttempts <= schedulerSnapshot.effectiveTotalCapacity,
      true,
      'active attempts must never exceed the scheduler capacity at admission'
    );
    const threadId = `thread-${claimIdentity.claimId}`;
    const turnId = `turn-${claimIdentity.claimId}`;
    const itemId = `item-${claimIdentity.claimId}`;
    const savedPath = path.join(generatedRoot, `generated-${claimIdentity.claimId}.png`);
    events.push(`attempt/start:${claimIdentity.claimId}`);
    await onTurnBound({ threadId, turnId });
    await onImageStarted({ threadId, turnId, itemId });
    await new Promise((resolve) => setTimeout(resolve, 5));
    activeAttempts -= 1;
    return {
      threadId,
      turnId,
      itemId,
      evidence: { savedPath },
      pinWarning: {
        stage: 'pin_thread',
        code: 'APP_SERVER_METHOD_NOT_FOUND',
        message: 'pin is unavailable'
      },
      receipt: {
        state: 'image_recorded',
        savedPath,
        pngSha256: PNG_SHA
      },
      finalize: async ({ businessCommitted, capacityReleased, terminalName }) => {
        assert.equal(businessCommitted, true);
        assert.equal(capacityReleased, true);
        terminalThreadNames.push(terminalName);
        events.push(`thread/finalize:${claimIdentity.claimId}`);
        return {
          cleanupComplete: true,
          cleanupErrors: [],
          pinWarnings: [{
            stage: 'unpin',
            code: 'APP_SERVER_METHOD_NOT_FOUND',
            message: 'unpin is unavailable'
          }]
        };
      }
    };
  };
  const lanePorts = ['generation', 'gallery-revision', 'gallery-derivation'].map((lane) => (
    makeLanePort({ lane, root, events, fenceLog, settled, projects })
  ));
  const authorities = createAuthorities(events);
  const coordinator = createImagegenProductionCoordinator({
    applicationStateRoot: root,
    codexAppServerManager: createManager(events),
    managedCodexWorkspace: workspace,
    managedCodexThreadStartCoordinator: { kind: 'test-thread-start-coordinator' },
    lanePorts,
    runAppServerAttempt,
    createPinAdapter: () => ({ supported: true, setPinned: async () => {} }),
    resolveGeneratedImagesRoot: async () => generatedRoot,
    openScheduler,
    ...authorities,
    createClaimId: () => `claim-${++identityCounter}`,
    createNonce: () => `nonce-${identityCounter}`,
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {}
  });

  const first = await coordinator.pollOnce();
  assert.notEqual(first.status, 'blocked', JSON.stringify(first));
  try {
    await waitFor(() => settled.length === projects.length * 3 * 2
      && coordinator.inspect().claims === 0
      && coordinator.inspect().activeGrants === 0);
  } catch (error) {
    error.message += `: ${JSON.stringify(coordinator.inspect())}`;
    error.cause = {
      coordinator: coordinator.inspect(),
      events
    };
    throw error;
  }

  assert.equal(enqueueCount, projects.length * 3 * 2);
  assert.equal(settled.length, projects.length * 3 * 2);
  assert.equal(coordinator.inspect().lastError, null);
  assert.equal(coordinator.inspect().lastWarning.code, 'CODEX_MANAGED_THREAD_PIN_WARNING');
  assert.deepEqual(
    coordinator.inspect().lastWarning.pinWarnings.map(({ stage }) => stage),
    ['pin_thread', 'unpin']
  );
  assert.equal(
    dispatchCount,
    1 + settled.length,
    'the initial poll and every terminal claim must explicitly redispatch the account scheduler'
  );
  assert.deepEqual(capacityAtAttemptStart.slice(0, 4), [4, 4, 4, 4]);
  assert.equal(maximumActiveAttempts <= 12, true, 'hard account capacity must cap attempts at twelve');
  assert.deepEqual(new Set(fenceLog.map(({ lane }) => lane)), new Set([
    'generation', 'gallery-revision', 'gallery-derivation'
  ]));
  assert.equal(fenceLog.every(({ claimId, nonce }) => claimId !== nonce), true);
  assert.equal(new Set(fenceLog.map(({ claimId }) => claimId)).size, projects.length * 3 * 2);
  assert.equal(fenceLog.every(({ runtimeGeneration }) => runtimeGeneration === RUNTIME), true);
  assert.equal(activeThreadNames.length, settled.length);
  assert.equal(
    activeThreadNames.every((name) => name.startsWith('【请勿操作】') && name.endsWith('｜运行中')),
    true
  );
  assert.equal(
    terminalThreadNames.every((name) => name.startsWith('【已完成】')),
    true
  );
  assert.equal(fenceLog.every(({ slot }) => slot === 1), true);
  assert.equal(coordinator.inspect().executions, 0);
  assert.deepEqual(coordinator.inspect().accounts, [ACCOUNT]);
  assert.equal(events.filter((entry) => entry.startsWith('thread/finalize:')).length, 12);
  await coordinator.shutdown();
});

test('shutdown quiesces active grants and leaves replacement capacity recovery-owned', async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-imagegen-production-shutdown-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const events = [];
  const fenceLog = [];
  const settled = [];
  const workspace = await createWorkspace(root, events);
  const projects = ['project-a', 'project-b'];
  for (const projectId of projects) {
    await mkdir(path.join(root, 'projects', projectId), { recursive: true });
  }
  const generatedRoot = path.join(root, 'generated-images');
  await mkdir(generatedRoot, { recursive: true });

  let schedulerUnderTest = null;
  const openScheduler = async (options) => {
    schedulerUnderTest = await openImagegenGlobalScheduler({
      ...options,
      initialEffectiveTotalCapacity: 1
    });
    return schedulerUnderTest;
  };
  const attemptStarted = Promise.withResolvers();
  const completeAttempt = Promise.withResolvers();
  let attemptCount = 0;
  let startedProjectId = null;
  const runAppServerAttempt = async ({ claimIdentity, onTurnBound, onImageStarted }) => {
    attemptCount += 1;
    startedProjectId = claimIdentity.projectId;
    const threadId = `thread-${claimIdentity.claimId}`;
    const turnId = `turn-${claimIdentity.claimId}`;
    const itemId = `item-${claimIdentity.claimId}`;
    const savedPath = path.join(generatedRoot, `generated-${claimIdentity.claimId}.png`);
    await onTurnBound({ threadId, turnId });
    await onImageStarted({ threadId, turnId, itemId });
    attemptStarted.resolve();
    await completeAttempt.promise;
    return {
      threadId,
      turnId,
      itemId,
      evidence: { savedPath },
      receipt: { state: 'image_recorded', savedPath, pngSha256: PNG_SHA },
      finalize: async () => ({ cleanupComplete: true, cleanupErrors: [] })
    };
  };
  let identityCounter = 0;
  const authorities = createAuthorities(events);
  const coordinator = createImagegenProductionCoordinator({
    applicationStateRoot: root,
    codexAppServerManager: createManager(events),
    managedCodexWorkspace: workspace,
    managedCodexThreadStartCoordinator: { kind: 'test-thread-start-coordinator' },
    lanePorts: [
      makeLanePort({
        lane: 'generation', root, events, fenceLog, settled, projects, claimsPerSlot: 1
      }),
      makeLanePort({
        lane: 'gallery-revision', root, events, fenceLog, settled, projects: [], claimsPerSlot: 1
      }),
      makeLanePort({
        lane: 'gallery-derivation', root, events, fenceLog, settled, projects: [], claimsPerSlot: 1
      })
    ],
    runAppServerAttempt,
    createPinAdapter: () => ({ supported: true, setPinned: async () => {} }),
    resolveGeneratedImagesRoot: async () => generatedRoot,
    openScheduler,
    ...authorities,
    createClaimId: () => `claim-${++identityCounter}`,
    createNonce: () => `nonce-${identityCounter}`,
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {}
  });

  const first = await coordinator.pollOnce();
  assert.notEqual(first.status, 'blocked', JSON.stringify(first));
  await attemptStarted.promise;
  assert.equal(attemptCount, 1);
  assert.equal(coordinator.inspect().activeGrants, 1);
  const beforeShutdown = await schedulerUnderTest.inspect();
  assert.equal(beforeShutdown.effectiveTotalCapacity, 1);
  assert.equal(beforeShutdown.reservations.length, 1);
  assert.equal(beforeShutdown.queues.flatMap(({ pending }) => pending).length, 1);

  await coordinator.shutdown();
  assert.equal(coordinator.inspect().closed, true);
  assert.equal(coordinator.inspect().activeGrants, 1);
  completeAttempt.resolve();
  await waitFor(() => coordinator.inspect().activeGrants === 0);

  const afterShutdown = await schedulerUnderTest.inspect();
  assert.equal(attemptCount, 1, 'a replacement grant must not start after shutdown');
  assert.equal(settled.length, 1, 'the already trusted exact result may finish its commit');
  assert.equal(fenceLog.length, 2, 'shutdown must not claim another queue item');
  assert.equal(afterShutdown.reservations.length, 1);
  assert.equal(afterShutdown.queues.flatMap(({ pending }) => pending).length, 0);
  assert.notEqual(afterShutdown.reservations[0].identity.projectId, startedProjectId);
  assert.equal(afterShutdown.reservations[0].identity.threadId, null);
  assert.equal(afterShutdown.reservations[0].identity.turnId, null);
  assert.equal(afterShutdown.reservations[0].identity.itemId, null);
  assert.equal(afterShutdown.reservations[0].identity.runtimeGeneration, RUNTIME);
  assert.equal(events.filter((entry) => entry.startsWith('journal/init:')).length, 2);
  assert.equal(events.filter((entry) => entry.startsWith('receipt/init:')).length, 2);
  assert.equal(events.filter((entry) => entry.startsWith('failed:')).length, 0);
  assert.equal(
    events.filter((entry) => entry.startsWith(`finish:${startedProjectId}:generation`)).length,
    1,
    'a trusted terminal commit after shutdown must release its exact execution lease'
  );
});

test('a grant waiting for account admission cannot start after shutdown', async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-imagegen-production-admission-shutdown-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const events = [];
  const fenceLog = [];
  const settled = [];
  const workspace = await createWorkspace(root, events);
  await mkdir(path.join(root, 'projects', 'project-a'), { recursive: true });
  const generatedRoot = path.join(root, 'generated-images');
  await mkdir(generatedRoot, { recursive: true });

  const launchAdmissionWaiting = Promise.withResolvers();
  const releaseLaunchAdmission = Promise.withResolvers();
  let admissionCount = 0;
  const manager = {
    withAccountScopedClientAdmission: async (operation) => {
      admissionCount += 1;
      if (admissionCount === 2) {
        launchAdmissionWaiting.resolve();
        await releaseLaunchAdmission.promise;
      }
      return operation({ threadPinning: { supported: true } }, {
        accountIdentityHash: ACCOUNT,
        runtimeGeneration: RUNTIME,
        cliVersion: '0.150.0-alpha.8',
        cliSha256: 'd'.repeat(64),
        codexHome: 'C:\\CodexHome'
      });
    }
  };
  let schedulerUnderTest = null;
  const openScheduler = async (options) => {
    schedulerUnderTest = await openImagegenGlobalScheduler(options);
    return schedulerUnderTest;
  };
  let attemptCount = 0;
  let identityCounter = 0;
  const authorities = createAuthorities(events);
  const coordinator = createImagegenProductionCoordinator({
    applicationStateRoot: root,
    codexAppServerManager: manager,
    managedCodexWorkspace: workspace,
    managedCodexThreadStartCoordinator: { kind: 'test-thread-start-coordinator' },
    lanePorts: [
      makeLanePort({
        lane: 'generation',
        root,
        events,
        fenceLog,
        settled,
        projects: ['project-a'],
        claimsPerSlot: 1
      }),
      makeLanePort({
        lane: 'gallery-revision', root, events, fenceLog, settled, projects: [], claimsPerSlot: 1
      }),
      makeLanePort({
        lane: 'gallery-derivation', root, events, fenceLog, settled, projects: [], claimsPerSlot: 1
      })
    ],
    runAppServerAttempt: async () => { attemptCount += 1; },
    createPinAdapter: () => ({ supported: true, setPinned: async () => {} }),
    resolveGeneratedImagesRoot: async () => generatedRoot,
    openScheduler,
    ...authorities,
    createClaimId: () => `claim-${++identityCounter}`,
    createNonce: () => `nonce-${identityCounter}`,
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {}
  });

  const first = await coordinator.pollOnce();
  assert.notEqual(first.status, 'blocked', JSON.stringify(first));
  await launchAdmissionWaiting.promise;
  assert.equal(coordinator.inspect().activeGrants, 1);
  await coordinator.shutdown();
  releaseLaunchAdmission.resolve();
  await waitFor(() => coordinator.inspect().activeGrants === 0);

  const scheduler = await schedulerUnderTest.inspect();
  assert.equal(attemptCount, 0);
  assert.equal(settled.length, 0);
  assert.equal(fenceLog.length, 1);
  assert.equal(scheduler.reservations.length, 1);
  assert.equal(scheduler.reservations[0].identity.projectId, 'project-a');
  assert.equal(events.filter((entry) => entry.startsWith('journal/init:')).length, 1);
  assert.equal(events.filter((entry) => entry.startsWith('receipt/init:')).length, 1);
});

test('trusted official provider limit atomically halves production capacity and fences old successes', async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-imagegen-production-throttle-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const events = [];
  const fenceLog = [];
  const settled = [];
  const workspace = await createWorkspace(root, events);
  const projects = Array.from({ length: 6 }, (_, index) => `project-${index + 1}`);
  for (const projectId of projects) {
    await mkdir(path.join(root, 'projects', projectId), { recursive: true });
  }
  const generatedRoot = path.join(root, 'generated-images');
  await mkdir(generatedRoot, { recursive: true });
  let identityCounter = 0;
  let dispatchCount = 0;
  let schedulerUnderTest = null;
  const settlementOutcomes = [];
  const openScheduler = async (options) => {
    const scheduler = await openImagegenGlobalScheduler(options);
    schedulerUnderTest = scheduler;
    return Object.freeze({
      enqueue: scheduler.enqueue,
      dispatch: async (input) => {
        dispatchCount += 1;
        return scheduler.dispatch(input);
      },
      bindTurnIdentity: scheduler.bindTurnIdentity,
      bindImageIdentity: scheduler.bindImageIdentity,
      abortUnboundReservation: scheduler.abortUnboundReservation,
      settleReservation: async (input) => {
        settlementOutcomes.push(input.outcome);
        return scheduler.settleReservation(input);
      },
      switchRuntimeGeneration: scheduler.switchRuntimeGeneration,
      inspect: scheduler.inspect
    });
  };
  const trustedFailures = new WeakMap();
  const firstWave = Promise.withResolvers();
  let firstWaveStarted = 0;
  let activeAttempts = 0;
  const admittedCapacities = [];
  const runAppServerAttempt = async ({ claimIdentity, onTurnBound, onImageStarted }) => {
    activeAttempts += 1;
    const threadId = `thread-${claimIdentity.claimId}`;
    const turnId = `turn-${claimIdentity.claimId}`;
    const itemId = `item-${claimIdentity.claimId}`;
    await onTurnBound({ threadId, turnId });
    await onImageStarted({ threadId, turnId, itemId });
    const snapshot = await schedulerUnderTest.inspect();
    admittedCapacities.push(snapshot.effectiveTotalCapacity);
    assert.equal(activeAttempts <= snapshot.effectiveTotalCapacity, true);
    const ordinal = Number.parseInt(claimIdentity.claimId.slice('claim-'.length), 10);
    if (ordinal <= 4) {
      firstWaveStarted += 1;
      if (firstWaveStarted === 4) firstWave.resolve();
      await firstWave.promise;
    }
    const finalize = async () => ({ cleanupComplete: true, cleanupErrors: [] });
    if (ordinal === 1) {
      const error = new Error('official provider usage limit');
      error.finalize = finalize;
      error.disposeTurnObservers = async () => true;
      trustedFailures.set(error, Object.freeze({
        outcome: 'provider_rate_limit',
        officialFailure: Object.freeze({
          type: 'usageLimitExceeded',
          limitId: 'image_generation',
          resetsAt: 1_900_000_000
        }),
        threadId,
        turnId,
        itemId
      }));
      activeAttempts -= 1;
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, ordinal <= 4 ? 15 : 2));
    activeAttempts -= 1;
    const savedPath = path.join(generatedRoot, `generated-${claimIdentity.claimId}.png`);
    return {
      threadId,
      turnId,
      itemId,
      evidence: { savedPath },
      receipt: { state: 'image_recorded', savedPath, pngSha256: PNG_SHA },
      finalize
    };
  };
  const generationPort = makeLanePort({
    lane: 'generation',
    root,
    events,
    fenceLog,
    settled,
    projects,
    claimsPerSlot: 1,
    allowProviderFailure: true
  });
  const lanePorts = [
    generationPort,
    ...['gallery-revision', 'gallery-derivation'].map((lane) => makeLanePort({
      lane,
      root,
      events,
      fenceLog,
      settled,
      projects: [],
      claimsPerSlot: 1
    }))
  ];
  const coordinator = createImagegenProductionCoordinator({
    applicationStateRoot: root,
    codexAppServerManager: createManager(events),
    managedCodexWorkspace: workspace,
    managedCodexThreadStartCoordinator: { kind: 'test-thread-start-coordinator' },
    lanePorts,
    runAppServerAttempt,
    readTrustedTerminalOutcome: (error) => trustedFailures.get(error) ?? null,
    createPinAdapter: () => ({ supported: true, setPinned: async () => {} }),
    resolveGeneratedImagesRoot: async () => generatedRoot,
    openScheduler,
    ...createAuthorities(events),
    createClaimId: () => `claim-${++identityCounter}`,
    createNonce: () => `nonce-${identityCounter}`,
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {}
  });

  const first = await coordinator.pollOnce();
  assert.notEqual(first.status, 'blocked', JSON.stringify(first));
  await waitFor(() => settled.length === 5
    && events.filter((entry) => entry.startsWith('failed:')).length === 1
    && coordinator.inspect().claims === 0
    && coordinator.inspect().activeGrants === 0);
  const schedulerSnapshot = await schedulerUnderTest.inspect();
  assert.equal(schedulerSnapshot.effectiveTotalCapacity, 2);
  assert.equal(schedulerSnapshot.adaptiveCapacity.successStreak, 0);
  assert.equal(admittedCapacities.slice(0, 4).every((capacity) => capacity === 4), true);
  assert.equal(admittedCapacities.slice(4).every((capacity) => capacity === 2), true);
  assert.equal(settlementOutcomes.filter((outcome) => outcome === 'provider_rate_limit').length, 1);
  assert.equal(settlementOutcomes.filter((outcome) => outcome === 'provider_success').length, 5);
  assert.equal(
    dispatchCount,
    1 + settlementOutcomes.length,
    'provider failure and success terminals must both explicitly redispatch the scheduler'
  );
  assert.equal(events.filter((entry) => entry.startsWith('receipt/retired:')).length, 1);
  assert.equal(events.filter((entry) => entry.startsWith('journal/retired:')).length, 1);
  await coordinator.shutdown();
});

test('unsupported thread pinning does not block scheduler creation or a fully fenced local claim', async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-imagegen-production-pin-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const events = [];
  const workspace = await createWorkspace(root, events);
  let schedulerOpened = 0;
  let began = 0;
  let claimed = 0;
  let observedFence = null;
  let listed = false;
  const projectRoot = path.join(root, 'projects', 'project-pinless');
  await mkdir(projectRoot, { recursive: true });
  const generationPort = {
    lane: 'generation',
    listPendingExecutions: async () => {
      if (listed) return [];
      listed = true;
      return [{ actionKey: 'pinless-action', projectId: 'project-pinless' }];
    },
    beginExecution: async () => {
      began += 1;
      return {
        lane: 'generation',
        projectId: 'project-pinless',
        projectRoot,
        projectRootIdentity: 'identity:project-pinless',
        projectStateRoot: path.join(projectRoot, 'state', 'generation'),
        executionId: 'execution-pinless',
        workerCount: 1
      };
    },
    claimNext: async ({ claimFence }) => {
      claimed += 1;
      observedFence = claimFence;
      return { done: true };
    },
    settleCompleted: async () => {},
    settleFailed: async () => {},
    renewExecution: async ({ execution }) => execution,
    finishExecution: async () => {}
  };
  const idlePort = (lane) => ({
    lane,
    listPendingExecutions: async () => [],
    beginExecution: async () => { throw new Error('must not begin idle lane'); },
    claimNext: async () => { throw new Error('must not claim idle lane'); },
    settleCompleted: async () => {},
    settleFailed: async () => {}
  });
  const lanePorts = [
    generationPort,
    idlePort('gallery-revision'),
    idlePort('gallery-derivation')
  ];
  const coordinator = createImagegenProductionCoordinator({
    applicationStateRoot: root,
    codexAppServerManager: createManager(events),
    managedCodexWorkspace: workspace,
    managedCodexThreadStartCoordinator: { kind: 'test-thread-start-coordinator' },
    lanePorts,
    runAppServerAttempt: async () => { throw new Error('done claim must not run'); },
    createPinAdapter: () => ({
      supported: false,
      code: 'CODEX_THREAD_PINNING_UNSUPPORTED',
      setPinned: async () => { throw new Error('must not pin'); }
    }),
    resolveGeneratedImagesRoot: async () => path.join(root, 'generated-images'),
    openScheduler: async (options) => {
      schedulerOpened += 1;
      return openImagegenGlobalScheduler(options);
    },
    createJournal: () => { throw new Error('must not create journal'); },
    createReceipt: () => { throw new Error('must not create receipt'); },
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {}
  });

  const result = await coordinator.pollOnce();
  assert.notEqual(result.status, 'blocked', JSON.stringify(result));
  assert.equal(schedulerOpened, 1);
  assert.equal(began, 1);
  assert.equal(claimed, 1);
  assert.deepEqual(Object.keys(observedFence).sort(), [
    'claimId', 'executionId', 'fenceEpoch', 'lane', 'nonce',
    'projectId', 'runtimeGeneration', 'slot'
  ].sort());
  assert.equal(observedFence.projectId, 'project-pinless');
  assert.equal(observedFence.lane, 'generation');
  assert.equal(observedFence.executionId, 'execution-pinless');
  assert.equal(observedFence.runtimeGeneration, RUNTIME);
  assert.notEqual(observedFence.claimId, observedFence.nonce);
  assert.equal(coordinator.inspect().claims, 0);
  assert.deepEqual(coordinator.inspect().accounts, [ACCOUNT]);
  await coordinator.shutdown();
});

test('a newly discovered CLI version remains bound to the admitted runtime instead of a static allowlist', async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-imagegen-production-version-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const events = [];
  const workspace = await createWorkspace(root, events);
  let schedulerOpened = 0;
  let began = 0;
  let claimed = 0;
  let pinAccountContext = null;
  const lanePorts = ['generation', 'gallery-revision', 'gallery-derivation'].map((lane) => ({
    lane,
    listPendingExecutions: async () => [],
    beginExecution: async () => { began += 1; throw new Error('must not begin'); },
    claimNext: async () => { claimed += 1; throw new Error('must not claim'); },
    settleCompleted: async () => {},
    settleFailed: async () => {},
    ...(lane === 'generation' ? {
      renewExecution: async ({ execution }) => execution
    } : {})
  }));
  const coordinator = createImagegenProductionCoordinator({
    applicationStateRoot: root,
    codexAppServerManager: createManager(events, { cliVersion: '0.151.0' }),
    managedCodexWorkspace: workspace,
    managedCodexThreadStartCoordinator: { kind: 'test-thread-start-coordinator' },
    lanePorts,
    runAppServerAttempt: async () => { throw new Error('must not run'); },
    createPinAdapter: (_client, accountContext) => {
      pinAccountContext = accountContext;
      return { supported: true, setPinned: async () => {} };
    },
    resolveGeneratedImagesRoot: async () => path.join(root, 'generated-images'),
    openScheduler: async (options) => {
      schedulerOpened += 1;
      return openImagegenGlobalScheduler(options);
    },
    createJournal: () => { throw new Error('must not create journal'); },
    createReceipt: () => { throw new Error('must not create receipt'); },
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {}
  });

  const result = await coordinator.pollOnce();
  assert.notEqual(result.status, 'blocked', JSON.stringify(result));
  assert.equal(events.includes('workspace/prepare'), true);
  assert.equal(schedulerOpened, 1);
  assert.equal(pinAccountContext.cliVersion, '0.151.0');
  assert.equal(pinAccountContext.cliSha256, 'd'.repeat(64));
  assert.equal(pinAccountContext.runtimeGeneration, RUNTIME);
  assert.equal(pinAccountContext.accountIdentityHash, ACCOUNT);
  assert.equal(began, 0);
  assert.equal(claimed, 0);
  assert.equal(coordinator.inspect().claims, 0);
  await coordinator.shutdown();
});

test('an empty persisted scheduler switches to the newly admitted App Server runtime', async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-imagegen-production-runtime-switch-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const events = [];
  const workspace = await createWorkspace(root, events);
  const previousRuntime = 'e'.repeat(32);
  const previousScheduler = await openImagegenGlobalScheduler({
    applicationStateRoot: root,
    accountIdentityHash: ACCOUNT,
    initialRuntimeGeneration: previousRuntime
  });
  const lanePorts = ['generation', 'gallery-revision', 'gallery-derivation'].map((lane) => ({
    lane,
    listPendingExecutions: async () => [],
    beginExecution: async () => { throw new Error('must not begin'); },
    claimNext: async () => { throw new Error('must not claim'); },
    settleCompleted: async () => {},
    settleFailed: async () => {},
    ...(lane === 'generation' ? {
      renewExecution: async ({ execution }) => execution
    } : {})
  }));
  const coordinator = createImagegenProductionCoordinator({
    applicationStateRoot: root,
    codexAppServerManager: createManager(events),
    managedCodexWorkspace: workspace,
    managedCodexThreadStartCoordinator: { kind: 'test-thread-start-coordinator' },
    lanePorts,
    runAppServerAttempt: async () => { throw new Error('must not run'); },
    createPinAdapter: () => ({ supported: true, setPinned: async () => {} }),
    resolveGeneratedImagesRoot: async () => path.join(root, 'generated-images'),
    createJournal: () => { throw new Error('must not create journal'); },
    createReceipt: () => { throw new Error('must not create receipt'); },
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {}
  });

  const result = await coordinator.pollOnce();
  assert.notEqual(result.status, 'blocked', JSON.stringify(result));
  assert.equal((await previousScheduler.inspect()).runtimeGeneration, RUNTIME);
  assert.deepEqual(coordinator.inspect().accounts, [ACCOUNT]);
  await coordinator.shutdown();
});

test('a long-running generation attempt renews and later releases the latest execution lease', async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-imagegen-production-lease-renew-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const events = [];
  const workspace = await createWorkspace(root, events);
  const projectRoot = path.join(root, 'projects', 'project-lease-renew');
  await mkdir(projectRoot, { recursive: true });
  const generatedRoot = path.join(root, 'generated-images');
  await mkdir(generatedRoot, { recursive: true });
  const attemptStarted = Promise.withResolvers();
  const allowAttemptCompletion = Promise.withResolvers();
  const renewalStarted = Promise.withResolvers();
  const allowRenewalCompletion = Promise.withResolvers();
  const attemptSettled = Promise.withResolvers();
  let listed = false;
  let claimCount = 0;
  let renewalCount = 0;
  let finishCount = 0;
  let releasedToken = null;
  let clock = new Date('2026-08-28T01:00:00.000Z');
  const generationPort = {
    lane: 'generation',
    listPendingExecutions: async () => {
      if (listed) return [];
      listed = true;
      return [{ actionKey: 'lease-renew', projectId: 'project-lease-renew' }];
    },
    beginExecution: async () => ({
      lane: 'generation',
      projectId: 'project-lease-renew',
      projectRoot,
      projectRootIdentity: 'identity:project-lease-renew',
      projectStateRoot: path.join(projectRoot, 'state', 'generation'),
      executionId: 'execution-lease-renew',
      executionLease: {
        projectId: 'project-lease-renew',
        executionId: 'execution-lease-renew',
        owner: 'builtin-imagegen',
        token: 'lease-token-initial'
      },
      workerCount: 1
    }),
    claimNext: async ({ claimFence }) => {
      claimCount += 1;
      if (claimCount > 1) return { done: true };
      return {
        done: false,
        claimFence,
        queueItemKey: 'asset:lease-renew',
        imagegenRequest: {
          prompt: 'draw a deliberately long-running image',
          referenced_image_paths: []
        }
      };
    },
    settleCompleted: async () => {
      attemptSettled.resolve();
      return { committed: true };
    },
    settleFailed: async () => { throw new Error('must not settle failed'); },
    renewExecution: async ({ execution }) => {
      renewalCount += 1;
      renewalStarted.resolve();
      await allowRenewalCompletion.promise;
      return {
        ...execution,
        executionLease: {
          ...execution.executionLease,
          token: `lease-token-renewed-${renewalCount}`
        }
      };
    },
    finishExecution: async ({ execution }) => {
      finishCount += 1;
      releasedToken = execution.executionLease.token;
    }
  };
  const idlePort = (lane) => ({
    lane,
    listPendingExecutions: async () => [],
    beginExecution: async () => { throw new Error('must not begin'); },
    claimNext: async () => { throw new Error('must not claim'); },
    settleCompleted: async () => { throw new Error('must not settle completed'); },
    settleFailed: async () => { throw new Error('must not settle failed'); }
  });
  let identityCounter = 0;
  const coordinator = createImagegenProductionCoordinator({
    applicationStateRoot: root,
    codexAppServerManager: createManager(events),
    managedCodexWorkspace: workspace,
    managedCodexThreadStartCoordinator: { kind: 'test-thread-start-coordinator' },
    lanePorts: [generationPort, idlePort('gallery-revision'), idlePort('gallery-derivation')],
    runAppServerAttempt: async ({ claimIdentity, onTurnBound, onImageStarted }) => {
      const threadId = `thread-${claimIdentity.claimId}`;
      const turnId = `turn-${claimIdentity.claimId}`;
      const itemId = `item-${claimIdentity.claimId}`;
      await onTurnBound({ threadId, turnId });
      await onImageStarted({ threadId, turnId, itemId });
      attemptStarted.resolve();
      await allowAttemptCompletion.promise;
      const savedPath = path.join(generatedRoot, `generated-${claimIdentity.claimId}.png`);
      return {
        threadId,
        turnId,
        itemId,
        evidence: { savedPath },
        receipt: { state: 'image_recorded', savedPath, pngSha256: PNG_SHA },
        finalize: async () => ({ cleanupComplete: true, cleanupErrors: [] })
      };
    },
    createPinAdapter: () => ({ supported: true, setPinned: async () => {} }),
    resolveGeneratedImagesRoot: async () => generatedRoot,
    ...createAuthorities(events),
    createClaimId: () => `claim-lease-${++identityCounter}`,
    createNonce: () => `nonce-lease-${identityCounter}`,
    executionRenewIntervalMs: 100,
    now: () => new Date(clock),
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {}
  });

  const first = await coordinator.pollOnce();
  assert.notEqual(first.status, 'blocked', JSON.stringify(first));
  await attemptStarted.promise;
  assert.equal(coordinator.inspect().activeGrants, 1);
  clock = new Date(clock.getTime() + 101);
  const renewingPoll = coordinator.pollOnce();
  await renewalStarted.promise;
  assert.equal(renewalCount, 1);
  assert.equal(releasedToken, null);

  allowAttemptCompletion.resolve();
  await attemptSettled.promise;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(finishCount, 0, 'final release waits behind the in-flight renewal');
  assert.equal(releasedToken, null);

  allowRenewalCompletion.resolve();
  const renewed = await renewingPoll;
  assert.notEqual(renewed.status, 'blocked', JSON.stringify(renewed));
  await waitFor(() => releasedToken !== null
    && coordinator.inspect().claims === 0
    && coordinator.inspect().executions === 0);
  assert.equal(finishCount, 1);
  assert.equal(releasedToken, 'lease-token-renewed-1');
  await coordinator.shutdown();
});

test('a transient final execution lease release remains visible and retries on the next poll', async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-imagegen-production-finish-retry-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const events = [];
  const workspace = await createWorkspace(root, events);
  const projectRoot = path.join(root, 'projects', 'project-finish-retry');
  await mkdir(projectRoot, { recursive: true });
  let listed = false;
  let finishAttempts = 0;
  const generationPort = {
    lane: 'generation',
    listPendingExecutions: async () => {
      if (listed) return [];
      listed = true;
      return [{ actionKey: 'finish-retry', projectId: 'project-finish-retry' }];
    },
    beginExecution: async () => ({
      lane: 'generation',
      projectId: 'project-finish-retry',
      projectRoot,
      projectRootIdentity: 'identity:project-finish-retry',
      projectStateRoot: path.join(projectRoot, 'state', 'generation'),
      executionId: 'execution-finish-retry',
      workerCount: 1
    }),
    claimNext: async () => ({ done: true }),
    settleCompleted: async () => { throw new Error('must not settle completed'); },
    settleFailed: async () => { throw new Error('must not settle failed'); },
    renewExecution: async ({ execution }) => execution,
    finishExecution: async () => {
      finishAttempts += 1;
      if (finishAttempts <= 3) throw new Error('transient project lease release failure');
    }
  };
  const idlePort = (lane) => ({
    lane,
    listPendingExecutions: async () => [],
    beginExecution: async () => { throw new Error('must not begin'); },
    claimNext: async () => { throw new Error('must not claim'); },
    settleCompleted: async () => { throw new Error('must not settle completed'); },
    settleFailed: async () => { throw new Error('must not settle failed'); }
  });
  const coordinator = createImagegenProductionCoordinator({
    applicationStateRoot: root,
    codexAppServerManager: createManager(events),
    managedCodexWorkspace: workspace,
    managedCodexThreadStartCoordinator: { kind: 'test-thread-start-coordinator' },
    lanePorts: [generationPort, idlePort('gallery-revision'), idlePort('gallery-derivation')],
    runAppServerAttempt: async () => { throw new Error('must not run'); },
    createPinAdapter: () => ({ supported: true, setPinned: async () => {} }),
    resolveGeneratedImagesRoot: async () => path.join(root, 'generated-images'),
    createJournal: () => { throw new Error('must not create journal'); },
    createReceipt: () => { throw new Error('must not create receipt'); },
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {}
  });

  const first = await coordinator.pollOnce();
  assert.equal(first.status, 'blocked');
  assert.equal(first.error.protectedRecovery, true);
  assert.equal(finishAttempts, 2);
  assert.equal(coordinator.inspect().executions, 1);
  assert.equal(coordinator.inspect().pendingExecutionFinishes, 1);

  const second = await coordinator.pollOnce();
  assert.equal(second.status, 'blocked');
  assert.equal(finishAttempts, 3);
  assert.equal(second.error.protectedRecovery, true);
  assert.equal(second.error.executionId, 'execution-finish-retry');
  assert.equal(second.error.releasePhase, 'finalizing');
  assert.equal(coordinator.inspect().lastError.protectedRecovery, true);
  assert.equal(coordinator.inspect().executions, 1);
  assert.equal(coordinator.inspect().pendingExecutionFinishes, 1);

  const third = await coordinator.pollOnce();
  assert.notEqual(third.status, 'blocked', JSON.stringify(third));
  assert.equal(finishAttempts, 4);
  assert.equal(coordinator.inspect().executions, 0);
  assert.equal(coordinator.inspect().pendingExecutionFinishes, 0);
  await coordinator.shutdown();
});

test('an uncertain local claim mutation retains its provisional fence and project lease', async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-imagegen-production-claim-recovery-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const events = [];
  const workspace = await createWorkspace(root, events);
  const projectRoot = path.join(root, 'projects', 'project-claim-recovery');
  await mkdir(projectRoot, { recursive: true });
  let listed = false;
  let finishAttempts = 0;
  let observedFence = null;
  const generationPort = {
    lane: 'generation',
    listPendingExecutions: async () => {
      if (listed) return [];
      listed = true;
      return [{ actionKey: 'claim-recovery', projectId: 'project-claim-recovery' }];
    },
    beginExecution: async () => ({
      lane: 'generation',
      projectId: 'project-claim-recovery',
      projectRoot,
      projectRootIdentity: 'identity:project-claim-recovery',
      projectStateRoot: path.join(projectRoot, 'state', 'generation'),
      executionId: 'execution-claim-recovery',
      workerCount: 1
    }),
    claimNext: async ({ claimFence }) => {
      observedFence = claimFence;
      const error = new Error('claim may already be persisted');
      error.code = 'LOCAL_CLAIM_OUTCOME_UNKNOWN';
      throw error;
    },
    settleCompleted: async () => { throw new Error('must not settle completed'); },
    settleFailed: async () => { throw new Error('must not settle failed'); },
    renewExecution: async ({ execution }) => execution,
    finishExecution: async () => { finishAttempts += 1; }
  };
  const idlePort = (lane) => ({
    lane,
    listPendingExecutions: async () => [],
    beginExecution: async () => { throw new Error('must not begin'); },
    claimNext: async () => { throw new Error('must not claim'); },
    settleCompleted: async () => { throw new Error('must not settle completed'); },
    settleFailed: async () => { throw new Error('must not settle failed'); }
  });
  const coordinator = createImagegenProductionCoordinator({
    applicationStateRoot: root,
    codexAppServerManager: createManager(events),
    managedCodexWorkspace: workspace,
    managedCodexThreadStartCoordinator: { kind: 'test-thread-start-coordinator' },
    lanePorts: [generationPort, idlePort('gallery-revision'), idlePort('gallery-derivation')],
    runAppServerAttempt: async () => { throw new Error('must not run'); },
    createPinAdapter: () => ({ supported: true, setPinned: async () => {} }),
    resolveGeneratedImagesRoot: async () => path.join(root, 'generated-images'),
    createJournal: () => { throw new Error('must not create journal'); },
    createReceipt: () => { throw new Error('must not create receipt'); },
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {}
  });

  const result = await coordinator.pollOnce();
  assert.equal(result.status, 'blocked');
  assert.equal(result.error.code, 'LOCAL_CLAIM_OUTCOME_UNKNOWN');
  assert.equal(result.error.protectedRecovery, true);
  assert.equal(observedFence.projectId, 'project-claim-recovery');
  assert.equal(observedFence.lane, 'generation');
  assert.equal(observedFence.executionId, 'execution-claim-recovery');
  assert.equal(observedFence.runtimeGeneration, RUNTIME);
  assert.notEqual(observedFence.claimId, observedFence.nonce);
  assert.equal(coordinator.inspect().claims, 1);
  assert.equal(coordinator.inspect().executions, 1);
  assert.equal(coordinator.inspect().pendingExecutionFinishes, 0);
  assert.equal(coordinator.inspect().activeGrants, 0);
  assert.equal(finishAttempts, 0);
  await coordinator.shutdown();
});
