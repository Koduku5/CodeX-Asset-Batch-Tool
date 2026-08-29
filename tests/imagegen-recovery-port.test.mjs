import assert from 'node:assert/strict';
import test from 'node:test';

import { createQuarantinedResult } from '../src/server/builtin-generation/quarantined-result-contract.mjs';
import { validateQuarantineActionResolution } from '../src/server/builtin-generation/quarantine-action-resolver.mjs';
import { createRecoveryPortDecision } from '../src/server/imagegen-recovery/contracts.mjs';
import { createImagegenRecoveryPort } from '../src/server/imagegen-recovery/recovery-port.mjs';

const PROJECT_ID = 'project-a';

const fullFence = (claimId = 'claim-a', changes = {}) => ({
  accountIdentityHash: 'a'.repeat(64),
  projectRootIdentity: 'project-root-a',
  projectId: PROJECT_ID,
  lane: 'generation',
  executionId: 'execution-a',
  slot: 1,
  claimId,
  nonce: `nonce-${claimId}`,
  fenceEpoch: 0,
  runtimeGeneration: 'b'.repeat(32),
  ...changes
});

const quarantine = (claimId = 'claim-a', reasonCode = 'PNG_SHA256_MISMATCH') => (
  createQuarantinedResult({
    claimId,
    executionId: 'execution-a',
    lane: 'generation',
    assetKey: `asset-${claimId}`,
    reasonCode,
    message: reasonCode,
    createdAt: '2026-08-29T00:00:00.000Z'
  })
);

const claimContext = (claimId, journal = {}) => ({
  fullFence: fullFence(claimId),
  assetKey: `asset-${claimId}`,
  journal
});

const decision = (changes = {}) => createRecoveryPortDecision({
  state: 'recovered',
  detected: 1,
  recovered: 1,
  message: 'recovered',
  ...changes
});

const createPort = ({
  contexts = [],
  quarantines = [],
  recoverClaim = async () => decision(),
  recheckClaim = async () => decision(),
  resolveRecoveryClaim = async ({ claimId }) => contexts.find(
    (context) => context.fullFence.claimId === claimId
  ),
  authorizeReplacement = async () => null,
  retainDiscarded = async () => true,
  readProjectGate = async () => false,
  clearAfterVerifiedRecheck = async () => true
} = {}) => createImagegenRecoveryPort({
  kernel: { recoverClaim, recheckClaim },
  listRecoveryClaims: async () => contexts,
  resolveRecoveryClaim,
  listQuarantinedResults: async () => quarantines,
  directedRetryPort: { authorizeReplacement },
  retentionPort: { retainDiscarded },
  projectGatePort: { readProjectGate, clearAfterVerifiedRecheck },
  now: () => new Date('2026-08-29T00:00:01.000Z')
});

test('claim-local quarantine coexists with another claim retry_wait and preserves retry time', async () => {
  const blocked = quarantine('claim-blocked');
  const contexts = [claimContext('claim-blocked'), claimContext('claim-waiting')];
  const port = createPort({
    contexts,
    recoverClaim: async (context) => context.fullFence.claimId === 'claim-blocked'
      ? decision({
          state: 'integrity_blocked',
          recovered: 0,
          message: 'local block',
          quarantinedResults: [blocked]
        })
      : decision({
          state: 'retry_wait',
          recovered: 0,
          nextRetryAt: '2026-08-29T00:00:09.000Z',
          message: 'original image retained'
        })
  });

  const result = await port.recoverProject({ projectId: PROJECT_ID, attempt: 1 });
  assert.equal(result.state, 'retry_wait');
  assert.equal(result.detected, 2);
  assert.equal(result.blocked, 1);
  assert.equal(result.blockedCount, 1);
  assert.equal(result.nextRetryAt, '2026-08-29T00:00:09.000Z');
  assert.deepEqual(result.quarantinedResults, [blocked]);
  assert.equal(result.projectIntegrityBlocked, false);
});

