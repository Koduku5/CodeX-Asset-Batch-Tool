import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createImagegenProductionRuntime
} from '../src/server/imagegen-production-runtime.mjs';
import {
  createQuarantinedResult,
  quarantinedResultSha256
} from '../src/server/builtin-generation/quarantined-result-contract.mjs';

const makeRuntime = () => {
  const calls = [];
  const coordinator = {
    listProjectClaims: () => [],
    withRecoveryPublicationAuthority: async ({ operation }) => ({
      publicationResult: await operation({
        accountIdentityHash: 'a'.repeat(64),
        runtimeGeneration: 'b'.repeat(32),
        publicationPermit: Object.freeze({ pngSha256: 'c'.repeat(64) })
      }),
      capacityReleased: true
    }),
    withQuarantinedRecoveryPublicationAuthority: async () => { throw new Error('unused'); },
    acknowledgeRecoveryPublication: async () => ({ status: 'acknowledged' }),
    acknowledgeQuarantinedRecoveryPublication: async () => ({ status: 'acknowledged' }),
    activateDirectedRetry: async () => ({ status: 'activated' }),
    retireQuarantinedRecoveryAuthority: async () => ({ status: 'retired' }),
    releaseRecoveryClaim: async () => false,
    setProjectClaimingState: (input) => { calls.push(['claiming', input]); },
    setProjectAdmission: async (input) => { calls.push(['admission', input]); },
    interruptProject: async (input) => { calls.push(['interrupt', input]); return []; }
  };
  const runtime = createImagegenProductionRuntime({
    coordinator,
    codexAppServerManager: {
      withAccountScopedClientAdmission: async (operation) => operation({}, {
        accountIdentityHash: 'a'.repeat(64),
        runtimeGeneration: 'b'.repeat(32)
      })
    },
    managedCodexWorkspace: { prepareClaimStaging: async () => {} },
    projectIntegrityGate: {
      readProjectGate: async () => false,
      withProjectIntegrityClear: async (_input, operation) => operation(),
      blockProject: async () => true,
      clearAfterVerifiedRecheck: async () => true
    },
    resolveProjectRecord: async (projectId) => ({
      identity: `root:${projectId}`
    }),
    now: () => new Date('2026-08-29T00:00:00.000Z')
  });
  return { runtime, calls };
};

test('production generation control closes and reopens exact project admission after drain', async () => {
  const { runtime, calls } = makeRuntime();
  const executionId = `execution-${'1'.repeat(32)}`;
  const control = await runtime.resolveGenerationControl({
    projectId: 'project-a',
    expectedExecutionId: executionId
  });
  assert.deepEqual(control.scope, {
    projectRootIdentity: 'root:project-a',
    projectId: 'project-a',
    lane: 'generation',
    executionId
  });
  const paused = await control.reconcile({
    mode: 'pause',
    startedAt: null,
    deadlineAt: null,
    observedAt: '2026-08-29T00:00:00.000Z'
  });
  assert.equal(paused.state, 'recovered');
  assert.deepEqual(calls.map(([kind, input]) => [kind, input.state]), [
    ['admission', 'paused']
  ]);
  await control.resumeGeneration();
  assert.equal(calls.at(-1)[1].state, 'open');
});

test('production generation control carries the durable supervisor revision to admission', async () => {
  const { runtime, calls } = makeRuntime();
  const runId = `builtin-run-${'c'.repeat(32)}`;
  const generationControlFence = { runId, revision: 7, desiredState: 'paused' };
  const control = await runtime.resolveGenerationControl({
    projectId: 'project-a',
    expectedExecutionId: `execution-${'7'.repeat(32)}`,
    generationControlFence
  });

  await control.reconcile({
    mode: 'pause',
    startedAt: null,
    deadlineAt: null,
    observedAt: '2026-08-29T00:00:00.000Z'
  });

  assert.deepEqual(calls[0][1].generationControlFence, generationControlFence);
});

