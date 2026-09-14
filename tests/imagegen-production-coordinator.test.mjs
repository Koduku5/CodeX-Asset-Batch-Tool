import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { openImagegenGlobalScheduler } from '../src/server/imagegen-global-scheduler.mjs';
import { createImagegenProductionCoordinator } from '../src/server/imagegen-production-coordinator.mjs';
import { normalizeClaimResult } from '../src/server/imagegen-production-coordinator-contracts.mjs';
import { createImagegenProductionGrantController } from '../src/server/imagegen-production-grant-controller.mjs';
import { createImagegenProjectClaimJournal } from '../src/server/imagegen-project-claim-journal.mjs';
import {
  createImagegenProductionProjectIntegrityGate
} from '../src/server/imagegen-production-project-integrity-gate.mjs';
import {
  createQuarantinedResult,
  quarantinedResultSha256
} from '../src/server/builtin-generation/quarantined-result-contract.mjs';
import {
  createImagegenIntegrityVerdictAuthority
} from '../src/server/imagegen-recovery/integrity-verdict-authority.mjs';
import { writeJsonFileAtomic } from '../src/server/storage/atomic-json-file.mjs';

const ACCOUNT = 'a'.repeat(64);
const RUNTIME = 'b'.repeat(32);
const PNG_SHA = 'c'.repeat(64);