test('existing quarantine without an active recovery context remains a valid blocked summary', async () => {
  const blocked = quarantine('claim-existing');
  const result = await createPort({ quarantines: [blocked] }).recoverProject({
    projectId: PROJECT_ID
  });
  assert.equal(result.state, 'integrity_blocked');
  assert.equal(result.detected, 1);
  assert.equal(result.blocked, 1);
  assert.deepEqual(result.quarantinedResults, [blocked]);
});

test('duplicate recovery contexts fail before the kernel can touch a claim twice', async () => {
  const context = claimContext('claim-duplicate');
  let calls = 0;
  const port = createPort({
    contexts: [context, context],
    recoverClaim: async () => {
      calls += 1;
      return decision();
    }
  });
  await assert.rejects(
    port.recoverProject({ projectId: PROJECT_ID }),
    /duplicate recovery contexts/u
  );
  assert.equal(calls, 0);
});

test('durable project gate survives empty quarantine lists and isolates only its project', async () => {
  const gates = new Map([['project-a', true], ['project-b', false]]);
  const port = createPort({
    readProjectGate: async ({ projectId }) => gates.get(projectId) ?? false
  });
  const blocked = await port.recoverProject({ projectId: 'project-a' });
  const healthy = await port.recoverProject({ projectId: 'project-b' });
  assert.equal(blocked.state, 'project_integrity_blocked');
  assert.equal(blocked.detected, 0);
  assert.equal(blocked.blocked, 0);
  assert.equal(blocked.projectIntegrityBlocked, true);
  assert.equal(healthy.state, 'recovered');
  assert.equal(healthy.projectIntegrityBlocked, false);
});

test('recheck upgrades a retained local quarantine when a new formal conflict is found', async () => {
  const target = quarantine('claim-recheck');
  const formal = quarantine('claim-recheck', 'FORMAL_OUTPUT_HASH_CONFLICT');
  const context = claimContext('claim-recheck');
  let gate = false;
  const port = createPort({
    contexts: [context],
    quarantines: [target],
    resolveRecoveryClaim: async () => context,
    recheckClaim: async () => {
      gate = true;
      return decision({
        state: 'project_integrity_blocked',
        recovered: 0,
        message: 'formal conflict discovered during recheck',
        quarantinedResults: [formal],
        projectIntegrityBlocked: true
      });
    },
    readProjectGate: async () => gate
  });

  const result = await port.recheckQuarantinedResult({
    projectId: PROJECT_ID,
    claimId: target.claimId,
    quarantinedResult: target
  });
  assert.equal(result.outcome, 'retained');
  assert.deepEqual(result.quarantinedResults, [target], 'old evidence is immutable');
  assert.equal(result.projectIntegrityBlocked, true);
  assert.equal(result.terminalPhase, 'completed_with_blocked');
  assert.equal(result.targetedRetryQueued, false);
  assert.equal(validateQuarantineActionResolution(result, {
    action: 'recheck_quarantined_result',
    claimId: target.claimId,
    expectedQuarantinedResults: [target]
  }).projectIntegrityBlocked, true);
});

test('restart after project escalation preserves the old public quarantine and durable gate', async () => {
  const oldLocal = quarantine('claim-escalated-restart');
  const formal = quarantine(
    'claim-escalated-restart',
    'FORMAL_OUTPUT_HASH_CONFLICT'
  );
  const context = claimContext('claim-escalated-restart');
  const port = createPort({
    contexts: [context],
    quarantines: [oldLocal],
    recoverClaim: async () => decision({
      state: 'project_integrity_blocked',
      recovered: 0,
      message: 'durable formal conflict',
      quarantinedResults: [formal],
      projectIntegrityBlocked: true
    }),
    readProjectGate: async () => true
  });

  const result = await port.recoverProject({ projectId: PROJECT_ID });
  assert.equal(result.state, 'project_integrity_blocked');
  assert.equal(result.projectIntegrityBlocked, true);
  assert.equal(result.detected, 1);
  assert.deepEqual(result.quarantinedResults, [oldLocal]);
});