test('production generation control can close new claims before rebuild snapshot work', async () => {
  const { runtime, calls } = makeRuntime();
  const control = await runtime.resolveGenerationControl({
    projectId: 'project-a',
    expectedExecutionId: `execution-${'3'.repeat(32)}`
  });
  assert.deepEqual(await control.stopNewClaims({
    operationId: 'rebuild-preparing:project-a:old-run:new-run'
  }), { closed: true });
  assert.deepEqual(calls, [[
    'admission',
    {
      projectId: 'project-a',
      state: 'cancelling',
      operationId: 'rebuild-preparing:project-a:old-run:new-run'
    }
  ]]);
});

test('production cancellation interrupts the bound execution before closing admission', async () => {
  const { runtime, calls } = makeRuntime();
  const executionId = `execution-${'2'.repeat(32)}`;
  const control = await runtime.resolveGenerationControl({
    projectId: 'project-a',
    expectedExecutionId: executionId
  });
  const cancelled = await control.reconcile({
    mode: 'cancel',
    startedAt: '2026-08-29T00:00:00.000Z',
    deadlineAt: '2026-08-29T00:01:00.000Z',
    observedAt: '2026-08-29T00:00:30.000Z'
  });
  assert.equal(cancelled.state, 'recovered');
  assert.deepEqual(calls.map(([kind]) => kind), ['admission', 'interrupt', 'admission']);
  assert.equal(calls[0][1].state, 'cancelling');
  assert.equal(calls[1][1].executionId, executionId);
  assert.equal(calls[2][1].state, 'cancelled');
});

test('project integrity recovery remains blocked even with active claims past the deadline', async () => {
  const executionId = `execution-${'6'.repeat(32)}`;
  const admissions = [];
  let released = 0;
  const record = {
    retained: false,
    preparationState: 'protected_recovery',
    fence: { projectId: 'project-a', executionId, lane: 'generation' },
    execution: { projectRootIdentity: 'root:project-a' },
    authorities: null
  };
  const runtime = createImagegenProductionRuntime({
    coordinator: {
      listProjectClaims: () => [record],
      withRecoveryPublicationAuthority: async () => { throw new Error('unused'); },
      withQuarantinedRecoveryPublicationAuthority: async () => { throw new Error('unused'); },
      acknowledgeRecoveryPublication: async () => ({ status: 'acknowledged' }),
      acknowledgeQuarantinedRecoveryPublication: async () => ({ status: 'acknowledged' }),
      activateDirectedRetry: async () => ({ status: 'activated' }),
      retireQuarantinedRecoveryAuthority: async () => ({ status: 'retired' }),
      releaseRecoveryClaim: async () => { released += 1; return true; },
      setProjectClaimingState: () => {},
      setProjectAdmission: async (input) => { admissions.push(input); },
      interruptProject: async () => []
    },
    codexAppServerManager: {
      withAccountScopedClientAdmission: async (operation) => operation({}, {
        accountIdentityHash: 'a'.repeat(64),
        runtimeGeneration: 'b'.repeat(32)
      })
    },
    managedCodexWorkspace: { prepareClaimStaging: async () => {} },
    projectIntegrityGate: {
      readProjectGate: async () => true,
      withProjectIntegrityClear: async (_input, operation) => operation(),
      blockProject: async () => true,
      clearAfterVerifiedRecheck: async () => true
    },
    resolveProjectRecord: async () => ({ identity: 'root:project-a' }),
    now: () => new Date('2026-08-29T00:02:00.000Z')
  });
  const control = await runtime.resolveGenerationControl({
    projectId: 'project-a', expectedExecutionId: executionId
  });
  const result = await control.reconcile({
    mode: 'cancel',
    startedAt: '2026-08-29T00:00:00.000Z',
    deadlineAt: '2026-08-29T00:01:00.000Z',
    observedAt: '2026-08-29T00:02:00.000Z'
  });

  assert.equal(result.state, 'project_integrity_blocked');
  assert.equal(result.projectIntegrityBlocked, true);
  assert.equal(released, 0);
  assert.equal(admissions.at(-1).state, 'project_integrity_blocked');
  assert.equal(admissions.some(({ state }) => state === 'cancelled'), false);
});

