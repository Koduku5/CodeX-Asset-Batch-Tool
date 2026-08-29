import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createGalleryRecoveryPortAdapter,
  createRevisionSupervisorRecovery
} from '../src/server/gallery/revision-supervisor-recovery.mjs';
import {
  REVISION_SUPERVISOR_STORE_VERSION,
  validateSupervisorStore
} from '../src/server/gallery/revision-supervisor-state.mjs';

const PROJECT_ID = 'project-gallery-recovery';
const BATCH_ID = `rev-batch-${'a'.repeat(32)}`;
const IMAGE_ID = `img-${'1'.repeat(64)}`;
const OTHER_IMAGE_ID = `img-${'2'.repeat(64)}`;
const CLAIM_ID = 'Claim:Gallery/Upper-1';

const emptyRecovery = () => ({
  state: 'idle',
  detected: 0,
  recovered: 0,
  retryQueued: 0,
  blocked: 0,
  attempt: 0,
  startedAt: null,
  nextRetryAt: null,
  message: '',
  legacyRecovered: 0,
  legacyBlocked: 0,
  outcomes: {}
});

const supervisorStore = (recovery = emptyRecovery()) => ({
  version: REVISION_SUPERVISOR_STORE_VERSION,
  kind: 'gallery-revision-supervisor',
  updatedAt: '2026-08-29T00:00:00.000Z',
  batches: {
    [BATCH_ID]: {
      batchId: BATCH_ID,
      queueFingerprint: '3'.repeat(64),
      status: 'queued',
      reason: 'queued',
      message: 'queued',
      createdAt: '2026-08-29T00:00:00.000Z',
      updatedAt: '2026-08-29T00:00:00.000Z',
      dispatchAttempts: 0,
      dispatchedAt: null,
      dispatchExpiresAt: null,
      nextRetryAt: null,
      lastError: '',
      resumeRequested: false,
      dispatchAttemptId: null,
      dispatchReceipt: null,
      controllerAcceptedAt: null,
      controllerHeartbeatAt: null,
      recovery
    }
  }
});

const recoveryOutcome = ({
  outcome = 'recovered',
  claimId = CLAIM_ID,
  imageId = IMAGE_ID,
  fenceEpoch = 0
} = {}) => {
  const claimFence = {
    projectId: PROJECT_ID,
    lane: 'gallery-revision',
    executionId: `execution-${'b'.repeat(32)}`,
    slot: 1,
    claimId,
    nonce: `nonce-${claimId}`,
    fenceEpoch,
    runtimeGeneration: 'c'.repeat(32)
  };
  return {
    outcome,
    projectRootIdentity: 'volume:identity:gallery-recovery',
    ...claimFence,
    claimFence,
    batchId: BATCH_ID,
    imageId,
    nextRetryAt: outcome === 'retry_wait' ? '2026-08-29T00:00:10.000Z' : null,
    message: `${outcome} recovery outcome`,
    ...(outcome === 'recovered' ? {
      recoveredOutput: {
        savedPath: 'C:\\isolated-smoke\\gallery-output.png',
        output: { sha256: 'd'.repeat(64), size: 1024 },
        source: { sha256: 'e'.repeat(64), size: 2048 },
        referenceFingerprints: [{ sha256: 'f'.repeat(64), size: 512 }],
        promptEvidence: {
          expectedPromptSha256: '1'.repeat(64),
          observedPromptSha256: '1'.repeat(64),
          evidenceSha256: '2'.repeat(64)
        }
      }
    } : {})
  };
};

test('Gallery recovered-output adapter rejects committed false before recording success', async () => {
  let recorded = 0;
  const adapter = createGalleryRecoveryPortAdapter({
    submitRecoveredOutput: async ({ imageId }) => ({ imageId, committed: false }),
    recordRecoveryOutcome: async () => { recorded += 1; }
  });

  await assert.rejects(
    adapter.consume(recoveryOutcome()),
    /invalid receipt/u
  );
  assert.equal(recorded, 0);
});

test('Gallery terminal recovery outcomes are durable, replay-safe, and conflict closed', async () => {
  let store = supervisorStore();
  const runSnapshot = async (_projectId, mutate) => mutate({ store });
  let recovery = createRevisionSupervisorRecovery({ runSnapshot });
  const recovered = recoveryOutcome();

  await recovery.recordOutcome(recovered);
  assert.equal(store.batches[BATCH_ID].recovery.recovered, 1);
  assert.equal(store.batches[BATCH_ID].recovery.blocked, 0);
  assert.equal(Object.keys(store.batches[BATCH_ID].recovery.outcomes).length, 1);
  assert.equal(Object.values(store.batches[BATCH_ID].recovery.outcomes)[0].claimId, CLAIM_ID);

  await recovery.recordOutcome(recovered);
  assert.equal(store.batches[BATCH_ID].recovery.recovered, 1);
  assert.equal(Object.keys(store.batches[BATCH_ID].recovery.outcomes).length, 1);

  store = validateSupervisorStore(JSON.parse(JSON.stringify(store)));
  recovery = createRevisionSupervisorRecovery({ runSnapshot });
  await recovery.recordOutcome(recovered);
  assert.equal(store.batches[BATCH_ID].recovery.recovered, 1);

  await assert.rejects(
    recovery.recordOutcome(recoveryOutcome({ imageId: OTHER_IMAGE_ID })),
    /conflicts with a persisted claim outcome/u
  );
  await assert.rejects(
    recovery.recordOutcome(recoveryOutcome({ outcome: 'integrity_blocked' })),
    /conflicts with a persisted claim outcome/u
  );
  await assert.rejects(
    recovery.recordOutcome(recoveryOutcome({ fenceEpoch: 1 })),
    /conflicts with a persisted claim outcome/u
  );
  assert.equal(store.batches[BATCH_ID].recovery.recovered, 1);
  assert.equal(store.batches[BATCH_ID].recovery.blocked, 0);
});