test('verified recheck cannot clear another durable project conflict', async () => {
  const target = quarantine('claim-clear', 'FORMAL_OUTPUT_HASH_CONFLICT');
  const context = claimContext('claim-clear');
  let clearCalls = 0;
  const port = createPort({
    contexts: [context],
    quarantines: [target],
    resolveRecoveryClaim: async () => context,
    recheckClaim: async () => decision(),
    readProjectGate: async () => true,
    clearAfterVerifiedRecheck: async () => {
      clearCalls += 1;
      return true;
    }
  });
  const result = await port.recheckQuarantinedResult({
    projectId: PROJECT_ID,
    claimId: target.claimId,
    quarantinedResult: target
  });
  assert.equal(clearCalls, 1);
  assert.equal(result.outcome, 'committed');
  assert.equal(result.projectIntegrityBlocked, true);
  assert.equal(result.terminalPhase, 'completed_with_blocked');
});

test('discard retention failure replays without reauthorizing or retiring twice', async () => {
  const target = quarantine('claim-discard');
  const currentQuarantines = [target];
  let claim = {
    state: { stableState: 'image_recorded', overlay: 'integrity_blocked' },
    integrityBlockId: 'd'.repeat(64),
    integrityDispositions: []
  };
  let authorizationCalls = 0;
  let discardCalls = 0;
  let retentionCalls = 0;
  const journal = {
    async inspect() { return claim; },
    async discardIntegrityBlock(_fence, input) {
      discardCalls += 1;
      claim = {
        ...claim,
        state: { ...claim.state, overlay: 'retired' },
        integrityBlockId: null,
        overlayDiagnostic: input.retirementDiagnostic,
        integrityDispositions: [{
          action: input.action,
          blockId: 'd'.repeat(64),
          blockedDiagnostic: {
            reasonCode: target.reasonCode,
            message: target.message,
            observedAt: target.createdAt
          },
          evidenceFingerprint: null,
          evidenceSummary: input.evidenceSummary,
          requeue: input.requeue,
          replacementFence: fullFence('claim-replacement'),
          resolvedAt: input.retirementDiagnostic.observedAt
        }]
      };
      return { retiredClaim: claim, replacementClaim: { replacement: true } };
    }
  };
  const context = claimContext(target.claimId, journal);
  const port = createPort({
    contexts: [context],
    quarantines: currentQuarantines,
    resolveRecoveryClaim: async () => context,
    authorizeReplacement: async () => {
      authorizationCalls += 1;
      return { replacement: true };
    },
    retainDiscarded: async (input) => {
      retentionCalls += 1;
      assert.equal(input.retainForMilliseconds, 7 * 24 * 60 * 60 * 1_000);
      if (retentionCalls === 1) {
        const error = new Error('diagnostic storage temporarily unavailable');
        error.code = 'ENOSPC';
        throw error;
      }
      return true;
    }
  });
  const input = {
    projectId: PROJECT_ID,
    claimId: target.claimId,
    quarantinedResult: target,
    confirmed: true,
    requeue: true
  };

  await assert.rejects(port.discardQuarantinedResult(input), /temporarily unavailable/u);
  const changedTarget = createQuarantinedResult({
    ...target,
    itemId: 'item-mutated-after-retirement'
  });
  currentQuarantines.splice(0, 1, changedTarget);
  await assert.rejects(port.discardQuarantinedResult({
    ...input,
    quarantinedResult: changedTarget
  }), /does not match the confirmed discard replay/u);
  currentQuarantines.splice(0, 1, target);
  const result = await port.discardQuarantinedResult(input);
  assert.equal(result.outcome, 'discarded_requeued');
  assert.equal(result.targetedRetryQueued, true);
  assert.equal(authorizationCalls, 1);
  assert.equal(discardCalls, 1);
  assert.equal(retentionCalls, 2);
});