test('cancellation deadline retires a pre-authority local claim instead of skipping it', async () => {
  const executionId = `execution-${'4'.repeat(32)}`;
  const fence = {
    projectId: 'project-a',
    lane: 'generation',
    executionId,
    slot: 1,
    claimId: 'claim-pre-authority',
    nonce: 'nonce-pre-authority',
    fenceEpoch: 0,
    runtimeGeneration: 'b'.repeat(32)
  };
  const settled = [];
  const released = [];
  const record = {
    fullFence: { accountIdentityHash: 'a'.repeat(64) },
    fence,
    execution: {
      projectId: 'project-a',
      projectRootIdentity: 'root:project-a',
      executionId
    },
    claim: { queueItemKey: 'asset-a' },
    retained: false,
    preparationState: 'protected_recovery',
    authorities: null,
    port: {
      settleIsolated: async (input) => { settled.push(input); }
    }
  };
  const coordinator = {
    listProjectClaims: () => [record],
    withRecoveryPublicationAuthority: async () => { throw new Error('unused'); },
    withQuarantinedRecoveryPublicationAuthority: async () => { throw new Error('unused'); },
    acknowledgeRecoveryPublication: async () => ({ status: 'acknowledged' }),
    acknowledgeQuarantinedRecoveryPublication: async () => ({ status: 'acknowledged' }),
    activateDirectedRetry: async () => ({ status: 'activated' }),
    retireQuarantinedRecoveryAuthority: async () => ({ status: 'retired' }),
    releaseRecoveryClaim: async (input) => { released.push(input); return true; },
    setProjectClaimingState: () => {},
    setProjectAdmission: async () => {},
    interruptProject: async () => []
  };
  const runtime = createImagegenProductionRuntime({
    coordinator,
    codexAppServerManager: {
      withAccountScopedClientAdmission: async (operation) => operation({}, {
        accountIdentityHash: 'a'.repeat(64),
        runtimeGeneration: 'b'.repeat(32)
      })
    },
    managedCodexWorkspace: { prepareClaimStaging: async () => {} },
    projectIntegrityGate: {
      readProjectGate: async () => false,
      withProjectIntegrityClear: async (_input, operation) => operation(),
      blockProject: async () => true,
      clearAfterVerifiedRecheck: async () => true
    },
    resolveProjectRecord: async () => ({ identity: 'root:project-a' }),
    now: () => new Date('2026-08-29T00:01:01.000Z')
  });
  const control = await runtime.resolveGenerationControl({
    projectId: 'project-a',
    expectedExecutionId: executionId
  });
  const result = await control.reconcile({
    mode: 'cancel',
    startedAt: '2026-08-29T00:00:00.000Z',
    deadlineAt: '2026-08-29T00:01:00.000Z',
    observedAt: '2026-08-29T00:01:01.000Z'
  });
  assert.equal(result.state, 'no_trusted_image');
  assert.equal(settled.length, 1);
  assert.equal(released.length, 1);
  assert.equal(released[0].fullFence.claimId, fence.claimId);
});

test('Gallery reconciliation is inert for live snapshots without protected claims', async () => {
  const { runtime } = makeRuntime();
  let consumed = 0;
  await runtime.reconcileGallerySnapshot({
    projectId: 'project-a',
    batches: [{ batchId: `rev-batch-${'3'.repeat(32)}` }],
    consume: async () => { consumed += 1; }
  });
  assert.equal(consumed, 0);
});