test('Gallery blocked recovery outcomes count once and retain project-block severity', async () => {
  const store = {
    batches: {
      [BATCH_ID]: { recovery: emptyRecovery() }
    }
  };
  const recovery = createRevisionSupervisorRecovery({
    runSnapshot: async (_projectId, mutate) => mutate({ store })
  });
  const outcomes = [
    recoveryOutcome({ outcome: 'integrity_blocked', claimId: 'claim-integrity' }),
    recoveryOutcome({ outcome: 'no_trusted_image', claimId: 'claim-no-trusted' }),
    recoveryOutcome({ outcome: 'project_integrity_blocked', claimId: 'claim-project' })
  ];

  for (const outcome of outcomes) {
    await recovery.recordOutcome(outcome);
    await recovery.recordOutcome(outcome);
  }

  const state = store.batches[BATCH_ID].recovery;
  assert.equal(state.recovered, 0);
  assert.equal(state.blocked, 3);
  assert.equal(state.detected, 3);
  assert.equal(state.state, 'project_integrity_blocked');
  assert.equal(Object.keys(state.outcomes).length, 3);

  await recovery.recordOutcome(recoveryOutcome({ claimId: 'claim-recovered-late' }));
  const afterLateRecovery = store.batches[BATCH_ID].recovery;
  assert.equal(afterLateRecovery.state, 'project_integrity_blocked');
  assert.equal(afterLateRecovery.message, 'project_integrity_blocked recovery outcome');
});

test('Gallery supervisor store preserves v2 counters and project blocks in v3 ledgers', async () => {
  const recoveryV2 = emptyRecovery();
  recoveryV2.state = 'project_integrity_blocked';
  recoveryV2.detected = 2;
  recoveryV2.recovered = 1;
  recoveryV2.blocked = 1;
  delete recoveryV2.legacyRecovered;
  delete recoveryV2.legacyBlocked;
  delete recoveryV2.outcomes;
  const record = supervisorStore(recoveryV2).batches[BATCH_ID];
  const migrated = validateSupervisorStore({
    version: 2,
    kind: 'gallery-revision-supervisor',
    updatedAt: '2026-08-29T00:00:00.000Z',
    batches: { [BATCH_ID]: record }
  });
  assert.equal(migrated.version, REVISION_SUPERVISOR_STORE_VERSION);
  assert.deepEqual(migrated.batches[BATCH_ID].recovery.outcomes, {});
  assert.equal(migrated.batches[BATCH_ID].recovery.legacyRecovered, 1);
  assert.equal(migrated.batches[BATCH_ID].recovery.legacyBlocked, 1);

  const recovery = createRevisionSupervisorRecovery({
    runSnapshot: async (_projectId, mutate) => mutate({ store: migrated })
  });
  await recovery.recordOutcome(recoveryOutcome({ claimId: 'claim-after-v2' }));
  assert.equal(migrated.batches[BATCH_ID].recovery.recovered, 2);
  assert.equal(migrated.batches[BATCH_ID].recovery.blocked, 1);
  assert.equal(migrated.batches[BATCH_ID].recovery.state, 'project_integrity_blocked');
  assert.equal(validateSupervisorStore(migrated).version, REVISION_SUPERVISOR_STORE_VERSION);

  migrated.batches[BATCH_ID].recovery.recovered = 99;
  assert.throws(() => validateSupervisorStore(migrated), /批次记录无效/u);
  migrated.batches[BATCH_ID].recovery.recovered = 2;
  const [claimKey] = Object.keys(migrated.batches[BATCH_ID].recovery.outcomes);

  migrated.batches[BATCH_ID].recovery.outcomes[claimKey].outcome = 'project_integrity_blocked';
  migrated.batches[BATCH_ID].recovery.recovered = 1;
  migrated.batches[BATCH_ID].recovery.blocked = 2;
  migrated.batches[BATCH_ID].recovery.state = 'recovered';
  assert.throws(() => validateSupervisorStore(migrated), /批次记录无效/u);
  migrated.batches[BATCH_ID].recovery.outcomes[claimKey].outcome = 'recovered';
  migrated.batches[BATCH_ID].recovery.recovered = 2;
  migrated.batches[BATCH_ID].recovery.blocked = 1;
  migrated.batches[BATCH_ID].recovery.state = 'project_integrity_blocked';

  migrated.batches[BATCH_ID].recovery.outcomes[claimKey].claimId = 'different-claim';
  assert.throws(() => validateSupervisorStore(migrated), /批次记录无效/u);
});