test('durable project gate protects a formerly local diagnostic from timed cleanup', async () => {
  const target = quarantine('claim-upgraded-local');
  let retainedProjectBlock = null;
  const retiredClaim = {
    state: { stableState: 'image_recorded', overlay: 'retired' },
    integrityBlockId: null,
    integrityDispositions: []
  };
  const journal = {
    async inspect() {
      return {
        ...retiredClaim,
        state: { ...retiredClaim.state, overlay: 'integrity_blocked' },
        integrityBlockId: 'f'.repeat(64)
      };
    },
    async discardIntegrityBlock(_fence, input) {
      return {
        retiredClaim: {
          ...retiredClaim,
          overlayDiagnostic: input.retirementDiagnostic,
          integrityDispositions: [{
            action: input.action,
            blockId: 'f'.repeat(64),
            blockedDiagnostic: {
              reasonCode: target.reasonCode,
              message: target.message,
              observedAt: target.createdAt
            },
            evidenceFingerprint: null,
            evidenceSummary: input.evidenceSummary,
            requeue: false,
            replacementFence: null,
            resolvedAt: input.retirementDiagnostic.observedAt
          }]
        },
        replacementClaim: null
      };
    }
  };
  const context = claimContext(target.claimId, journal);
  const port = createPort({
    contexts: [context],
    quarantines: [target],
    resolveRecoveryClaim: async () => context,
    readProjectGate: async () => true,
    retainDiscarded: async ({ projectIntegrityBlocked }) => {
      retainedProjectBlock = projectIntegrityBlocked;
      return true;
    }
  });
  const result = await port.discardQuarantinedResult({
    projectId: PROJECT_ID,
    claimId: target.claimId,
    quarantinedResult: target,
    confirmed: true,
    requeue: false
  });
  assert.equal(retainedProjectBlock, true);
  assert.equal(result.projectIntegrityBlocked, true);
  assert.equal(result.terminalPhase, 'completed_with_blocked');
});

test('discarding formal evidence does not clear the durable project gate after restart', async () => {
  const target = quarantine('claim-formal', 'FORMAL_OUTPUT_HASH_CONFLICT');
  let currentResults = [target];
  let gate = true;
  let claim = {
    state: { stableState: 'image_recorded', overlay: 'integrity_blocked' },
    integrityBlockId: 'e'.repeat(64),
    integrityDispositions: []
  };
  const journal = {
    async inspect() { return claim; },
    async discardIntegrityBlock(_fence, input) {
      claim = {
        ...claim,
        state: { ...claim.state, overlay: 'retired' },
        integrityBlockId: null,
        overlayDiagnostic: input.retirementDiagnostic,
        integrityDispositions: [{
          action: input.action,
          blockId: 'e'.repeat(64),
          blockedDiagnostic: {
            reasonCode: target.reasonCode,
            message: target.message,
            observedAt: target.createdAt
          },
          evidenceFingerprint: null,
          evidenceSummary: input.evidenceSummary,
          requeue: false,
          replacementFence: null,
          resolvedAt: input.retirementDiagnostic.observedAt
        }]
      };
      return { retiredClaim: claim, replacementClaim: null };
    }
  };
  const context = claimContext(target.claimId, journal);
  const port = createImagegenRecoveryPort({
    kernel: {
      recoverClaim: async () => decision(),
      recheckClaim: async () => decision()
    },
    listRecoveryClaims: async () => [],
    resolveRecoveryClaim: async () => context,
    listQuarantinedResults: async () => currentResults,
    directedRetryPort: { authorizeReplacement: async () => null },
    retentionPort: { retainDiscarded: async () => true },
    projectGatePort: {
      readProjectGate: async () => gate,
      clearAfterVerifiedRecheck: async () => false
    },
    now: () => new Date('2026-08-29T00:00:01.000Z')
  });

  const discarded = await port.discardQuarantinedResult({
    projectId: PROJECT_ID,
    claimId: target.claimId,
    quarantinedResult: target,
    confirmed: true,
    requeue: false
  });
  assert.equal(discarded.projectIntegrityBlocked, true);
  currentResults = [];
  const restarted = await port.recoverProject({ projectId: PROJECT_ID });
  assert.equal(restarted.state, 'project_integrity_blocked');
  assert.equal(restarted.projectIntegrityBlocked, true);

  gate = false;
  const independentlyResolved = await port.recoverProject({ projectId: PROJECT_ID });
  assert.equal(independentlyResolved.state, 'recovered');
  assert.equal(independentlyResolved.projectIntegrityBlocked, false);
});