const canonicalTestJson = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonicalTestJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(
      (key) => `${JSON.stringify(key)}:${canonicalTestJson(value[key])}`
    ).join(',')}}`;
  }
  return JSON.stringify(value);
};

const testReceiptSha256 = (receipt) => createHash('sha256')
  .update(canonicalTestJson(receipt))
  .digest('hex');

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
    settleCompleted: async () => ({ pngSha256: PNG_SHA }),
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
  const managerEvents = [];
  const manager = {
    ...createManager(managerEvents),
    // A manager may already admit its retained App Server session while a
    // background revalidation/start promise is still unresolved.  That
    // background work must not pin this coordinator's single poll flight.
    start: () => {
      managerEvents.push('manager/start');
      return new Promise(() => {});
    }
  };
  const coordinator = createImagegenProductionCoordinator({
    applicationStateRoot: root,
    codexAppServerManager: manager,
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
  const timeout = Symbol('poll did not settle');
  const result = await Promise.race([
    coordinator.pollOnce(),
    // Includes durable filesystem reads; 100 ms races unrelated test I/O on
    // Windows. A bounded 2 s still catches awaiting the never-settling start.
    new Promise((resolve) => setTimeout(() => resolve(timeout), 2_000))
  ]);
  assert.notEqual(result, timeout, 'a pending manager start must not strand the poll flight');
  assert.notEqual(result.status, 'blocked', JSON.stringify(result));
  assert.equal(managerEvents[0], 'manager/start');
  const recovered = coordinator.listProjectClaims({ projectId: identity.projectId });
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].fence.claimId, identity.claimId);
  assert.equal(recovered[0].preparationState, 'protected_recovery');
  assert.equal(coordinator.inspect().claims, 1);
});

test('startup reconciles a durable project gate into scheduler admission and frees no-turn capacity', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'imagegen-startup-project-gate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectId = 'project-startup-integrity';
  const projectRootIdentity = 'root-startup-integrity';
  const projectRoot = path.join(root, 'project');
  const projectStateRoot = path.join(projectRoot, 'state');
  const generatedRoot = path.join(root, 'generated');
  await Promise.all([
    mkdir(projectStateRoot, { recursive: true }),
    mkdir(generatedRoot, { recursive: true })
  ]);
  const scheduler = await openImagegenGlobalScheduler({
    applicationStateRoot: root,
    accountIdentityHash: ACCOUNT,
    initialRuntimeGeneration: RUNTIME,
    initialEffectiveTotalCapacity: 2
  });
  const identities = [1, 2, 3].map((slot) => ({
    projectId,
    projectRootIdentity,
    lane: 'generation',
    executionId: `execution-${'8'.repeat(32)}`,
    slot,
    claimId: `claim-startup-integrity-${slot}`,
    nonce: `nonce-startup-integrity-${slot}`,
    fenceEpoch: 0,
    runtimeGeneration: RUNTIME,
    threadId: null,
    turnId: null,
    itemId: null
  }));
  for (const identity of identities) await scheduler.enqueue(identity);
  const grants = (await scheduler.dispatch({ runtimeGeneration: RUNTIME })).grants;
  assert.equal(grants.length, 2);
  const turnBound = await scheduler.bindTurnIdentity({
    reservationToken: grants[1].reservationToken,
    admissionIdentity: grants[1].identity,
    turnIdentity: { threadId: 'thread-startup-integrity', turnId: 'turn-startup-integrity' }
  });
  const imageBound = await scheduler.bindImageIdentity({
    reservationToken: grants[1].reservationToken,
    turnBoundIdentity: turnBound.reservation.identity,
    itemIdentity: { itemId: 'item-startup-integrity' }
  });
  const blockedIdentity = imageBound.reservation.identity;
  const fullFence = Object.freeze({
    accountIdentityHash: ACCOUNT,
    projectRootIdentity,
    ...Object.fromEntries(Object.entries(blockedIdentity).filter(([key]) => ![
      'projectRootIdentity', 'threadId', 'turnId', 'itemId'
    ].includes(key)))
  });
  const gate = createImagegenProductionProjectIntegrityGate({
    storeFile: path.join(root, 'project-integrity-gate.json')
  });
  const blockedAt = '2026-08-30T00:00:00.000Z';
  await gate.blockProject({
    fullFence,
    reasonCode: 'FORMAL_OUTPUT_HASH_CONFLICT',
    quarantinedResult: createQuarantinedResult({
      claimId: blockedIdentity.claimId,
      executionId: blockedIdentity.executionId,
      lane: blockedIdentity.lane,
      assetKey: 'asset-startup-integrity-2',
      reasonCode: 'FORMAL_OUTPUT_HASH_CONFLICT',
      message: 'formal output differs from the immutable receipt',
      generatedImagePath: path.join(generatedRoot, 'blocked.png'),
      pngSha256: PNG_SHA,
      threadId: blockedIdentity.threadId,
      turnId: blockedIdentity.turnId,
      itemId: blockedIdentity.itemId,
      createdAt: blockedAt
    })
  });

  const byClaimId = new Map(identities.map((identity) => [identity.claimId, identity]));
  byClaimId.set(blockedIdentity.claimId, blockedIdentity);
  let isolated = 0;
  let journalRetires = 0;
  let receiptRetires = 0;
  let imagegenCalls = 0;
  const generationPort = {
    lane: 'generation',
    listPendingExecutions: async () => [],
    beginExecution: async () => { throw new Error('must not begin'); },
    claimNext: async () => { throw new Error('must not claim'); },
    rehydrateExecution: async () => ({
      lane: 'generation',
      projectId,
      projectRoot,
      projectRootIdentity,
      projectStateRoot,
      executionId: identities[0].executionId,
      workerCount: 3
    }),
    rehydrateClaim: async ({ claimFence }) => ({
      done: false,
      claimFence,
      queueItemKey: `asset-startup-integrity-${claimFence.slot}`,
      imagegenRequest: { prompt: `prompt ${claimFence.slot}`, referenced_image_paths: [] }
    }),
    settleCompleted: async () => ({ pngSha256: PNG_SHA }),
    settleFailed: async () => {},
    settleIsolated: async () => { isolated += 1; },
    renewExecution: async ({ execution }) => execution
  };
  const emptyPort = (lane) => ({
    lane,
    listPendingExecutions: async () => [],
    beginExecution: async () => { throw new Error('must not begin'); },
    claimNext: async () => { throw new Error('must not claim'); },
    settleCompleted: async () => ({ pngSha256: PNG_SHA }),
    settleFailed: async () => {}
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
    runAppServerAttempt: async () => { imagegenCalls += 1; },
    createPinAdapter: () => ({ supported: false }),
    resolveGeneratedImagesRoot: async () => generatedRoot,
    openScheduler: async () => scheduler,
    createJournal: () => ({
      inspect: async (fence) => ({
        queueItemKey: `asset-startup-integrity-${fence.slot}`
      }),
      retire: async () => { journalRetires += 1; }
    }),
    createReceipt: ({ receiptFile }) => {
      const claimId = path.basename(path.dirname(receiptFile));
      return {
        readSnapshot: async () => byClaimId.get(claimId),
        retire: async () => { receiptRetires += 1; }
      };
    },
    projectIntegrityGate: gate,
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {}
  });

  const result = await coordinator.pollOnce();
  assert.notEqual(result.status, 'blocked', JSON.stringify(result));
  const snapshot = await scheduler.inspect();
  assert.equal(snapshot.projectAdmissions.find(
    (entry) => entry.projectId === projectId
  )?.state, 'project_integrity_blocked');
  assert.equal(snapshot.queues.flatMap(({ pending }) => pending).length, 0);
  assert.equal(snapshot.reservations.length, 1);
  assert.equal(snapshot.reservations[0].identity.itemId, blockedIdentity.itemId);
  assert.equal(isolated, 2);
  assert.equal(journalRetires, 2);
  assert.equal(receiptRetires, 2);
  assert.equal(imagegenCalls, 0);
  const retained = coordinator.listProjectClaims({ projectId });
  assert.equal(retained.length, 1);
  assert.equal(retained[0].fence.claimId, blockedIdentity.claimId);
  assert.equal(retained[0].preparationState, 'protected_recovery');
});

test('restart exact-fails a prepared permit after its durable project blocker', async (t) => {
  for (const scenario of [
    false,
    true,
    'recheck-upgrade',
    'recheck-gate-write-restart',
    'recheck-upgrade-restart',
    'directed-retry',
    'directed-retry-restart',
    'directed-retry-runtime-switch',
    'directed-retry-withdrawn-runtime-switch'
  ]) {
    const failFirstPermitWrite = scenario === true;
    const recheckUpgrade = scenario === 'recheck-upgrade';
    const recheckGateWriteRestart = scenario === 'recheck-gate-write-restart';
    const recheckUpgradeRestart = [
      'recheck-gate-write-restart',
      'recheck-upgrade-restart'
    ].includes(scenario);
    const directedRetry = [
      'directed-retry',
      'directed-retry-restart',
      'directed-retry-runtime-switch',
      'directed-retry-withdrawn-runtime-switch'
    ].includes(scenario);
    const directedRetryRestart = [
      'directed-retry-restart',
      'directed-retry-withdrawn-runtime-switch'
    ].includes(scenario);
    const directedRetryRuntimeSwitch = scenario === 'directed-retry-runtime-switch';
    const directedRetryWithdrawnSwitch = scenario === 'directed-retry-withdrawn-runtime-switch';
    await t.test(failFirstPermitWrite
      ? 'the first permit failure write can be retried without generic settlement'
      : recheckGateWriteRestart
        ? 'a recheck blocker upgrade replays after its first durable gate write fails'
      : recheckUpgradeRestart
        ? 'a recheck blocker upgrade replays after gate persistence wins the scheduler crash'
      : recheckUpgrade
        ? 'a recheck conflict atomically replaces gate, journal, and scheduler authority'
        : directedRetryRestart
          ? directedRetryWithdrawnSwitch
            ? 'a runtime switch after scheduler enqueue creates one exact directed-retry successor'
            : 'a scheduler-first directed retry restarts from its durable replacement claim'
        : directedRetry
          ? directedRetryRuntimeSwitch
            ? 'a journal-committed directed retry migrates once to the current runtime before enqueue'
            : 'a confirmed discard queues one exact replacement through scheduler and lane authority'
        : 'a crash after blocker persistence reconciles the exact prepared permit', async (context) => {
      const root = await mkdtemp(path.join(
        os.tmpdir(),
        `imagegen-blocked-permit-restart-${failFirstPermitWrite ? 'retry' : 'crash'}-`
      ));
      context.after(() => rm(root, { recursive: true, force: true }));
      const projectId = `project-blocked-permit-${failFirstPermitWrite ? 'retry' : 'crash'}`;
      const projectRoot = path.join(root, 'project');
      const projectStateRoot = path.join(projectRoot, 'state');
      const generatedRoot = path.join(root, 'generated-images');
      const journalFile = path.join(projectStateRoot, 'generation.claim-journal.v1.json');
      const gateFile = path.join(root, 'project-integrity-gate.json');
      await Promise.all([
        mkdir(projectStateRoot, { recursive: true }),
        mkdir(generatedRoot, { recursive: true })
      ]);
      const admissionIdentity = {
        projectId,
        projectRootIdentity: `root-${projectId}`,
        lane: 'generation',
        executionId: `execution-${(failFirstPermitWrite ? '6' : '5').repeat(32)}`,
        slot: 1,
        claimId: `claim-${projectId}`,
        nonce: `nonce-${projectId}`,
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
      await scheduler.enqueue(admissionIdentity);
      const grant = (await scheduler.dispatch({ runtimeGeneration: RUNTIME })).grants[0];
      const turnBound = await scheduler.bindTurnIdentity({
        reservationToken: grant.reservationToken,
        admissionIdentity: grant.identity,
        turnIdentity: {
          threadId: `thread-${projectId}`,
          turnId: `turn-${projectId}`
        }
      });
      const imageBound = await scheduler.bindImageIdentity({
        reservationToken: grant.reservationToken,
        turnBoundIdentity: turnBound.reservation.identity,
        itemIdentity: { itemId: `item-${projectId}` }
      });
      const identity = imageBound.reservation.identity;
      const fullFence = Object.freeze({
        accountIdentityHash: ACCOUNT,
        projectRootIdentity: identity.projectRootIdentity,
        projectId: identity.projectId,
        lane: identity.lane,
        executionId: identity.executionId,
        slot: identity.slot,
        claimId: identity.claimId,
        nonce: identity.nonce,
        fenceEpoch: identity.fenceEpoch,
        runtimeGeneration: identity.runtimeGeneration
      });
      const claimFence = Object.freeze(Object.fromEntries(
        Object.entries(fullFence).filter(([key]) => ![
          'accountIdentityHash', 'projectRootIdentity'
        ].includes(key))
      ));
      const receipt = Object.freeze({
        version: 1,
        state: 'image_recorded',
        projectId: identity.projectId,
        projectRootIdentity: identity.projectRootIdentity,
        lane: identity.lane,
        executionId: identity.executionId,
        slot: identity.slot,
        claimId: identity.claimId,
        nonce: identity.nonce,
        fenceEpoch: identity.fenceEpoch,
        runtimeGeneration: identity.runtimeGeneration,
        threadId: identity.threadId,
        turnId: identity.turnId,
        itemId: identity.itemId,
        promptSha256: createHash('sha256')
          .update('blocked permit must not regenerate')
          .digest('hex'),
        sourceImageFingerprint: null,
        referenceFingerprints: [],
        savedPath: path.join(generatedRoot, `${identity.claimId}.png`),
        pngSha256: PNG_SHA,
        revisedPrompt: 'blocked permit exact restart',
        imageCompletedAt: '2026-08-29T00:00:00.000Z'
      });
      const receiptsByClaim = new Map([[identity.claimId, structuredClone(receipt)]]);
      const receiptFactory = ({ receiptFile }) => {
        const receiptClaimId = path.basename(path.dirname(receiptFile));
        return {
          async initializeClaim(input) {
            if (!receiptsByClaim.has(receiptClaimId)) {
              receiptsByClaim.set(receiptClaimId, {
                version: 1,
                state: 'claimed',
                ...structuredClone(input.identity),
                threadId: null,
                turnId: null,
                itemId: null,
                promptSha256: input.promptSha256,
                sourceImageFingerprint: input.sourceImageFingerprint,
                referenceFingerprints: input.referenceFingerprints,
                savedPath: null,
                pngSha256: null,
                revisedPrompt: null,
                imageCompletedAt: null
              });
            }
            return { status: 'initialized' };
          },
          async readSnapshot() {
            return structuredClone(receiptsByClaim.get(receiptClaimId) ?? null);
          }
        };
      };
      const verdictAuthority = createImagegenIntegrityVerdictAuthority();
      const journalFactory = () => createImagegenProjectClaimJournal({
        journalFile,
        projectId,
        projectRootIdentity: identity.projectRootIdentity,
        lane: 'generation',
        verifyIntegrityResolutionVerdict: verdictAuthority.verify
      });
      const journal = journalFactory();
      await journal.initializeClaim({
        queueItemKey: `asset:${projectId}`,
        fence: claimFence,
        promptSha256: receipt.promptSha256,
        sourceImageFingerprint: receipt.sourceImageFingerprint,
        referenceFingerprints: receipt.referenceFingerprints
      });
      await journal.advanceStable(claimFence, 'invocation_registered', {
        threadId: identity.threadId
      });
      await journal.advanceStable(claimFence, 'turn_started', {
        threadId: identity.threadId,
        turnId: identity.turnId
      });
      await journal.advanceStable(claimFence, 'image_started', {
        threadId: identity.threadId,
        turnId: identity.turnId,
        itemId: identity.itemId
      });
      await journal.advanceStable(claimFence, 'image_recorded', {
        threadId: identity.threadId,
        turnId: identity.turnId,
        itemId: identity.itemId,
        savedPath: receipt.savedPath,
        pngSha256: receipt.pngSha256
      });
      const observedAt = (await journal.inspect(claimFence)).updatedAt;
      await journal.applyOverlay(claimFence, 'integrity_blocked', {
        reasonCode: 'FORMAL_OUTPUT_HASH_CONFLICT',
        message: 'formal output differs from the immutable receipt',
        observedAt
      });
      const prepared = await scheduler.preparePublicationPermit({
        reservationToken: grant.reservationToken,
        identity,
        pngSha256: receipt.pngSha256,
        receiptSha256: testReceiptSha256(receipt)
      });
      const quarantinedResult = createQuarantinedResult({
        claimId: identity.claimId,
        executionId: identity.executionId,
        lane: identity.lane,
        assetKey: `asset:${projectId}`,
        reasonCode: 'FORMAL_OUTPUT_HASH_CONFLICT',
        message: 'formal output differs from the immutable receipt',
        generatedImagePath: receipt.savedPath,
        pngSha256: receipt.pngSha256,
        threadId: identity.threadId,
        turnId: identity.turnId,
        itemId: identity.itemId,
        createdAt: observedAt
      });
      const gate = createImagegenProductionProjectIntegrityGate({ storeFile: gateFile });
      await gate.blockProject({
        fullFence,
        reasonCode: 'FORMAL_OUTPUT_HASH_CONFLICT',
        quarantinedResult
      });

      const reopenedScheduler = await openImagegenGlobalScheduler({
        applicationStateRoot: root,
        accountIdentityHash: ACCOUNT,
        initialRuntimeGeneration: RUNTIME
      });
      let failCalls = 0;
      let replacementCalls = 0;
      const schedulerFacade = Object.freeze({
        ...reopenedScheduler,
        async failQuarantinedPublicationPermit(input) {
          failCalls += 1;
          if (failFirstPermitWrite && failCalls === 1) {
            const error = new Error('simulated scheduler persistence failure');
            error.code = 'EIO';
            throw error;
          }
          return reopenedScheduler.failQuarantinedPublicationPermit(input);
        },
        async replaceQuarantinedPublicationAuthority(input) {
          replacementCalls += 1;
          if (scenario === 'recheck-upgrade-restart' && replacementCalls === 1) {
            const error = new Error('simulated authority replacement persistence failure');
            error.code = 'EIO';
            throw error;
          }
          return reopenedScheduler.replaceQuarantinedPublicationAuthority(input);
        }
      });
      let imagegenCalls = 0;
      let finished = 0;
      let directedRetryCalls = 0;
      let managerRuntimeGeneration = RUNTIME;
      const rehydratedClaims = [];
      const emptyPort = (lane) => ({
        lane,
        listPendingExecutions: async () => [],
        beginExecution: async () => { throw new Error('must not begin'); },
        claimNext: async () => { throw new Error('must not claim'); },
        settleCompleted: async () => { throw new Error('must not publish'); },
        settleFailed: async () => { throw new Error('must not fail locally'); }
      });
      const generationPort = {
        ...emptyPort('generation'),
        rehydrateExecution: async () => ({
          lane: 'generation',
          projectId,
          projectRoot,
          projectRootIdentity: identity.projectRootIdentity,
          projectStateRoot,
          executionId: identity.executionId,
          workerCount: 1
        }),
        rehydrateClaim: async ({ claimFence: observedFence }) => (
          rehydratedClaims.push({
            claimId: observedFence.claimId,
            runtimeGeneration: observedFence.runtimeGeneration,
            directedRetryCalls,
            oldClaimId: claimFence.claimId
          }),
          directedRetryRestart && observedFence.claimId !== claimFence.claimId
            ? {
                done: true,
                recoveryState: 'absent',
                claimFence: observedFence
              }
            : {
                done: false,
                claimFence: observedFence,
                queueItemKey: `asset:${projectId}`,
                imagegenRequest: {
                  prompt: 'blocked permit must not regenerate',
                  referenced_image_paths: []
                }
              }
        ),
        activateDirectedRetry: async ({ claimFence: replacementFence, queueItemKey }) => {
          directedRetryCalls += 1;
          if (directedRetryRestart && directedRetryCalls === 1) {
            const error = new Error('simulated crash after scheduler enqueue');
            error.code = 'EIO';
            throw error;
          }
          return {
            done: false,
            claimFence: replacementFence,
            queueItemKey,
            imagegenRequest: {
              prompt: 'blocked permit must not regenerate',
              referenced_image_paths: []
            }
          };
        },
        renewExecution: async ({ execution }) => execution,
        finishExecution: async () => { finished += 1; }
      };
      let replacementGateWriteAttempts = 0;
      const coordinatorGate = createImagegenProductionProjectIntegrityGate({
        storeFile: gateFile,
        writeJsonFileAtomicImpl: async (file, value) => {
          if (recheckGateWriteRestart && file === gateFile
            && value?.projects?.[projectId]?.reasonCode === 'GALLERY_RECEIPT_CONFLICT'
            && replacementGateWriteAttempts++ === 0) {
            const error = new Error('simulated project gate replacement persistence failure');
            error.code = 'EIO';
            throw error;
          }
          return writeJsonFileAtomic(file, value);
        }
      });
      const coordinator = createImagegenProductionCoordinator({
        applicationStateRoot: root,
        codexAppServerManager: createManager([], {
          get runtimeGeneration() { return managerRuntimeGeneration; }
        }),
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
        openScheduler: async () => schedulerFacade,
        createJournal: () => journalFactory(),
        createReceipt: receiptFactory,
        projectIntegrityGate: coordinatorGate,
        setTimer: () => ({ unref() {} }),
        clearTimer: () => {}
      });
      await coordinator.pollOnce();
      assert.equal(coordinator.listProjectClaims({ projectId }).length, 1);

      if (failFirstPermitWrite) {
        await assert.rejects(coordinator.releaseRecoveryClaim({
          fullFence,
          state: 'project_integrity_blocked'
        }), { code: 'EIO' });
        const stillPrepared = await reopenedScheduler.inspect();
        assert.equal(stillPrepared.reservations.length, 1);
        assert.equal(stillPrepared.reservations[0].publicationPermit.permitId, prepared.permit.permitId);
      }
      assert.equal(await coordinator.releaseRecoveryClaim({
        fullFence,
        state: 'project_integrity_blocked'
      }), true);
      const settled = await reopenedScheduler.inspect();
      assert.equal(settled.reservations.length, 0);
      assert.equal(settled.releasedReservations.length, 1);
      assert.equal(settled.releasedReservations[0].outcome, 'project_failure');
      assert.equal(
        settled.releasedReservations[0].publicationPermit.permitId,
        prepared.permit.permitId
      );
      assert.equal(await createImagegenProductionProjectIntegrityGate({
        storeFile: gateFile
      }).readProjectGate({ projectId }), true);
      assert.equal(await coordinator.releaseRecoveryClaim({
        fullFence,
        state: 'project_integrity_blocked'
      }), true);
      assert.equal((await reopenedScheduler.inspect()).releasedReservations.length, 1);
      if (directedRetry) {
        const blockedClaim = await journal.inspect(claimFence);
        const replacementFence = Object.freeze({
          ...claimFence,
          claimId: `replacement-${identity.claimId}`,
          nonce: `replacement-${identity.nonce}`,
          fenceEpoch: claimFence.fenceEpoch + 1
        });
        const disposition = await journal.discardIntegrityBlock(claimFence, {
          action: 'discard_quarantined_result',
          expectedBlockId: blockedClaim.integrityBlockId,
          requeue: true,
          retirementDiagnostic: {
            reasonCode: 'USER_DISCARDED_AND_REQUEUED',
            message: 'confirmed directed retry',
            observedAt: blockedClaim.updatedAt
          },
          evidenceSummary: {
            quarantinedResultSha256: quarantinedResultSha256(quarantinedResult)
          },
          replacement: {
            queueItemKey: `asset:${projectId}`,
            fence: replacementFence,
            promptSha256: receipt.promptSha256,
            sourceImageFingerprint: receipt.sourceImageFingerprint,
            referenceFingerprints: receipt.referenceFingerprints
          }
        });
        if (directedRetryRuntimeSwitch) {
          const nextRuntimeGeneration = 'e'.repeat(32);
          const switched = await reopenedScheduler.switchRuntimeGeneration({
            operationId: `directed-retry-runtime-switch:${identity.claimId}`,
            expectedRuntimeGeneration: RUNTIME,
            nextRuntimeGeneration
          });
          assert.equal(switched.status, 'switched');
          managerRuntimeGeneration = nextRuntimeGeneration;
        }
        const reopenedGate = createImagegenProductionProjectIntegrityGate({ storeFile: gateFile });
        await reopenedGate.clearAfterVerifiedRecheck({
          projectId,
          fullFence,
          quarantinedResult
        });
        await coordinator.setProjectAdmission({
          projectId,
          state: 'open',
          operationId: `directed-retry-open:${identity.claimId}`,
          expectedAccountIdentityHash: ACCOUNT,
          expectedRuntimeGeneration: managerRuntimeGeneration
        });
        const activationInput = {
          fullFence,
          assetKey: `asset:${projectId}`,
          retiredClaim: disposition.retiredClaim,
          replacementClaim: disposition.replacementClaim,
          quarantinedResult
        };
        if (directedRetryRestart) {
          await assert.rejects(coordinator.activateDirectedRetry(activationInput), { code: 'EIO' });
          assert.equal((await reopenedScheduler.inspect()).queues
            .flatMap(({ pending }) => pending).length, 1);
          if (directedRetryWithdrawnSwitch) {
            managerRuntimeGeneration = 'f'.repeat(32);
            const switched = await reopenedScheduler.switchRuntimeGeneration({
              operationId: `directed-retry-withdrawn-switch:${identity.claimId}`,
              expectedRuntimeGeneration: RUNTIME,
              nextRuntimeGeneration: managerRuntimeGeneration
            });
            assert.equal(switched.status, 'switched');
            assert.equal(switched.droppedPending, 1);
          }
          const restartedCoordinator = createImagegenProductionCoordinator({
            applicationStateRoot: root,
            codexAppServerManager: createManager([], {
              get runtimeGeneration() { return managerRuntimeGeneration; }
            }),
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
            openScheduler: async () => schedulerFacade,
            createJournal: () => journalFactory(),
            createReceipt: receiptFactory,
            projectIntegrityGate: createImagegenProductionProjectIntegrityGate({
              storeFile: gateFile
            }),
            setTimer: () => ({ unref() {} }),
            clearTimer: () => {}
          });
          await restartedCoordinator.pollOnce();
          const expectedRuntime = directedRetryWithdrawnSwitch
            ? managerRuntimeGeneration
            : replacementFence.runtimeGeneration;
          assert.equal(rehydratedClaims.some((observed) => (
            observed.runtimeGeneration === expectedRuntime
          )), true);
          assert.equal(directedRetryCalls, 2);
          const live = await reopenedScheduler.inspect();
          assert.equal(
            live.reservations.filter(({ identity: entry }) => (
              entry.runtimeGeneration === expectedRuntime
            )).length,
            1
          );
          assert.equal(
            restartedCoordinator.listProjectClaims({ projectId }).some(
              ({ fence }) => fence.runtimeGeneration === expectedRuntime
            ),
            true
          );
          if (directedRetryWithdrawnSwitch) {
            const successor = restartedCoordinator.listProjectClaims({ projectId }).find(
              ({ fence: observed }) => observed.runtimeGeneration === expectedRuntime
            );
            assert.notEqual(successor.fence.claimId, replacementFence.claimId);
            assert.notEqual(successor.fence.nonce, replacementFence.nonce);
            assert.equal(successor.fence.fenceEpoch, replacementFence.fenceEpoch + 1);
          }
          return;
        }
        const activated = await coordinator.activateDirectedRetry(activationInput);
        assert.equal(activated.status, 'activated');
        assert.equal(activated.fullFence.runtimeGeneration, managerRuntimeGeneration);
        const migratedRetired = await journal.inspect(claimFence);
        assert.equal(
          migratedRetired.integrityDispositions.at(-1).replacementFence.runtimeGeneration,
          managerRuntimeGeneration
        );
        const replay = await coordinator.activateDirectedRetry({
          fullFence,
          assetKey: `asset:${projectId}`,
          retiredClaim: disposition.retiredClaim,
          replacementClaim: disposition.replacementClaim,
          quarantinedResult
        });
        assert.equal(replay.status, 'already_activated');
        assert.equal(directedRetryCalls, 1);
        const queued = await reopenedScheduler.inspect();
        assert.equal(queued.queues.flatMap(({ pending }) => pending).length, 1);
        assert.equal(
          queued.queues.flatMap(({ pending }) => pending)[0].identity.claimId,
          activated.fullFence.claimId
        );
        const retirement = await coordinator.retireQuarantinedRecoveryAuthority({
          fullFence,
          quarantinedResult
        });
        assert.equal(retirement.status, 'retired');
        assert.equal(coordinator.listProjectClaims({ projectId }).length, 1);
        assert.equal(coordinator.listProjectClaims({ projectId })[0].fence.claimId,
          activated.fullFence.claimId);
        assert.equal(imagegenCalls, 0);
        return;
      }
      if (failFirstPermitWrite) {
        const retirement = await coordinator.retireQuarantinedRecoveryAuthority({
          fullFence,
          quarantinedResult
        });
        assert.equal(retirement.status, 'retired');
        const retired = await reopenedScheduler.inspect();
        assert.equal(retired.releasedReservations.length, 1);
        assert.equal(retired.releasedReservations[0].outcome, 'project_failure');
        assert.equal(retired.releasedReservations[0].publicationPermit, null);
        assert.equal(retired.releasedReservations[0].quarantineAuthoritySha256, null);
        assert.equal(coordinator.listProjectClaims({ projectId }).length, 0);
        assert.equal(await createImagegenProductionProjectIntegrityGate({
          storeFile: gateFile
        }).readProjectGate({ projectId }), true);
        assert.equal(imagegenCalls, 0);
        assert.equal(finished, 1);
        return;
      }
      const blockedClaim = await journal.inspect(claimFence);
      await journal.resolveIntegrityBlock(claimFence, verdictAuthority.issue({
        action: 'recheck_quarantined_result',
        expectedBlockId: blockedClaim.integrityBlockId,
        evidenceFingerprint: '9'.repeat(64),
        evidenceSummary: { exactRestartRecheck: true }
      }));
      if (recheckUpgrade || recheckUpgradeRestart) {
        const replacementError = Object.assign(
          new Error('immutable Gallery receipt changed during exact recheck'),
          {
            code: 'GALLERY_RECEIPT_CONFLICT',
            reasonCode: 'GALLERY_RECEIPT_CONFLICT',
            protectedRecovery: true
          }
        );
        const rejected = await coordinator.withQuarantinedRecoveryPublicationAuthority({
          fullFence,
          receipt,
          expectedPngSha256: receipt.pngSha256,
          quarantinedResult,
          operation: async () => { throw replacementError; }
        }).then(() => null, (error) => error);
        assert.equal(recheckUpgradeRestart ? rejected.code : rejected,
          recheckUpgradeRestart ? (recheckGateWriteRestart
            ? 'PROJECT_INTEGRITY_GATE_PERSISTENCE_FAILED'
            : 'EIO') : replacementError);
        assert.equal(
          replacementError.projectIntegrityBlockPersisted,
          recheckGateWriteRestart ? undefined : true
        );
        const replacementResult = replacementError.projectIntegrityBlocker.quarantinedResult;
        const replacementFingerprint = quarantinedResultSha256(replacementResult);
        const upgradedGate = await gate.inspectProjectGate({ projectId });
        assert.equal(upgradedGate.reasonCode, recheckGateWriteRestart
          ? 'FORMAL_OUTPUT_HASH_CONFLICT' : 'GALLERY_RECEIPT_CONFLICT');
        assert.equal(upgradedGate.quarantinedResultSha256, recheckGateWriteRestart
          ? quarantinedResultSha256(quarantinedResult) : replacementFingerprint);
        if (recheckUpgradeRestart) {
          const interruptedScheduler = await reopenedScheduler.inspect();
          assert.equal(
            interruptedScheduler.releasedReservations[0].quarantineAuthoritySha256,
            quarantinedResultSha256(quarantinedResult)
          );
          assert.notEqual(interruptedScheduler.releasedReservations[0].publicationPermit, null);
          const restartedCoordinator = createImagegenProductionCoordinator({
            applicationStateRoot: root,
            codexAppServerManager: createManager([]),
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
            openScheduler: async () => schedulerFacade,
            createJournal: () => journalFactory(),
            createReceipt: receiptFactory,
            projectIntegrityGate: createImagegenProductionProjectIntegrityGate({
              storeFile: gateFile
            }),
            setTimer: () => ({ unref() {} }),
            clearTimer: () => {}
          });
          const restartPoll = await restartedCoordinator.pollOnce();
          assert.notEqual(restartPoll.status, 'blocked', JSON.stringify(restartPoll));
          assert.equal(restartedCoordinator.listProjectClaims({ projectId }).length, 1);
          assert.equal(await restartedCoordinator.releaseRecoveryClaim({
            fullFence,
            state: 'project_integrity_blocked',
            quarantinedResult: replacementResult
          }), true);
          assert.equal(replacementCalls, recheckGateWriteRestart ? 1 : 2);
          const replayedGate = await gate.inspectProjectGate({ projectId });
          assert.equal(replayedGate.reasonCode, 'GALLERY_RECEIPT_CONFLICT');
          assert.equal(replayedGate.quarantinedResultSha256, replacementFingerprint);
        }
        const upgradedScheduler = await reopenedScheduler.inspect();
        assert.equal(
          upgradedScheduler.releasedReservations[0].quarantineAuthoritySha256,
          replacementFingerprint
        );
        assert.equal(upgradedScheduler.releasedReservations[0].publicationPermit, null);
        assert.equal((await journal.inspect(claimFence)).state.overlay, 'integrity_blocked');
        assert.equal(imagegenCalls, 0);
        return;
      }
      const authorized = await coordinator.withQuarantinedRecoveryPublicationAuthority({
        fullFence,
        receipt,
        expectedPngSha256: receipt.pngSha256,
        quarantinedResult,
        operation: async (publicationAuthority) => {
          assert.equal(
            publicationAuthority.publicationPermit.quarantineAuthoritySha256,
            (await reopenedScheduler.inspect()).releasedReservations[0]
              .publicationPermit.quarantineAuthoritySha256
          );
          return Object.freeze({ pngSha256: receipt.pngSha256 });
        },
        completePublication: async () => journal.advanceStableSequence(claimFence, [
          {
            state: 'staged',
            evidenceSummary: { stagedPath: receipt.savedPath, pngSha256: receipt.pngSha256 }
          },
          {
            state: 'evidence_verified',
            evidenceSummary: {
              threadId: receipt.threadId,
              turnId: receipt.turnId,
              itemId: receipt.itemId,
              promptSha256: receipt.promptSha256,
              sourceImageFingerprint: receipt.sourceImageFingerprint,
              referenceFingerprints: receipt.referenceFingerprints,
              stagedPath: receipt.savedPath,
              pngSha256: receipt.pngSha256
            }
          },
          {
            state: 'publishing',
            evidenceSummary: {
              assetKey: `asset:${projectId}`,
              stagedPath: receipt.savedPath,
              pngSha256: receipt.pngSha256
            }
          },
          {
            state: 'completed',
            evidenceSummary: {
              assetKey: `asset:${projectId}`,
              pngSha256: receipt.pngSha256,
              publicationEvidence: { lane: 'generation' }
            }
          }
        ])
      });
      assert.equal(authorized.capacityReleased, true);
      const reopenedGate = createImagegenProductionProjectIntegrityGate({ storeFile: gateFile });
      assert.equal(await reopenedGate.clearAfterVerifiedRecheck({
        projectId,
        fullFence,
        quarantinedResult
      }), true);
      await coordinator.acknowledgeQuarantinedRecoveryPublication({
        fullFence,
        quarantinedResult
      });
      const terminal = await reopenedScheduler.inspect();
      assert.equal(terminal.releasedReservations[0].outcome, 'provider_success');
      assert.notEqual(terminal.releasedReservations[0].publicationAcknowledgedAt, null);
      assert.equal(terminal.releasedReservations[0].quarantineAuthoritySha256, null);
      assert.equal(coordinator.listProjectClaims({ projectId }).length, 0);
      assert.equal(await reopenedGate.readProjectGate({ projectId }), false);
      assert.equal(imagegenCalls, 0);
      assert.equal(finished, 1);
    });
  }
});

for (const interruptedSwitch of [false, true]) {
for (const providerState of ['recorded', 'failed', 'failed-unreadable-input', 'active-unreadable-input', 'wrong-item-unreadable-input', 'recorded-unreadable-input', 'active', 'unavailable', 'wrong-item']) {
test(`a changed runtime terminal-quarantines an image-bound claim before switching without ImageGen (interrupted switch: ${interruptedSwitch}, provider: ${providerState})`, async (t) => {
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
  const admissionIdentity = {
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
  await scheduler.enqueue(admissionIdentity);
  const grant = (await scheduler.dispatch({ runtimeGeneration: RUNTIME })).grants[0];
  const turnBound = await scheduler.bindTurnIdentity({
    reservationToken: grant.reservationToken,
    admissionIdentity: grant.identity,
    turnIdentity: { threadId: 'thread-old-runtime', turnId: 'turn-old-runtime' }
  });
  const imageBound = await scheduler.bindImageIdentity({
    reservationToken: grant.reservationToken,
    turnBoundIdentity: turnBound.reservation.identity,
    itemIdentity: { itemId: 'item-old-runtime' }
  });
  const identity = imageBound.reservation.identity;
  const intermediateRuntime = 'f'.repeat(32);
  if (interruptedSwitch) await scheduler.switchRuntimeGeneration({
    operationId: 'previous-runtime-switch', expectedRuntimeGeneration: RUNTIME,
    nextRuntimeGeneration: intermediateRuntime
  });
  const claimFence = Object.fromEntries(Object.entries(identity).filter(([key]) => ![
    'projectRootIdentity', 'threadId', 'turnId', 'itemId'
  ].includes(key)));
  const claim = {
    done: false,
    claimFence,
    queueItemKey: 'asset-old-runtime',
    imagegenRequest: { prompt: 'must not be regenerated', referenced_image_paths: [] }
  };
  const fullFence = Object.freeze({
    accountIdentityHash: ACCOUNT,
    projectRootIdentity: identity.projectRootIdentity,
    ...claimFence
  });
  const quarantinedResult = createQuarantinedResult({
    claimId: identity.claimId,
    executionId: identity.executionId,
    lane: identity.lane,
    assetKey: claim.queueItemKey,
    reasonCode: 'RUNTIME_GENERATION_MISMATCH',
    message: 'persisted image belongs to the previous runtime generation',
    generatedImagePath: path.join(generatedRoot, 'old-runtime.png'),
    pngSha256: PNG_SHA,
    threadId: identity.threadId,
    turnId: identity.turnId,
    itemId: identity.itemId,
    createdAt: '2026-08-30T00:00:00.000Z'
  });
  let imagegenCalls = 0;
  let finished = 0;
  let observedProviderState = providerState.replace('-unreadable-input', '');
  const recoveryManager = createManager([], { runtimeGeneration: nextRuntime });
  const admit = recoveryManager.withAccountScopedClientAdmission;
  recoveryManager.withAccountScopedClientAdmission = (operation) => admit((client, account) => (
    operation({ ...client, readThread: async () => {
      if (observedProviderState === 'unavailable') throw new Error('temporary read failure');
      return { thread: { id: identity.threadId, turns: [{
        id: identity.turnId,
        status: observedProviderState === 'active' ? 'inProgress' : 'completed',
        items: [{ type: 'imageGeneration',
          id: observedProviderState === 'wrong-item' ? 'another-item' : identity.itemId,
          status: 'failed', result: '', savedPath: null
        }]
      }] } };
    } }, account)
  ));
  const basePort = (lane) => ({
    lane,
    listPendingExecutions: async () => [],
    beginExecution: async () => { throw new Error('must not begin'); },
    claimNext: async () => { throw new Error('must not claim'); },
    settleCompleted: async () => ({ pngSha256: PNG_SHA }),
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
    rehydrateClaim: async () => {
      if (providerState.endsWith('-unreadable-input')) {
        throw Object.assign(new Error('old formal envelope cannot be parsed'), { code: 'FORMAL_ASSETS_INVALID' });
      }
      return claim;
    },
    renewExecution: async ({ execution }) => execution,
    finishExecution: async () => { finished += 1; }
  };
  const coordinatorOptions = {
    applicationStateRoot: root,
    codexAppServerManager: recoveryManager,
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
    createReceipt: () => ({ readSnapshot: async () => ({
      ...identity,
      state: providerState.startsWith('recorded') ? 'image_recorded' : 'image_started',
      turnStartedAt: '2026-08-29T00:00:00.000Z',
      imageStartedAt: '2026-08-29T00:00:00.000Z',
      savedPath: providerState.startsWith('recorded') ? quarantinedResult.generatedImagePath : null,
      pngSha256: providerState.startsWith('recorded') ? PNG_SHA : null
    }) }),
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {}
  };
  const coordinator = createImagegenProductionCoordinator(coordinatorOptions);
  const poll = await coordinator.pollOnce();
  if (providerState.endsWith('-unreadable-input') && observedProviderState !== 'failed') {
    assert.equal(poll.status, 'blocked');
    assert.equal(finished, 0, 'unreadable current inputs must never retire an active or image-bearing call');
    assert.equal((await scheduler.inspect()).reservations.length, 1);
    assert.equal(imagegenCalls, 0);
    return;
  }
  assert.equal(poll.status, 'runtime_recovery_required');
  assert.equal(imagegenCalls, 0);
  assert.equal(coordinator.listProjectClaims({ projectId: identity.projectId }).length, 1);
  const unresolved = ['active', 'unavailable', 'wrong-item'].includes(providerState);
  assert.equal(finished, unresolved ? 0 : 1,
    'only a cross-verified terminal provider result must release the old local execution lease');
  assert.equal((await scheduler.inspect()).reservations.length, 1,
    'local lease handoff must not release account capacity before RecoveryPort settles');
  if (unresolved) {
    observedProviderState = 'failed';
    await coordinator.pollOnce();
    assert.equal(finished, 1, 'a previously unresolved old turn must be checked again');
  }
  await coordinator.releaseRecoveryClaim({
    fullFence,
    state: 'integrity_blocked',
    quarantinedResult
  });
  const settled = await scheduler.inspect();
  assert.equal(settled.runtimeGeneration, interruptedSwitch ? intermediateRuntime : nextRuntime);
  assert.equal(settled.pendingRuntimeGeneration, null);
  assert.equal(settled.reservations.length, 0);
  assert.equal(settled.releasedReservations.length, 1);
  assert.equal(settled.releasedReservations[0].outcome, 'project_failure');
  assert.notEqual(settled.releasedReservations[0].quarantineAuthoritySha256, null);
  assert.equal(coordinator.listProjectClaims({ projectId: identity.projectId })[0]
    .quarantinedResult.reasonCode, 'RUNTIME_GENERATION_MISMATCH');
  assert.equal(finished, 1);
  assert.equal(imagegenCalls, 0);
  await coordinator.pollOnce();
  assert.equal((await scheduler.inspect()).runtimeGeneration, nextRuntime);
  if (providerState === 'recorded') {
    for (const code of ['PROJECT_ROOT_UNSAFE', 'PROJECT_NOT_FOUND']) {
      generationPort.rehydrateExecution = async () => { throw Object.assign(new Error(code), { code }); };
      const before = await scheduler.inspect();
      const nextWorkspace = createImagegenProductionCoordinator(coordinatorOptions);
      const nextPoll = await nextWorkspace.pollOnce();
      assert.equal(nextPoll.status === 'blocked', code !== 'PROJECT_NOT_FOUND',
        'a released quarantine from an absent project must not block another workspace');
      assert.deepEqual((await scheduler.inspect()).releasedReservations, before.releasedReservations);
      assert.equal((await scheduler.inspect()).reservations.length, 0);
      assert.equal(imagegenCalls, 0);
    }
  }
});
}
}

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
    settleCompleted: async () => ({ pngSha256: PNG_SHA }),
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
    settleCompleted: async () => ({ pngSha256: PNG_SHA }),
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
    settleCompleted: async () => ({ pngSha256: PNG_SHA }),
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

test('verified terminal foreign failure allows ordinary generation polling without changing old capacity', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'imagegen-terminal-foreign-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const priorAccount = 'f'.repeat(64);
  const scheduler = await openImagegenGlobalScheduler({ applicationStateRoot: root,
    accountIdentityHash: priorAccount, initialRuntimeGeneration: RUNTIME });
  const identity = { projectId: 'prior-project', projectRootIdentity: 'prior-root',
    lane: 'generation', executionId: `execution-${'3'.repeat(32)}`, slot: 1,
    claimId: 'prior-claim', nonce: 'prior-nonce', fenceEpoch: 0,
    runtimeGeneration: RUNTIME, threadId: 'prior-thread', turnId: 'prior-turn', itemId: 'prior-item' };
  const admissionIdentity = { ...identity, threadId: null, turnId: null, itemId: null };
  await scheduler.enqueue(admissionIdentity);
  const dispatched = await scheduler.dispatch({ runtimeGeneration: RUNTIME });
  await scheduler.bindInvocationIdentity({ admissionIdentity,
    reservationToken: dispatched.grants[0].reservationToken,
    invocationIdentity: { threadId: identity.threadId, turnId: identity.turnId, itemId: identity.itemId } });
  const capacityFile = path.join(root, 'state', 'imagegen-capacity', `${priorAccount}.v1.json`);
  const before = await readFile(capacityFile);
  let generationPolls = 0, providerCalls = 0, sourceReads = 0;
  const workspace = await createWorkspace(root, []);
  workspace.stagingPathFor = ({ projectId, lane, executionId, claimId }) => ({
    stagingPath: path.join(workspace.workspaceRoot, projectId, lane, executionId, claimId)
  });
  const manager = createManager([]), admit = manager.withAccountScopedClientAdmission;
  manager.withAccountScopedClientAdmission = operation => admit((client, account) => operation({ ...client,
    readThread: async () => { throw new Error('thread not loaded'); }
  }, account));
  const sourceThreadResponse = () => ({ thread: {
      id: identity.threadId,
      daybreakEnabled: null,
      environments: null,
      originator: 'ka-asset-batch',
      turns: [{
      id: identity.turnId, status: 'completed', items: [{ type: 'imageGeneration',
        id: identity.itemId, status: 'failed', result: '', savedPath: null }]
      }]
    } });
  const coordinator = createImagegenProductionCoordinator({ applicationStateRoot: root,
    codexAppServerManager: manager, managedCodexWorkspace: workspace,
    managedCodexThreadStartCoordinator: {},
    lanePorts: ['generation', 'gallery-revision', 'gallery-derivation'].map(lane => ({
      lane, listPendingExecutions: async () => { if (lane === 'generation') generationPolls += 1; return []; },
      beginExecution: async () => { throw new Error('no pending actions'); },
      claimNext: async () => { throw new Error('no pending actions'); },
      settleCompleted: async () => {}, settleFailed: async () => {},
      renewExecution: async ({ execution }) => execution
    })),
    runAppServerAttempt: async () => { providerCalls += 1; },
    createPinAdapter: () => ({ supported: false }),
    resolveGeneratedImagesRoot: async () => path.join(root, 'generated'),
    createReceipt: () => ({ readSnapshot: async () => ({ ...identity, state: 'image_started',
      imageStartedAt: '2026-09-04T12:08:35.000Z', savedPath: null, pngSha256: null }) }),
    readForeignTerminalThread: async () => {
      sourceReads += 1;
      return sourceThreadResponse();
    },
    setTimer: () => ({ unref() {} }), clearTimer: () => {}
  });
  const admission = await coordinator.setProjectAdmission({
    projectId: 'current-project',
    state: 'open',
    operationId: 'test-open-after-source-history-recovery'
  });
  assert.equal(admission.status, 'open');
  const result = await coordinator.pollOnce();
  assert.notEqual(result.status, 'blocked', JSON.stringify(result));
  assert.ok(generationPolls > 0);
  assert.equal(sourceReads, 1);
  assert.equal(providerCalls, 0, 'the old failed request must never be rerun');
  assert.deepEqual(await readFile(capacityFile), before, 'old history and reservation remain byte-identical');
});

const waitFor = async (predicate, timeoutMs = 5_000) => {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('timed out waiting for coordinator');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

const withTestPublicationAuthority = async (_record, account, operation, options = {}) => {
  const permit = Object.freeze({
    state: 'publication_prepared',
    permitId: 'publication:test-permit',
    pngSha256: options.expectedPngSha256 ?? PNG_SHA,
    receiptSha256: 'e'.repeat(64),
    preparedAt: '2026-08-29T00:00:00.000Z'
  });
  options.onPermit?.(permit);
  const result = await operation(Object.freeze({
    ...account,
    publicationPermit: permit
  }));
  await options.completePublication?.(result);
  const settlement = Object.freeze({ grants: [] });
  options.onSettlement?.(settlement);
  return result;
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
    accountIdentityHash: ACCOUNT,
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
      settleCompleted: async ({ withProjectIntegrityClear, verifyFenceInTransaction }) => (
        withProjectIntegrityClear(async (publicationAuthority) => {
          await verifyFenceInTransaction(publicationAuthority);
          businessCommitAttempted = true;
        })
      )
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
    withProjectIntegrityClear: async () => {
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

test('live settlement rereads claim authority after entering the final project gate', async () => {
  const fence = {
    projectId: 'project-authority-race',
    lane: 'generation',
    executionId: `execution-${'a'.repeat(32)}`,
    slot: 1,
    claimId: 'claim-authority-race',
    nonce: 'nonce-authority-race',
    fenceEpoch: 0,
    runtimeGeneration: RUNTIME
  };
  const identity = {
    ...fence,
    projectRootIdentity: 'project-root-authority-race',
    threadId: null,
    turnId: null,
    itemId: null
  };
  const receiptSnapshot = {
    state: 'image_recorded',
    savedPath: 'C:\\generated\\authority-race.png',
    pngSha256: PNG_SHA
  };
  const errors = [];
  let businessCommitAttempted = false;
  let stableState = 'claimed';
  const record = {
    accountIdentityHash: ACCOUNT,
    fence,
    identity,
    execution: { projectId: fence.projectId, projectName: 'Authority race project' },
    claim: { queueItemKey: 'asset-authority-race' },
    staged: { input: [] },
    generatedImagesRoot: 'C:\\generated',
    sessionRoots: ['C:\\sessions'],
    authorities: {
      identity: { ...fence, projectRootIdentity: identity.projectRootIdentity },
      journal: {
        async advanceStable(_fence, nextState) {
          stableState = nextState;
          return { state: { stableState, overlay: null } };
        },
        async inspect() {
          return {
            state: { stableState, overlay: 'integrity_blocked' }
          };
        }
      },
      receipt: { readSnapshot: async () => receiptSnapshot }
    },
    port: {
      settleCompleted: async ({ withProjectIntegrityClear, verifyFenceInTransaction }) => (
        withProjectIntegrityClear(async (publicationAuthority) => {
          await verifyFenceInTransaction(publicationAuthority);
          businessCommitAttempted = true;
        })
      )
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
      threadId: 'thread-authority-race',
      turnId: 'turn-authority-race',
      itemId: 'item-authority-race',
      evidence: { savedPath: receiptSnapshot.savedPath },
      receipt: receiptSnapshot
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
    withProjectIntegrityClear: withTestPublicationAuthority
  });
  controller.routeGrants([{
    reservationToken: 'reservation-authority-race',
    identity
  }], {
    settleReservation: async () => { throw new Error('must not settle blocked authority'); }
  }, {
    accountIdentityHash: ACCOUNT,
    runtimeGeneration: RUNTIME
  });

  await waitFor(() => errors.length === 1);
  assert.equal(errors[0].code, 'IMAGEGEN_CLAIM_AUTHORITY_CHANGED_BEFORE_PUBLICATION');
  assert.equal(record.preparationState, 'protected_recovery');
  assert.equal(businessCommitAttempted, false);
});

for (const terminal of [false, true]) test(`a live provider failure hands off only verified terminal work (terminal: ${terminal})`, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-live-failed-handoff-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectId = 'live-failed-handoff', events = [], fenceLog = [], settled = [];
  await mkdir(path.join(root, 'projects', projectId), { recursive: true });
  const ports = ['generation', 'gallery-revision', 'gallery-derivation'].map(lane => makeLanePort({
    lane, root, events, fenceLog, settled, projects: lane === 'generation' ? [projectId] : [], claimsPerSlot: 1
  }));
  let finished = 0, receiptSnapshot = null, schedulerUnderTest, imagegenCalls = 0;
  ports[0].finishExecution = async () => { finished += 1; };
  const manager = createManager(events), admit = manager.withAccountScopedClientAdmission;
  manager.withAccountScopedClientAdmission = operation => admit((client, account) => operation({ ...client,
    readThread: async () => ({ thread: { id: receiptSnapshot.threadId, turns: [{
      id: receiptSnapshot.turnId, status: terminal ? 'completed' : 'inProgress',
      items: [{ type: 'imageGeneration', id: receiptSnapshot.itemId, status: 'failed', result: '', savedPath: null }]
    }] } })
  }, account));
  const coordinator = createImagegenProductionCoordinator({
    applicationStateRoot: root, codexAppServerManager: manager,
    managedCodexWorkspace: await createWorkspace(root, events), managedCodexThreadStartCoordinator: {}, lanePorts: ports,
    ...createAuthorities(events),
    createReceipt: () => ({ initializeClaim: async () => {}, readSnapshot: async () => receiptSnapshot }),
    runAppServerAttempt: async ({ claimIdentity, onTurnBound, onImageStarted }) => {
      imagegenCalls += 1;
      receiptSnapshot = { ...claimIdentity, state: 'image_started',
        threadId: 'live-thread', turnId: 'live-turn', itemId: 'live-item',
        imageStartedAt: '2026-08-29T00:00:00.000Z', savedPath: null, pngSha256: null };
      await onTurnBound(receiptSnapshot);
      await onImageStarted(receiptSnapshot);
      throw Object.assign(new Error('official non-quota failure'), { code: 'CODEX_IMAGEGEN_OFFICIAL_TERMINAL_UNCLASSIFIED' });
    },
    createPinAdapter: () => ({ supported: false }), resolveGeneratedImagesRoot: async () => path.join(root, 'generated'),
    openScheduler: async options => { schedulerUnderTest = await openImagegenGlobalScheduler(options); return schedulerUnderTest; },
    setTimer: () => ({ unref() {} }), clearTimer: () => {}
  });
  assert.notEqual((await coordinator.pollOnce()).status, 'blocked');
  await waitFor(() => coordinator.inspect().activeGrants === 0 && coordinator.inspect().lastError !== null);
  assert.equal(finished, terminal ? 1 : 0, 'failed no-image result must stop renewing the local execution lease');
  assert.equal(coordinator.listProjectClaims({ projectId })[0].preparationState, 'protected_recovery');
  assert.equal((await schedulerUnderTest.inspect()).reservations.length, 1, 'RecoveryPort still owns account release');
  assert.equal(imagegenCalls, 1);
  await coordinator.shutdown();
});

test('publication errors only persist a project gate for classified integrity conflicts', async (t) => {
  for (const { name, lane, reasonCode, projectBlocked } of [
    {
      name: 'generation-formal-conflict',
      lane: 'generation',
      reasonCode: 'FORMAL_OUTPUT_HASH_CONFLICT',
      projectBlocked: true
    },
    {
      name: 'derivation-receipt-conflict',
      lane: 'gallery-derivation',
      reasonCode: 'GALLERY_RECEIPT_CONFLICT',
      projectBlocked: true
    },
    {
      name: 'generation-runtime-change',
      lane: 'generation',
      reasonCode: 'IMAGEGEN_RUNTIME_CHANGED_BEFORE_PUBLICATION',
      projectBlocked: false
    },
    {
      name: 'generation-local-io',
      lane: 'generation',
      reasonCode: 'EIO',
      projectBlocked: false
    }
  ]) {
    await t.test(name, async (context) => {
      const root = await mkdtemp(path.join(os.tmpdir(), `imagegen-publication-error-${name}-`));
      context.after(() => rm(root, { recursive: true, force: true }));
      const projectId = `project-${name}`;
      const projectRoot = path.join(root, 'projects', projectId);
      const generatedRoot = path.join(root, 'generated-images');
      await Promise.all([
        mkdir(projectRoot, { recursive: true }),
        mkdir(generatedRoot, { recursive: true })
      ]);
      const events = [];
      const fenceLog = [];
      const settled = [];
      const ports = ['generation', 'gallery-revision', 'gallery-derivation'].map(
        (candidateLane) => makeLanePort({
          lane: candidateLane,
          root,
          events,
          fenceLog,
          settled,
          projects: candidateLane === lane ? [projectId] : [],
          claimsPerSlot: 1
        })
      );
      const conflictingPort = ports.find((port) => port.lane === lane);
      conflictingPort.settleCompleted = ({ withProjectIntegrityClear }) => (
        withProjectIntegrityClear(async () => {
          const error = new Error(`injected ${reasonCode}`);
          error.code = reasonCode;
          error.reasonCode = reasonCode;
          throw error;
        })
      );
      const gateFile = path.join(root, `project-integrity-${name}.json`);
      const projectIntegrityGate = createImagegenProductionProjectIntegrityGate({
        storeFile: gateFile
      });
      const authorities = createAuthorities(events);
      let journalClaim = null;
      let schedulerUnderTest = null;
      let identityCounter = 0;
      const coordinator = createImagegenProductionCoordinator({
        applicationStateRoot: root,
        codexAppServerManager: createManager(events),
        managedCodexWorkspace: await createWorkspace(root, events),
        managedCodexThreadStartCoordinator: { kind: 'test-thread-start-coordinator' },
        lanePorts: ports,
        runAppServerAttempt: async ({ claimIdentity, onTurnBound, onImageStarted }) => {
          const threadId = `thread-${claimIdentity.claimId}`;
          const turnId = `turn-${claimIdentity.claimId}`;
          const itemId = `item-${claimIdentity.claimId}`;
          const savedPath = path.join(generatedRoot, `${claimIdentity.claimId}.png`);
          await onTurnBound({ threadId, turnId });
          await onImageStarted({ threadId, turnId, itemId });
          return {
            threadId,
            turnId,
            itemId,
            evidence: { savedPath },
            receipt: { state: 'image_recorded', savedPath, pngSha256: PNG_SHA }
          };
        },
        createPinAdapter: () => ({ supported: false }),
        resolveGeneratedImagesRoot: async () => generatedRoot,
        projectIntegrityGate,
        openScheduler: async (options) => {
          schedulerUnderTest = await openImagegenGlobalScheduler(options);
          return schedulerUnderTest;
        },
        ...authorities,
        createJournal: () => ({
          async initializeClaim({ fence }) {
            events.push(`journal/init:${fence.claimId}`);
            journalClaim = {
              fence,
              state: { stableState: 'claimed', overlay: null },
              overlayDiagnostic: null
            };
            return structuredClone(journalClaim);
          },
          async advanceStable(fence, stableState) {
            events.push(`journal/${stableState}:${fence.claimId}`);
            journalClaim = {
              ...journalClaim,
              state: { ...journalClaim.state, stableState }
            };
            return structuredClone(journalClaim);
          },
          async inspect() {
            return structuredClone(journalClaim);
          },
          async applyOverlay(fence, overlay, overlayDiagnostic) {
            events.push(`journal/${overlay}:${fence.claimId}`);
            journalClaim = {
              ...journalClaim,
              state: { ...journalClaim.state, overlay },
              overlayDiagnostic: structuredClone(overlayDiagnostic)
            };
            return structuredClone(journalClaim);
          },
          async retire(fence) {
            events.push(`journal/retired:${fence.claimId}`);
          }
        }),
        createClaimId: () => `claim-conflict-${++identityCounter}`,
        createNonce: () => `nonce-conflict-${identityCounter}`,
        setTimer: () => ({ unref() {} }),
        clearTimer: () => {},
        now: () => new Date('2026-08-29T00:00:00.000Z')
      });

      const first = await coordinator.pollOnce();
      assert.notEqual(first.status, 'blocked', JSON.stringify(first));
      await waitFor(() => coordinator.inspect().lastError?.code === reasonCode);
      const reopenedGate = createImagegenProductionProjectIntegrityGate({
        storeFile: gateFile
      });
      if (projectBlocked) {
        assert.equal(
          coordinator.inspect().projectClaimingStates[projectId],
          'project_integrity_blocked'
        );
        assert.equal(await projectIntegrityGate.readProjectGate({ projectId }), true);
        assert.equal(await reopenedGate.readProjectGate({ projectId }), true);
        assert.equal(journalClaim.state.overlay, 'integrity_blocked');
        assert.equal(journalClaim.overlayDiagnostic.reasonCode, reasonCode);
        assert.equal(journalClaim.overlayDiagnostic.observedAt, '2026-08-29T00:00:00.000Z');
      } else {
        assert.equal(coordinator.inspect().projectClaimingStates[projectId], undefined);
        assert.equal(await projectIntegrityGate.readProjectGate({ projectId }), false);
        assert.equal(await reopenedGate.readProjectGate({ projectId }), false);
        assert.equal(journalClaim.state.overlay, null);
        assert.equal((await schedulerUnderTest.inspect()).reservations.length, 1);
      }
      assert.equal(settled.length, 0);
      await coordinator.shutdown();
    });
  }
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
  const receiptSnapshot = {
    state: 'image_recorded',
    savedPath: 'C:\\generated-images\\paused-drain.png',
    pngSha256: PNG_SHA
  };
  const record = {
    accountIdentityHash: ACCOUNT,
    port: {
      settleCompleted: async ({ generatedPath, pngSha256, withProjectIntegrityClear, verifyFenceInTransaction }) => (
        withProjectIntegrityClear(async (publicationAuthority) => {
          await verifyFenceInTransaction(publicationAuthority);
          return {
            committed: true,
            pngSha256,
            recoveryJournalEvidence: {
              stagedPath: generatedPath,
              pngSha256
            },
            publicationEvidence: { lane: 'generation' }
          };
        })
      )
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
    staged: {
      input: [],
      promptSha256: '7'.repeat(64),
      sourceImageFingerprint: null,
      referenceFingerprints: []
    },
    generatedImagesRoot: 'C:\\generated-images',
    sessionRoots: ['C:\\sessions'],
    authorities: {
      identity,
      journal: {
        advanceStable: async () => {},
        advanceStableSequence: async () => {},
        inspect: async () => ({
          state: { stableState: 'image_recorded', overlay: null }
        })
      },
      receipt: { readSnapshot: async () => structuredClone(receiptSnapshot) }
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
        receipt: receiptSnapshot,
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
    withProjectIntegrityClear: withTestPublicationAuthority
  });
  const scheduler = {
    bindTurnIdentity: async ({ turnIdentity }) => ({
      reservation: { identity: { ...identity, ...turnIdentity } }
    }),
    bindImageIdentity: async ({ turnBoundIdentity, itemIdentity }) => ({
      reservation: { identity: { ...turnBoundIdentity, ...itemIdentity } }
    }),
    settleReservation: async () => ({ grants: [] }),
    acknowledgePublicationPermit: async () => ({ status: 'acknowledged' }),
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
      settleCompleted: async ({ generatedPath, pngSha256, withProjectIntegrityClear, verifyFenceInTransaction }) => (
        withProjectIntegrityClear(async (publicationAuthority) => {
          await verifyFenceInTransaction(publicationAuthority);
          return {
            committed: true,
            pngSha256,
            recoveryJournalEvidence: {
              stagedPath: generatedPath,
              pngSha256
            },
            publicationEvidence: { lane: 'generation' }
          };
        })
      )
    },
    execution: {
      projectId: fence.projectId,
      projectName: 'Closed finish recovery',
      executionId: fence.executionId
    },
    executionKey: 'generation\0closed-finish-recovery',
    fence,
    identity,
    accountIdentityHash: ACCOUNT,
    claim: { queueItemKey: 'asset-closed-finish-recovery' },
    staged: {
      input: [],
      promptSha256: '7'.repeat(64),
      sourceImageFingerprint: null,
      referenceFingerprints: []
    },
    generatedImagesRoot: 'C:\\generated-images',
    sessionRoots: ['C:\\sessions'],
    authorities: {
      identity,
      journal: {
        advanceStable: async () => {},
        advanceStableSequence: async () => {},
        inspect: async () => ({ state: { stableState: 'image_recorded', overlay: null } })
      },
      receipt: {
        readSnapshot: async () => ({
          state: 'image_recorded',
          savedPath: 'C:\\generated-images\\closed.png',
          pngSha256: PNG_SHA
        })
      }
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
    verifyProjectGateInTransaction: async () => true,
    withProjectIntegrityClear: withTestPublicationAuthority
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
    acknowledgePublicationPermit: async () => ({ status: 'acknowledged' }),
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
  assert.equal(finishAttempts, 1, JSON.stringify(errors));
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
    settleCompleted: async () => ({ pngSha256: PNG_SHA }),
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
    settleCompleted: async () => ({ pngSha256: PNG_SHA }),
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
    settleCompleted: async () => ({ pngSha256: PNG_SHA }),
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
    settleCompleted: async () => ({ pngSha256: PNG_SHA }),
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
    settleCompleted: async () => ({ pngSha256: PNG_SHA }),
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
    settleCompleted: async () => ({ pngSha256: PNG_SHA }),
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

const createAuthorities = (events) => {
  const journals = new Map();
  const receipts = new Map();
  return {
    createJournal: () => ({
      initializeClaim: async ({ fence }) => {
        journals.set(fence.claimId, {
          state: { stableState: 'reserved', overlay: null },
          overlayDiagnostic: null
        });
        events.push(`journal/init:${fence.claimId}`);
      },
      advanceStable: async (fence, state, diagnostic = {}) => {
        const current = journals.get(fence.claimId);
        const next = {
          ...current,
          state: { stableState: state, overlay: current?.state?.overlay ?? null }
        };
        journals.set(fence.claimId, next);
        if (state === 'image_recorded') {
          receipts.set(fence.claimId, {
            state,
            savedPath: diagnostic.savedPath,
            pngSha256: diagnostic.pngSha256
          });
        }
        events.push(`journal/${state}:${fence.claimId}`);
        return next;
      },
      advanceStableSequence: async (fence, entries) => {
        let current = journals.get(fence.claimId);
        for (const { state, evidenceSummary } of entries) {
          current = {
            ...current,
            state: { stableState: state, overlay: current?.state?.overlay ?? null }
          };
          journals.set(fence.claimId, current);
          if (state === 'completed') {
            assert.equal(evidenceSummary.pngSha256, PNG_SHA);
          }
        }
        events.push(`journal/sequence:${fence.claimId}`);
        return current;
      },
      applyOverlay: async (fence, state, diagnostic = {}) => {
        const current = journals.get(fence.claimId);
        const next = {
          ...current,
          state: { stableState: current?.state?.stableState ?? 'reserved', overlay: state },
          overlayDiagnostic: diagnostic
        };
        journals.set(fence.claimId, next);
        events.push(`journal/${state}:${fence.claimId}`);
        return next;
      },
      inspect: async (fence) => journals.get(fence.claimId) ?? null,
      retire: async (fence) => { events.push(`journal/retired:${fence.claimId}`); }
    }),
    createReceipt: () => {
      let claimId = null;
      return {
        initializeClaim: async ({ identity }) => {
          claimId = identity.claimId;
          events.push(`receipt/init:${identity.claimId}`);
        },
        readSnapshot: async () => receipts.get(claimId) ?? null,
        retire: async ({ identity }) => { events.push(`receipt/retired:${identity.claimId}`); }
      };
    }
  };
};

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
    settleCompleted: async ({
      execution,
      claimFence,
      generatedPath,
      pngSha256,
      withProjectIntegrityClear,
      verifyFenceInTransaction
    }) => withProjectIntegrityClear(async (publicationAuthority) => {
      await verifyFenceInTransaction(publicationAuthority);
      assert.equal(claimFence.projectId, execution.projectId);
      assert.equal(claimFence.lane, lane);
      assert.equal(pngSha256, PNG_SHA);
      assert.match(generatedPath, /generated-[^.]+\.png$/u);
      settled.push(`${execution.projectId}:${lane}`);
      events.push(`settled:${execution.projectId}:${lane}:${claimFence.claimId}`);
      return {
        committed: true,
        projectId: execution.projectId,
        lane,
        pngSha256,
        recoveryJournalEvidence: {
          stagedPath: generatedPath,
          pngSha256
        },
        publicationEvidence: { lane }
      };
    }),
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
      preparePublicationPermit: scheduler.preparePublicationPermit,
      commitPublicationPermit: scheduler.commitPublicationPermit,
      failPublicationPermit: scheduler.failPublicationPermit,
      acknowledgePublicationPermit: scheduler.acknowledgePublicationPermit,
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
    projectIntegrityGate: createImagegenProductionProjectIntegrityGate({
      storeFile: path.join(root, 'fair-project-integrity.json')
    }),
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
  assert.equal(
    events.filter((entry) => entry.startsWith('journal/sequence:')).length,
    settled.length,
    'each live publication must persist its four final phases in one journal transaction'
  );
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
    projectIntegrityGate: createImagegenProductionProjectIntegrityGate({
      storeFile: path.join(root, 'shutdown-project-integrity.json')
    }),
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
  const projectIntegrityGate = createImagegenProductionProjectIntegrityGate({
    storeFile: path.join(root, 'provider-limit-project-integrity.json')
  });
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
      preparePublicationPermit: scheduler.preparePublicationPermit,
      commitPublicationPermit: async (input) => {
        settlementOutcomes.push(input.outcome);
        return scheduler.commitPublicationPermit(input);
      },
      failPublicationPermit: scheduler.failPublicationPermit,
      acknowledgePublicationPermit: scheduler.acknowledgePublicationPermit,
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
      error.code = 'PROVIDER_RATE_LIMIT';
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
    projectIntegrityGate,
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
  assert.equal(schedulerSnapshot.reservations.length, 0);
  for (const projectId of projects) {
    assert.equal(await projectIntegrityGate.readProjectGate({ projectId }), false);
  }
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
    settleCompleted: async () => ({ pngSha256: PNG_SHA }),
    settleFailed: async () => {},
    renewExecution: async ({ execution }) => execution,
    finishExecution: async () => {}
  };
  const idlePort = (lane) => ({
    lane,
    listPendingExecutions: async () => [],
    beginExecution: async () => { throw new Error('must not begin idle lane'); },
    claimNext: async () => { throw new Error('must not claim idle lane'); },
    settleCompleted: async () => ({ pngSha256: PNG_SHA }),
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
    settleCompleted: async () => ({ pngSha256: PNG_SHA }),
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
    settleCompleted: async () => ({ pngSha256: PNG_SHA }),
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
    settleCompleted: async ({
      generatedPath,
      pngSha256,
      withProjectIntegrityClear,
      verifyFenceInTransaction
    }) => withProjectIntegrityClear(async (publicationAuthority) => {
      await verifyFenceInTransaction(publicationAuthority);
      attemptSettled.resolve();
      return {
        committed: true,
        pngSha256,
        recoveryJournalEvidence: {
          stagedPath: generatedPath,
          pngSha256
        },
        publicationEvidence: { lane: 'generation' }
      };
    }),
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
    projectIntegrityGate: createImagegenProductionProjectIntegrityGate({
      storeFile: path.join(root, 'lease-renew-project-integrity.json')
    }),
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
