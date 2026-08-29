import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createImagegenProductionRuntime
} from '../src/server/imagegen-production-runtime.mjs';

const makeRuntime = () => {
  const calls = [];
  const coordinator = {
    listProjectClaims: () => [],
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
