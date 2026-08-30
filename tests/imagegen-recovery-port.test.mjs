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
const diagnosticFor = (result) => ({
  reasonCode: result.reasonCode,
  message: result.message,
  observedAt: result.createdAt
});
const resolvedDispositionFor = (result) => ({
  action: 'recheck_quarantined_result',
  requeue: false,
  replacementFence: null,
  blockedDiagnostic: diagnosticFor(result)
});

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
  activateReplacement = async () => ({ status: 'activated' }),
  retainDiscarded = async () => true,
  acknowledgeRecovered = async () => ({ status: 'acknowledged' }),
  retireQuarantineAuthority = async () => ({ status: 'retired' }),
  readProjectGate = async () => false,
  clearAfterVerifiedRecheck = async () => true,
  listRecoveryClaims = async () => contexts,
  listQuarantinedResults = async () => quarantines
} = {}) => createImagegenRecoveryPort({
  kernel: { recoverClaim, recheckClaim },
  listRecoveryClaims,
  resolveRecoveryClaim,
  listQuarantinedResults,
  directedRetryPort: { authorizeReplacement, activateReplacement },
  retentionPort: { retainDiscarded },
  quarantineAuthorityPort: {
    acknowledgeRecovered,
    retire: retireQuarantineAuthority
  },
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

test('durable project gate prevents pending publication while another project recovers', async () => {
  const contexts = new Map([
    ['project-a', [claimContext('claim-blocked-pending')]],
    ['project-b', [{
      ...claimContext('claim-healthy-pending'),
      fullFence: fullFence('claim-healthy-pending', { projectId: 'project-b' })
    }]]
  ]);
  let kernelCalls = 0;
  const port = createPort({
    listRecoveryClaims: async ({ projectId }) => contexts.get(projectId) ?? [],
    recoverClaim: async () => {
      kernelCalls += 1;
      return decision();
    },
    readProjectGate: async ({ projectId }) => projectId === 'project-a'
  });

  const blocked = await port.recoverProject({ projectId: 'project-a' });
  assert.equal(blocked.state, 'project_integrity_blocked');
  assert.equal(blocked.detected, 1);
  assert.equal(blocked.recovered, 0);
  assert.deepEqual(blocked.quarantinedResults, [], 'must not fabricate image evidence');
  assert.equal(kernelCalls, 0, 'blocked project must not enter a publishing kernel');

  const healthy = await port.recoverProject({ projectId: 'project-b' });
  assert.equal(healthy.state, 'recovered');
  assert.equal(healthy.recovered, 1);
  assert.equal(kernelCalls, 1);
});

test('quarantine actions reject execution, lane, and asset misbinding before side effects', async () => {
  const target = quarantine('claim-action-binding');
  const mismatches = [
    ['executionId', claimContext(target.claimId)],
    ['lane', claimContext(target.claimId)],
    ['assetKey', claimContext(target.claimId)]
  ];
  mismatches[0][1].fullFence.executionId = 'execution-other';
  mismatches[1][1].fullFence.lane = 'gallery-revision';
  mismatches[2][1].assetKey = 'asset-other';

  for (const [field, context] of mismatches) {
    const touched = { recheck: 0, inspect: 0, retire: 0, retain: 0, retry: 0 };
    context.journal = {
      async inspect() { touched.inspect += 1; },
      async discardIntegrityBlock() { touched.retire += 1; }
    };
    const port = createPort({
      contexts: [context],
      quarantines: [target],
      resolveRecoveryClaim: async () => context,
      recheckClaim: async () => { touched.recheck += 1; return decision(); },
      authorizeReplacement: async () => { touched.retry += 1; return null; },
      retainDiscarded: async () => { touched.retain += 1; return true; }
    });
    const input = {
      projectId: PROJECT_ID,
      claimId: target.claimId,
      quarantinedResult: target
    };

    await assert.rejects(
      port.recheckQuarantinedResult(input),
      /stale recovery claim/u,
      `recheck must reject ${field} misbinding`
    );
    await assert.rejects(
      port.discardQuarantinedResult({ ...input, confirmed: true, requeue: true }),
      /stale recovery claim/u,
      `discard must reject ${field} misbinding`
    );
    assert.deepEqual(touched, {
      recheck: 0,
      inspect: 0,
      retire: 0,
      retain: 0,
      retry: 0
    });
  }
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

test('project escalation preserves old evidence, stops pending claims, and isolates its project', async () => {
  const oldLocal = quarantine('claim-escalated-restart');
  const formal = quarantine(
    'claim-escalated-restart',
    'FORMAL_OUTPUT_HASH_CONFLICT'
  );
  const contexts = new Map([
    [PROJECT_ID, [
      claimContext('claim-escalated-restart'),
      claimContext('claim-after-project-block')
    ]],
    ['project-b', [{
      ...claimContext('claim-project-b'),
      fullFence: fullFence('claim-project-b', { projectId: 'project-b' })
    }]]
  ]);
  let gate = false;
  const kernelCalls = [];
  const port = createPort({
    quarantines: [oldLocal],
    listRecoveryClaims: async ({ projectId }) => contexts.get(projectId) ?? [],
    listQuarantinedResults: async ({ projectId }) => (
      projectId === PROJECT_ID ? [oldLocal] : []
    ),
    recoverClaim: async (context) => {
      kernelCalls.push(context.fullFence.claimId);
      if (context.fullFence.claimId !== oldLocal.claimId) return decision();
      gate = true;
      return decision({
        state: 'project_integrity_blocked',
        recovered: 0,
        message: 'durable formal conflict',
        quarantinedResults: [formal],
        projectIntegrityBlocked: true
      });
    },
    readProjectGate: async ({ projectId }) => projectId === PROJECT_ID && gate
  });

  const result = await port.recoverProject({ projectId: PROJECT_ID });
  assert.equal(result.state, 'project_integrity_blocked');
  assert.equal(result.projectIntegrityBlocked, true);
  assert.equal(result.detected, 2);
  assert.deepEqual(result.quarantinedResults, [oldLocal]);
  assert.deepEqual(kernelCalls, [oldLocal.claimId]);

  const healthy = await port.recoverProject({ projectId: 'project-b' });
  assert.equal(healthy.state, 'recovered');
  assert.deepEqual(kernelCalls, [oldLocal.claimId, 'claim-project-b']);
});

test('durable project gate retains local recheck while another formal conflict exists', async () => {
  const target = quarantine('claim-clear');
  const formal = quarantine('claim-other-formal', 'FORMAL_OUTPUT_HASH_CONFLICT');
  const context = claimContext('claim-clear');
  let recheckCalls = 0;
  let clearCalls = 0;
  const port = createPort({
    contexts: [context],
    quarantines: [target, formal],
    resolveRecoveryClaim: async () => context,
    recheckClaim: async () => { recheckCalls += 1; return decision(); },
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
  assert.equal(recheckCalls, 0);
  assert.equal(clearCalls, 0);
  assert.equal(result.outcome, 'retained');
  assert.deepEqual(result.quarantinedResults, [target, formal]);
  assert.equal(result.projectIntegrityBlocked, true);
  assert.equal(result.terminalPhase, 'completed_with_blocked');
});

test('formal quarantines recheck sequentially without clearing a competing project block', async () => {
  const first = quarantine('claim-formal-first', 'FORMAL_OUTPUT_HASH_CONFLICT');
  const second = quarantine('claim-formal-second', 'ASSET_IDENTITY_CONFLICT');
  const contexts = new Map([
    [first.claimId, claimContext(first.claimId)],
    [second.claimId, claimContext(second.claimId)]
  ]);
  let currentResults = [first, second];
  let gate = true;
  let recheckCalls = 0;
  let clearCalls = 0;
  const port = createPort({
    listQuarantinedResults: async () => currentResults,
    resolveRecoveryClaim: async ({ claimId }) => contexts.get(claimId),
    recheckClaim: async () => { recheckCalls += 1; return decision(); },
    readProjectGate: async () => gate,
    clearAfterVerifiedRecheck: async () => {
      clearCalls += 1;
      gate = false;
      return true;
    }
  });

  const firstResult = await port.recheckQuarantinedResult({
    projectId: PROJECT_ID,
    claimId: first.claimId,
    quarantinedResult: first
  });
  assert.equal(firstResult.outcome, 'committed');
  assert.deepEqual(firstResult.quarantinedResults, [second]);
  assert.equal(firstResult.projectIntegrityBlocked, true);
  assert.equal(firstResult.terminalPhase, 'completed_with_blocked');
  assert.equal(clearCalls, 0);

  currentResults = firstResult.quarantinedResults;
  const secondResult = await port.recheckQuarantinedResult({
    projectId: PROJECT_ID,
    claimId: second.claimId,
    quarantinedResult: second
  });
  assert.equal(secondResult.outcome, 'committed');
  assert.deepEqual(secondResult.quarantinedResults, []);
  assert.equal(secondResult.projectIntegrityBlocked, false);
  assert.equal(secondResult.terminalPhase, 'completed');
  assert.equal(recheckCalls, 2);
  assert.equal(clearCalls, 1);
});

test('recheck resumes recovery from an exact persisted integrity disposition', async () => {
  const target = quarantine('claim-recheck-resume');
  let claim = {
    state: { stableState: 'image_recorded', overlay: 'integrity_blocked' },
    integrityDispositions: []
  };
  let recheckCalls = 0;
  let recoverCalls = 0;
  const context = claimContext(target.claimId, {
    async inspect() { return claim; }
  });
  const port = createPort({
    contexts: [context],
    quarantines: [target],
    resolveRecoveryClaim: async () => context,
    recheckClaim: async () => {
      recheckCalls += 1;
      if (recheckCalls > 1) throw new Error('integrity overlay already resolved');
      claim = {
        state: { stableState: 'image_recorded', overlay: 'retry_wait' },
        integrityDispositions: [resolvedDispositionFor(target)]
      };
      return decision({
        state: 'retry_wait',
        recovered: 0,
        nextRetryAt: '2026-08-29T00:00:09.000Z',
        message: 'post-verdict persistence is temporarily unavailable',
        quarantinedResults: [target]
      });
    },
    recoverClaim: async () => {
      recoverCalls += 1;
      claim = {
        ...claim,
        state: { stableState: 'completed', overlay: null }
      };
      return decision();
    }
  });
  const input = {
    projectId: PROJECT_ID,
    claimId: target.claimId,
    quarantinedResult: target
  };

  const retained = await port.recheckQuarantinedResult(input);
  assert.equal(retained.outcome, 'retained');
  const recovered = await port.recheckQuarantinedResult(input);
  assert.equal(recovered.outcome, 'committed');
  assert.equal(recovered.projectIntegrityBlocked, false);
  assert.equal(recheckCalls, 2);
  assert.equal(recoverCalls, 1);
});

test('formal recheck replays a completed claim after authoritative gate clear fails', async () => {
  const target = quarantine('claim-formal-clear-replay', 'FORMAL_OUTPUT_HASH_CONFLICT');
  let gate = true;
  let claim = {
    state: { stableState: 'image_recorded', overlay: 'integrity_blocked' },
    integrityDispositions: []
  };
  let recheckCalls = 0;
  let replayCalls = 0;
  let commitCalls = 0;
  let clearCalls = 0;
  let acknowledgementCalls = 0;
  const order = [];
  const context = claimContext(target.claimId, {
    async inspect() { return claim; }
  });
  const port = createPort({
    contexts: [context],
    quarantines: [target],
    resolveRecoveryClaim: async () => context,
    recheckClaim: async () => {
      recheckCalls += 1;
      if (recheckCalls > 1) throw new Error('completed claim is not integrity blocked');
      commitCalls += 1;
      claim = {
        state: { stableState: 'completed', overlay: null },
        integrityDispositions: [resolvedDispositionFor(target)]
      };
      return decision();
    },
    recoverClaim: async () => { replayCalls += 1; return decision(); },
    readProjectGate: async () => gate,
    clearAfterVerifiedRecheck: async () => {
      clearCalls += 1;
      order.push(`clear:${clearCalls}`);
      if (clearCalls === 1) {
        const error = new Error('project gate store is temporarily unavailable');
        error.code = 'EIO';
        throw error;
      }
      gate = false;
      return true;
    },
    acknowledgeRecovered: async () => {
      acknowledgementCalls += 1;
      order.push('acknowledge');
      return { status: 'acknowledged' };
    }
  });
  const input = {
    projectId: PROJECT_ID,
    claimId: target.claimId,
    quarantinedResult: target
  };

  await assert.rejects(port.recheckQuarantinedResult(input), /temporarily unavailable/u);
  assert.equal(acknowledgementCalls, 0);
  const recovered = await port.recheckQuarantinedResult(input);
  assert.equal(recovered.outcome, 'committed');
  assert.equal(recovered.projectIntegrityBlocked, false);
  assert.equal(recovered.terminalPhase, 'completed');
  assert.equal(recheckCalls, 2);
  assert.equal(commitCalls, 1, 'completed publication must not repeat');
  assert.equal(replayCalls, 1);
  assert.equal(clearCalls, 2);
  assert.equal(acknowledgementCalls, 1);
  assert.deepEqual(order, ['clear:1', 'clear:2', 'acknowledge']);
});

test('discard binds the public quarantine to the current journal diagnostic', async () => {
  const target = quarantine('claim-discard-binding');
  const touched = { retry: 0, retire: 0, retain: 0 };
  const context = claimContext(target.claimId, {
    async inspect() {
      return {
        state: { stableState: 'image_recorded', overlay: 'integrity_blocked' },
        integrityBlockId: 'c'.repeat(64),
        integrityDispositions: [],
        overlayDiagnostic: { ...diagnosticFor(target), message: 'different block' }
      };
    },
    async discardIntegrityBlock() { touched.retire += 1; }
  });
  const port = createPort({
    contexts: [context],
    quarantines: [target],
    resolveRecoveryClaim: async () => context,
    authorizeReplacement: async () => { touched.retry += 1; return null; },
    retainDiscarded: async () => { touched.retain += 1; return true; }
  });

  await assert.rejects(port.discardQuarantinedResult({
    projectId: PROJECT_ID,
    claimId: target.claimId,
    quarantinedResult: target,
    confirmed: true,
    requeue: true
  }), /does not match the current integrity block/u);
  assert.deepEqual(touched, { retry: 0, retire: 0, retain: 0 });
});

test('restart resumes a journal-only directed retry without another user action', async () => {
  const target = quarantine('claim-discard');
  const currentQuarantines = [target];
  let claim = {
    state: { stableState: 'image_recorded', overlay: 'integrity_blocked' },
    integrityBlockId: 'd'.repeat(64),
    integrityDispositions: [],
    overlayDiagnostic: diagnosticFor(target)
  };
  let authorizationCalls = 0;
  let discardCalls = 0;
  let retentionCalls = 0;
  let activationCalls = 0;
  let retirementCalls = 0;
  const replacementClaim = { replacement: true };
  const journal = {
    async inspect(expectedFence) {
      return expectedFence?.claimId === 'claim-replacement' ? replacementClaim : claim;
    },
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
      return { retiredClaim: claim, replacementClaim };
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
    activateReplacement: async ({ replacementClaim }) => {
      activationCalls += 1;
      assert.deepEqual(replacementClaim, { replacement: true });
      return { status: 'activated' };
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
    },
    retireQuarantineAuthority: async () => {
      retirementCalls += 1;
      return { status: 'retired' };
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
  const result = await port.recoverProject({ projectId: PROJECT_ID });
  assert.equal(result.state, 'recovered');
  assert.equal(result.blockedCount, 0);
  assert.equal(authorizationCalls, 1);
  assert.equal(discardCalls, 1);
  assert.equal(retentionCalls, 2);
  assert.equal(activationCalls, 1);
  assert.equal(retirementCalls, 1);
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
        integrityBlockId: 'f'.repeat(64),
        overlayDiagnostic: diagnosticFor(target)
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
    integrityDispositions: [],
    overlayDiagnostic: diagnosticFor(target)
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
    directedRetryPort: {
      authorizeReplacement: async () => null,
      activateReplacement: async () => ({ status: 'activated' })
    },
    retentionPort: { retainDiscarded: async () => true },
    quarantineAuthorityPort: {
      acknowledgeRecovered: async () => ({ status: 'acknowledged' }),
      retire: async () => ({ status: 'retired' })
    },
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