test('production discard creates and activates one durable directed replacement fence', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'imagegen-runtime-directed-retry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourcePath = path.join(root, 'quarantined.png');
  const png = Buffer.from('89504e470d0a1a0a00000000', 'hex');
  const pngSha256 = createHash('sha256').update(png).digest('hex');
  await writeFile(sourcePath, png);
  const fence = {
    projectId: 'project-a',
    lane: 'generation',
    executionId: 'execution-a',
    slot: 1,
    claimId: 'claim-a',
    nonce: 'nonce-a',
    fenceEpoch: 0,
    runtimeGeneration: 'b'.repeat(32)
  };
  const fullFence = {
    accountIdentityHash: 'a'.repeat(64),
    projectRootIdentity: 'root:project-a',
    ...fence
  };
  const diagnostic = {
    reasonCode: 'PNG_SHA256_MISMATCH',
    message: 'exact claim-local quarantine',
    observedAt: '2026-08-30T00:00:00.000Z'
  };
  let oldClaim = {
    queueItemKey: 'asset-a',
    fence,
    state: { stableState: 'image_recorded', overlay: 'integrity_blocked' },
    promptSha256: 'd'.repeat(64),
    sourceImageFingerprint: null,
    referenceFingerprints: [],
    overlayDiagnostic: diagnostic,
    integrityBlockId: 'e'.repeat(64),
    integrityDispositions: []
  };
  let replacementClaim = null;
  const journal = {
    projectId: fence.projectId,
    lane: fence.lane,
    projectRootIdentity: fullFence.projectRootIdentity,
    async inspect(expectedFence) {
      return expectedFence.claimId === fence.claimId ? oldClaim : replacementClaim;
    },
    async discardIntegrityBlock(_expectedFence, input) {
      replacementClaim = {
        ...input.replacement,
        state: { stableState: 'claimed', overlay: null },
        overlayDiagnostic: null,
        integrityBlockId: null,
        integrityDispositions: [],
        replacementOf: { fence, blockId: oldClaim.integrityBlockId }
      };
      oldClaim = {
        ...oldClaim,
        state: { ...oldClaim.state, overlay: 'retired' },
        overlayDiagnostic: input.retirementDiagnostic,
        integrityBlockId: null,
        integrityDispositions: [{
          action: input.action,
          requeue: input.requeue,
          blockedDiagnostic: diagnostic,
          evidenceSummary: input.evidenceSummary,
          replacementFence: input.replacement.fence,
          resolvedAt: input.retirementDiagnostic.observedAt
        }]
      };
      return { retiredClaim: oldClaim, replacementClaim };
    }
  };
  const receipt = {
    readSnapshot: async () => ({
      state: 'image_recorded',
      ...fence,
      projectRootIdentity: fullFence.projectRootIdentity,
      promptSha256: oldClaim.promptSha256,
      sourceImageFingerprint: null,
      referenceFingerprints: [],
      savedPath: sourcePath,
      pngSha256,
      threadId: 'thread-a',
      turnId: 'turn-a',
      itemId: 'item-a'
    })
  };
  const activated = [];
  const retired = [];
  const record = {
    fullFence,
    fence,
    execution: {
      projectRootIdentity: fullFence.projectRootIdentity,
      projectRoot: root,
      projectId: fence.projectId,
      executionId: fence.executionId,
      lane: fence.lane,
      workerCount: 1
    },
    claim: { queueItemKey: 'asset-a' },
    generatedImagesRoot: root,
    sessionRoots: [],
    preparationState: 'protected_recovery',
    authorities: { journal, receipt, identity: { ...fence, projectRootIdentity: fullFence.projectRootIdentity } },
    port: {}
  };
  const coordinator = {
    listProjectClaims: () => [record],
    withRecoveryPublicationAuthority: async () => { throw new Error('unused'); },
    withQuarantinedRecoveryPublicationAuthority: async () => { throw new Error('unused'); },
    acknowledgeRecoveryPublication: async () => ({ status: 'acknowledged' }),
    acknowledgeQuarantinedRecoveryPublication: async () => ({ status: 'acknowledged' }),
    activateDirectedRetry: async (input) => { activated.push(input); return { status: 'activated' }; },
    retireQuarantinedRecoveryAuthority: async (input) => {
      retired.push(input);
      return { status: 'retired' };
    },
    releaseRecoveryClaim: async () => true,
    setProjectClaimingState: () => {},
    setProjectAdmission: async () => {},
    interruptProject: async () => []
  };
  const runtime = createImagegenProductionRuntime({
    coordinator,
    codexAppServerManager: {
      withAccountScopedClientAdmission: async (operation) => operation({}, {
        accountIdentityHash: fullFence.accountIdentityHash,
        runtimeGeneration: fence.runtimeGeneration
      })
    },
    managedCodexWorkspace: {
      async prepareClaimStaging({ claimId }) {
        const stagingPath = path.join(root, 'managed', claimId);
        await mkdir(stagingPath, { recursive: true });
        return { stagingPath };
      }
    },
    projectIntegrityGate: {
      readProjectGate: async () => false,
      withProjectIntegrityClear: async (_scope, operation) => operation(),
      clearAfterVerifiedRecheck: async () => false,
      blockProject: async () => true
    },
    resolveProjectRecord: async () => ({ identity: fullFence.projectRootIdentity })
  });
  const quarantinedResult = createQuarantinedResult({
    claimId: fence.claimId,
    executionId: fence.executionId,
    lane: fence.lane,
    assetKey: 'asset-a',
    reasonCode: diagnostic.reasonCode,
    message: diagnostic.message,
    generatedImagePath: sourcePath,
    pngSha256,
    threadId: 'thread-a',
    turnId: 'turn-a',
    itemId: 'item-a',
    createdAt: diagnostic.observedAt
  });
  const result = await runtime.discardQuarantinedResult({
    projectId: fence.projectId,
    claimId: fence.claimId,
    quarantinedResult,
    requeue: true
  });
  assert.equal(result.targetedRetryQueued, true);
  assert.equal(activated.length, 1);
  assert.equal(retired.length, 1);
  assert.equal(activated[0].replacementClaim.fence.fenceEpoch, 1);
  assert.notEqual(activated[0].replacementClaim.fence.claimId, fence.claimId);
  assert.notEqual(activated[0].replacementClaim.fence.nonce, fence.nonce);
});

test('completed restart re-enters the exact lane transaction before finalizing its permit', async (context) => {
  for (const scenario of [
    { label: 'generation', lane: 'generation', quarantined: false },
    { label: 'gallery-revision', lane: 'gallery-revision', quarantined: false },
    { label: 'generation quarantine permit replay', lane: 'generation', quarantined: true }
  ]) {
    await context.test(scenario.label, async () => {
      const { lane, quarantined } = scenario;
      const pngSha256 = 'c'.repeat(64);
      const accountIdentityHash = 'a'.repeat(64);
      const runtimeGeneration = 'b'.repeat(32);
      const projectRootIdentity = `root:${lane}`;
      const executionId = `execution-completed-${lane}`;
      const claimId = `claim-completed-${lane}`;
      const nonce = `nonce-completed-${lane}`;
      const stagedPath = `C:\\claim-staging\\${lane}\\generated-output.png`;
      const savedPath = `C:\\codex-generated\\${lane}.png`;
      const fullFence = Object.freeze({
        accountIdentityHash,
        projectRootIdentity,
        projectId: 'project-completed-replay',
        lane,
        executionId,
        slot: 1,
        claimId,
        nonce,
        fenceEpoch: 4,
        runtimeGeneration
      });
      const claimFence = Object.freeze(Object.fromEntries(
        Object.entries(fullFence).filter(([key]) => ![
          'accountIdentityHash', 'projectRootIdentity'
        ].includes(key))
      ));
      const sourceImageFingerprint = Object.freeze({
        byteLength: 17,
        sha256: 'd'.repeat(64)
      });
      const referenceFingerprints = Object.freeze([]);
      const imageRecorded = Object.freeze({
        threadId: 'thread-completed-replay',
        turnId: 'turn-completed-replay',
        itemId: 'item-completed-replay',
        savedPath,
        pngSha256
      });
      const phaseEvidence = [
        ['invocation_registered', {}],
        ['turn_started', {}],
        ['image_started', {}],
        ['image_recorded', imageRecorded],
        ['staged', { stagedPath, pngSha256 }],
        ['evidence_verified', {
          threadId: imageRecorded.threadId,
          turnId: imageRecorded.turnId,
          itemId: imageRecorded.itemId,
          promptSha256: 'e'.repeat(64),
          sourceImageFingerprint,
          referenceFingerprints,
          stagedPath,
          pngSha256
        }],
        ['publishing', {}],
        ['completed', {}]
      ].map(([stableState, evidenceSummary]) => Object.freeze({
        stableState,
        evidenceSummary: Object.freeze(evidenceSummary),
        observedAt: '2026-08-29T00:00:00.000Z'
      }));
      const claim = Object.freeze({
        promptSha256: 'e'.repeat(64),
        sourceImageFingerprint,
        referenceFingerprints,
        state: Object.freeze({ stableState: 'completed', overlay: null }),
        phaseEvidence: Object.freeze(phaseEvidence)
      });
      const receiptSnapshot = Object.freeze({
        ...Object.fromEntries(Object.entries(fullFence).filter(([key]) => (
          key !== 'accountIdentityHash'
        ))),
        stableState: 'image_recorded',
        promptSha256: claim.promptSha256,
        sourceImageFingerprint,
        referenceFingerprints,
        ...imageRecorded,
        revisedPrompt: 'exact completed replay prompt',
        imageCompletedAt: '2026-08-29T00:00:00.000Z'
      });
      const quarantinedResult = quarantined
        ? createQuarantinedResult({
            claimId,
            executionId,
            lane,
            assetKey: 'asset-completed-replay',
            reasonCode: 'PNG_SHA256_MISMATCH',
            message: 'exact quarantined replay',
            generatedImagePath: savedPath,
            pngSha256,
            threadId: imageRecorded.threadId,
            turnId: imageRecorded.turnId,
            itemId: imageRecorded.itemId,
            createdAt: '2026-08-29T00:00:00.000Z'
          })
        : null;
      const calls = {
        inspections: 0,
        laneCommits: 0,
        laneFenceVerifications: 0,
        ordinaryAuthorities: 0,
        quarantineAuthorities: 0,
        acknowledgements: 0,
        releases: 0
      };
      const journal = Object.freeze({
        projectId: fullFence.projectId,
        lane,
        projectRootIdentity,
        inspect: async () => claim,
        advanceStable: async () => { throw new Error('completed replay must not rewrite journal'); },
        applyOverlay: async () => { throw new Error('unexpected overlay'); },
        clearRecoverableOverlay: async () => { throw new Error('unexpected overlay clear'); },
        resolveIntegrityBlock: async () => { throw new Error('unexpected block resolution'); }
      });
      const receipt = Object.freeze({
        readSnapshot: async () => receiptSnapshot,
        bindTurn: async () => { throw new Error('unexpected receipt mutation'); },
        bindImageStarted: async () => { throw new Error('unexpected receipt mutation'); },
        recordImageCompleted: async () => { throw new Error('unexpected receipt mutation'); }
      });
      const record = {
        fullFence,
        fence: claimFence,
        execution: {
          projectId: fullFence.projectId,
          projectRoot: 'C:\\project-completed-replay',
          projectRootIdentity,
          executionId,
          ...(lane === 'generation'
            ? { workerCount: 1 }
            : {
                batchId: `batch-completed-${lane}`,
                concurrency: 1,
                workerCount: 1
              })
        },
        claim: { queueItemKey: 'asset-completed-replay' },
        generatedImagesRoot: 'C:\\codex-generated',
        sessionRoots: ['C:\\codex-sessions'],
        preparationState: 'protected_recovery',
        quarantinedResult,
        releasedPublication: quarantined
          ? { outcome: 'provider_success', publicationAcknowledgedAt: null }
          : null,
        authorities: {
          identity: Object.freeze(Object.fromEntries(
            Object.entries(fullFence).filter(([key]) => key !== 'accountIdentityHash')
          )),
          journal,
          receipt
        },
        port: {
          async inspectPublication(input) {
            calls.inspections += 1;
            assert.deepEqual(input.fullFence, fullFence);
            return Object.freeze({ state: 'completed', pngSha256, fullFence });
          },
          async commitRecovered(input) {
            calls.laneCommits += 1;
            assert.deepEqual(input.fullFence, fullFence);
            assert.deepEqual(input.staged, { stagedPath, pngSha256 });
            let transactionFenceToken = null;
            const publication = await input.withProjectIntegrityClear(async (authority) => {
              transactionFenceToken = await input.verifyFenceInTransaction(fullFence, authority);
              calls.laneFenceVerifications += 1;
              return Object.freeze({
                pngSha256,
                recoveryJournalEvidence: input.staged,
                publicationEvidence: Object.freeze({ lane })
              });
            });
            assert.equal(publication.pngSha256, pngSha256);
            return Object.freeze({
              transactionFenceToken,
              pngSha256,
              publicationEvidence: Object.freeze({ lane })
            });
          }
        }
      };
      const coordinator = {
        listProjectClaims: () => [record],
        async withRecoveryPublicationAuthority(input) {
          calls.ordinaryAuthorities += 1;
          assert.equal(quarantined, false);
          assert.deepEqual(input.fullFence, fullFence);
          const publicationResult = await input.operation(Object.freeze({
            accountIdentityHash,
            runtimeGeneration,
            publicationPermit: Object.freeze({ pngSha256 })
          }));
          return Object.freeze({
            publicationResult,
            capacityReleased: true,
            terminalAuthority: Object.freeze({ permitId: 'permit-test' })
          });
        },
        async withQuarantinedRecoveryPublicationAuthority(input) {
          calls.quarantineAuthorities += 1;
          assert.equal(quarantined, true);
          assert.deepEqual(input.quarantinedResult, quarantinedResult);
          const fingerprint = quarantinedResultSha256(quarantinedResult);
          const publicationResult = await input.operation(Object.freeze({
            accountIdentityHash,
            runtimeGeneration: 'f'.repeat(32),
            recoveryFence: fullFence,
            quarantineAuthoritySha256: fingerprint,
            publicationPermit: Object.freeze({
              pngSha256,
              quarantineAuthoritySha256: fingerprint
            })
          }));
          return Object.freeze({
            publicationResult,
            capacityReleased: true,
            terminalAuthority: Object.freeze({ permitId: 'quarantine-permit-test' })
          });
        },
        acknowledgeRecoveryPublication: async () => {
          calls.acknowledgements += 1;
          return { status: 'acknowledged' };
        },
        acknowledgeQuarantinedRecoveryPublication: async () => {
          calls.acknowledgements += 1;
          return { status: 'acknowledged' };
        },
        activateDirectedRetry: async () => ({ status: 'activated' }),
        retireQuarantinedRecoveryAuthority: async () => ({ status: 'retired' }),
        releaseRecoveryClaim: async () => { calls.releases += 1; return true; },
        setProjectClaimingState: () => {},
        setProjectAdmission: async () => {},
        interruptProject: async () => []
      };
      const runtime = createImagegenProductionRuntime({
        coordinator,
        codexAppServerManager: {
          withAccountScopedClientAdmission: async (operation) => operation({}, {
            accountIdentityHash,
            runtimeGeneration
          })
        },
        managedCodexWorkspace: { prepareClaimStaging: async () => {} },
        projectIntegrityGate: {
          readProjectGate: async () => false,
          withProjectIntegrityClear: async (_input, operation) => operation(),
          blockProject: async () => true,
          clearAfterVerifiedRecheck: async () => true
        },
        resolveProjectRecord: async () => ({ identity: projectRootIdentity }),
        now: () => new Date('2026-08-29T00:00:00.000Z')
      });

      const recovered = await runtime.recoverProject({
        projectId: fullFence.projectId,
        attempt: 0
      });

      assert.equal(recovered.state, 'recovered');
      assert.equal(recovered.recovered, 1);
      assert.deepEqual(calls, {
        inspections: 1,
        laneCommits: 1,
        laneFenceVerifications: 1,
        ordinaryAuthorities: quarantined ? 0 : 1,
        quarantineAuthorities: quarantined ? 1 : 0,
        acknowledgements: 1,
        releases: 0
      });
    });
  }
});
