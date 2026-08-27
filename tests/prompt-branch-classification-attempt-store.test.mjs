import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  PROMPT_BRANCH_CLASSIFICATION_ATTEMPT_CAPACITY,
  PromptBranchClassificationAttemptStoreError,
  createPromptBranchClassificationAttemptStore
} from '../src/server/prompt-branch-classification/attempt-store.mjs';

const context = (overrides = {}) => ({
  version: 1,
  projectId: 'project-0001',
  lane: 'generation',
  executionId: 'execution-0001',
  unitKind: 'page',
  unitKey: 'character:0001',
  retryIndex: 0,
  runtimeGeneration: 'a'.repeat(32),
  ...overrides
});

const unitFor = (identity) => ({ kind: identity.unitKind, key: identity.unitKey });

const fixture = async (t, { claimIds = null } = {}) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ka-classification-attempts-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  let clock = 1_800_000_000_000;
  let sequence = 0;
  const ids = claimIds ?? [];
  const options = {
    stateFile: path.join(root, 'classification-attempts.v1.json'),
    now: () => clock += 1,
    createClaimId: () => ids[sequence] ?? `classification-claim-${String(sequence += 1).padStart(4, '0')}`
  };
  const store = createPromptBranchClassificationAttemptStore(options);
  await store.initialize();
  return { root, options, store };
};

const bindStartedTurn = async (store, identity, {
  threadId = 'thread-0001',
  turnId = 'turn-0001'
} = {}) => {
  const ledger = await store.attemptLedgerFactory({
    attemptIdentity: identity,
    unit: unitFor(identity),
    retryIndex: identity.retryIndex
  });
  assert.equal(await ledger.recordThreadId({
    attemptIdentity: identity,
    threadId,
    cwd: 'D:\\managed',
    reconciled: false
  }), true);
  await ledger.recordInvocationRegistered({
    attemptIdentity: identity,
    threadId,
    cwd: 'D:\\managed'
  });
  await ledger.recordTurnStarted({ attemptIdentity: identity, threadId, turnId });
  return ledger;
};

test('claim reservation is atomic, persistent across reopen, and globally capped at four', async (t) => {
  const { options, store } = await fixture(t);
  assert.equal(store.capacityLimit, 4);
  assert.equal(PROMPT_BRANCH_CLASSIFICATION_ATTEMPT_CAPACITY, 4);

  const identities = [];
  for (let index = 0; index < 4; index += 1) {
    identities.push(await store.attemptIdentityFactory(context({
      projectId: `project-000${index + 1}`,
      executionId: `execution-000${index + 1}`,
      unitKey: `character:000${index + 1}`
    })));
  }
  await assert.rejects(
    store.attemptIdentityFactory(context({ unitKey: 'character:overflow' })),
    (error) => error instanceof PromptBranchClassificationAttemptStoreError
      && error.code === 'CODEX_CLASSIFICATION_CAPACITY_EXHAUSTED'
  );

  const reopened = createPromptBranchClassificationAttemptStore(options);
  const snapshot = await reopened.readSnapshot();
  assert.deepEqual(snapshot.activeClaimIds, identities.map(({ claimId }) => claimId));
  assert.equal(snapshot.attempts.length, 4);
  assert.equal(Object.isFrozen(snapshot), true);
  await assert.rejects(
    reopened.attemptIdentityFactory(context({ unitKey: 'character:still-full' })),
    (error) => error.code === 'CODEX_CLASSIFICATION_CAPACITY_EXHAUSTED'
  );
});

test('thread compare-and-bind and invocation-before-turn are enforced across attempts', async (t) => {
  const { store } = await fixture(t);
  const first = await store.attemptIdentityFactory(context());
  const second = await store.attemptIdentityFactory(context({
    executionId: 'execution-0002',
    unitKey: 'character:0002'
  }));
  const firstLedger = await store.attemptLedgerFactory({
    attemptIdentity: first,
    unit: unitFor(first),
    retryIndex: 0
  });
  const secondLedger = await store.attemptLedgerFactory({
    attemptIdentity: second,
    unit: unitFor(second),
    retryIndex: 0
  });

  assert.equal(await firstLedger.recordThreadId({
    attemptIdentity: first,
    threadId: 'thread-shared',
    cwd: 'D:\\managed',
    reconciled: false
  }), true);
  assert.equal(await secondLedger.isThreadBound('thread-shared'), true);
  assert.equal(await secondLedger.recordThreadId({
    attemptIdentity: second,
    threadId: 'thread-shared',
    cwd: 'D:\\managed',
    reconciled: false
  }), false);
  assert.equal(await firstLedger.recordThreadId({
    attemptIdentity: first,
    threadId: 'thread-other',
    cwd: 'D:\\managed',
    reconciled: false
  }), false);

  await assert.rejects(
    firstLedger.recordTurnStarted({
      attemptIdentity: first,
      threadId: 'thread-shared',
      turnId: 'turn-0001'
    }),
    (error) => error.code === 'CODEX_CLASSIFICATION_INVOCATION_REQUIRED'
  );
  await firstLedger.recordInvocationRegistered({
    attemptIdentity: first,
    threadId: 'thread-shared',
    cwd: 'D:\\managed'
  });
  await firstLedger.recordTurnStarted({
    attemptIdentity: first,
    threadId: 'thread-shared',
    turnId: 'turn-0001'
  });
  await firstLedger.recordTurnStarted({
    attemptIdentity: first,
    threadId: 'thread-shared',
    turnId: 'turn-0001'
  });
  await assert.rejects(
    firstLedger.recordTurnStartFailure({
      attemptIdentity: first,
      threadId: 'thread-shared',
      failureCode: 'REJECTED',
      requestId: 1
    }),
    (error) => error.code === 'CODEX_CLASSIFICATION_TURN_OUTCOME_CONFLICT'
  );

  const reconciled = await store.attemptIdentityFactory(context({
    executionId: 'execution-0003',
    unitKey: 'character:0003'
  }));
  const reconciledLedger = await store.attemptLedgerFactory({
    attemptIdentity: reconciled,
    unit: unitFor(reconciled),
    retryIndex: 0
  });
  await assert.rejects(
    reconciledLedger.recordThreadId({
      attemptIdentity: reconciled,
      threadId: 'thread-reconciled',
      cwd: 'D:\\managed',
      reconciled: true
    }),
    (error) => error.code === 'CODEX_CLASSIFICATION_RECONCILIATION_REQUIRED'
  );
  await reconciledLedger.recordThreadReconciliation({
    version: 1,
    attemptIdentity: reconciled,
    threadId: 'thread-reconciled',
    cwd: 'D:\\managed',
    source: 'appServer',
    createdAt: 1_800_000_000,
    requestStartedAtMs: 1_800_000_000_000,
    observedAtMs: 1_800_000_001_000,
    baselineThreadIds: ['thread-baseline-a', 'thread-baseline-b'],
    triggerCode: 'APP_SERVER_REQUEST_UNCERTAIN'
  });
  assert.equal(await reconciledLedger.recordThreadId({
    attemptIdentity: reconciled,
    threadId: 'thread-reconciled',
    cwd: 'D:\\managed',
    reconciled: true
  }), true);
});

test('successful settlement is derived from a reopened durable terminal proof and releases one slot', async (t) => {
  const { options, store } = await fixture(t);
  const identity = await store.attemptIdentityFactory(context());
  await bindStartedTurn(store, identity);

  const settlement = await store.settleAttempt({
    attemptIdentity: identity,
    outcome: 'completed',
    threadId: 'thread-0001',
    turnId: 'turn-0001',
    businessCommitted: true,
    unit: unitFor(identity),
    retryIndex: 0,
    evidence: { outputItemId: 'item-0001' },
    result: { key: identity.unitKey, selectedConditionModuleIds: [] }
  });
  assert.equal(settlement.businessCommitted, true);
  assert.equal(settlement.capacityReleased, true);
  assert.match(settlement.businessProofSha256, /^[a-f0-9]{64}$/u);

  const reopened = createPromptBranchClassificationAttemptStore(options);
  const snapshot = await reopened.readSnapshot();
  assert.deepEqual(snapshot.activeClaimIds, []);
  assert.equal(snapshot.attempts[0].settlement.businessProofSha256, settlement.businessProofSha256);
  const idempotent = await reopened.settleAttempt({
    attemptIdentity: identity,
    outcome: 'completed',
    threadId: 'thread-0001',
    turnId: 'turn-0001',
    businessCommitted: true,
    unit: unitFor(identity),
    retryIndex: 0,
    evidence: { outputItemId: 'item-0001' },
    result: { key: identity.unitKey, selectedConditionModuleIds: [] }
  });
  assert.deepEqual(idempotent, settlement);
  await assert.rejects(
    reopened.settleAttempt({
      attemptIdentity: identity,
      outcome: 'completed',
      threadId: 'thread-0001',
      turnId: 'turn-0001',
      businessCommitted: true,
      unit: unitFor(identity),
      retryIndex: 0,
      evidence: { outputItemId: 'different-item' },
      result: { key: identity.unitKey, selectedConditionModuleIds: [] }
    }),
    (error) => error.code === 'CODEX_CLASSIFICATION_SETTLEMENT_CONFLICT'
  );

  const replacement = await reopened.attemptIdentityFactory(context({ unitKey: 'character:0002' }));
  assert.notEqual(replacement.claimId, identity.claimId);
});

test('uncertain turn/start survives restart and cannot be settled or free capacity', async (t) => {
  const { options, store } = await fixture(t);
  const identity = await store.attemptIdentityFactory(context());
  const ledger = await store.attemptLedgerFactory({
    attemptIdentity: identity,
    unit: unitFor(identity),
    retryIndex: 0
  });
  await ledger.recordThreadId({
    attemptIdentity: identity,
    threadId: 'thread-uncertain',
    cwd: 'D:\\managed',
    reconciled: false
  });
  await ledger.recordInvocationRegistered({
    attemptIdentity: identity,
    threadId: 'thread-uncertain',
    cwd: 'D:\\managed'
  });
  await ledger.recordTurnStartUncertain({
    attemptIdentity: identity,
    threadId: 'thread-uncertain',
    lifecycleState: 'turn_start_uncertain',
    failureCode: 'TRANSPORT_CLOSED',
    requestId: 12,
    runtimeGeneration: 'a'.repeat(32),
    connectionEpoch: 3
  });
  await ledger.recordTurnStartUncertain({
    attemptIdentity: identity,
    threadId: 'thread-uncertain',
    lifecycleState: 'turn_start_uncertain',
    failureCode: 'TRANSPORT_CLOSED',
    requestId: 12,
    runtimeGeneration: 'a'.repeat(32),
    connectionEpoch: 3
  });

  const reopened = createPromptBranchClassificationAttemptStore(options);
  await assert.rejects(
    reopened.settleAttempt({
      attemptIdentity: identity,
      outcome: 'classification_failed',
      threadId: 'thread-uncertain',
      turnId: null,
      businessCommitted: false,
      unit: unitFor(identity),
      retryIndex: 0,
      error: Object.assign(new Error('unknown'), { code: 'UNKNOWN' })
    }),
    (error) => error.code === 'CODEX_CLASSIFICATION_TURN_OUTCOME_UNCERTAIN'
  );
  const snapshot = await reopened.readSnapshot();
  assert.deepEqual(snapshot.activeClaimIds, [identity.claimId]);
  assert.equal(snapshot.attempts[0].turnOutcome, 'uncertain');
});

test('deterministic pre-dispatch failure is a durable business terminal and is idempotent', async (t) => {
  const { store } = await fixture(t);
  const identity = await store.attemptIdentityFactory(context());
  const proof = await store.settleAttempt({
    attemptIdentity: identity,
    outcome: 'classification_failed',
    threadId: null,
    turnId: null,
    businessCommitted: false,
    unit: unitFor(identity),
    retryIndex: 0,
    error: Object.assign(new Error('staging failed'), { code: 'STAGING_FAILED' })
  });
  assert.deepEqual(Object.keys(proof).sort(), [
    'businessCommitted', 'businessProofSha256', 'capacityReleased'
  ]);
  assert.equal(proof.businessCommitted, true);
  assert.equal(proof.capacityReleased, true);

  await assert.rejects(
    store.settleAttempt({
      attemptIdentity: identity,
      outcome: 'completed',
      threadId: null,
      turnId: null,
      unit: unitFor(identity),
      retryIndex: 0,
      evidence: {},
      result: {}
    }),
    (error) => error.code === 'CODEX_CLASSIFICATION_SETTLEMENT_CONFLICT'
  );
});

test('preparation failure settles from the authoritative bound thread when lifecycle diagnostics omit it', async (t) => {
  const { store } = await fixture(t);
  const identity = await store.attemptIdentityFactory(context());
  const ledger = await store.attemptLedgerFactory({
    attemptIdentity: identity,
    unit: unitFor(identity),
    retryIndex: 0
  });
  await ledger.recordThreadId({
    attemptIdentity: identity,
    threadId: 'thread-preparation',
    cwd: 'D:\\managed',
    reconciled: false
  });
  await ledger.recordThreadPreparationFailure({
    threadId: 'thread-preparation',
    failureStage: 'set_thread_name',
    failureCode: 'CODEX_MANAGED_THREAD_NAME_FAILED'
  });

  const proof = await store.settleAttempt({
    attemptIdentity: identity,
    outcome: 'classification_failed',
    threadId: null,
    turnId: null,
    businessCommitted: false,
    unit: unitFor(identity),
    retryIndex: 0,
    error: Object.assign(new Error('name failed'), {
      code: 'CODEX_MANAGED_THREAD_NAME_FAILED'
    })
  });
  assert.equal(proof.capacityReleased, true);
  const snapshot = await store.readSnapshot();
  assert.equal(snapshot.attempts[0].settlement.threadId, 'thread-preparation');
});

test('exact identity rejects cross-execution settlement, ledger use, and claim reuse', async (t) => {
  const duplicate = 'classification-fixed-claim';
  const { store } = await fixture(t, { claimIds: [duplicate, duplicate] });
  const identity = await store.attemptIdentityFactory(context());
  const foreign = { ...identity, executionId: 'execution-foreign' };

  await assert.rejects(
    store.attemptLedgerFactory({
      attemptIdentity: foreign,
      unit: unitFor(identity),
      retryIndex: 0
    }),
    (error) => error.code === 'CODEX_CLASSIFICATION_ATTEMPT_SCOPE_MISMATCH'
  );
  await assert.rejects(
    store.settleAttempt({
      attemptIdentity: foreign,
      outcome: 'classification_failed',
      threadId: null,
      turnId: null,
      unit: unitFor(identity),
      retryIndex: 0,
      error: new Error('foreign')
    }),
    (error) => error.code === 'CODEX_CLASSIFICATION_ATTEMPT_SCOPE_MISMATCH'
  );
  await assert.rejects(
    store.attemptIdentityFactory(context({ unitKey: 'character:0002' })),
    (error) => error.code === 'CODEX_CLASSIFICATION_ATTEMPT_ID_REUSED'
  );
});

test('corrupt active capacity proof fails closed after restart', async (t) => {
  const { options, store } = await fixture(t);
  await store.attemptIdentityFactory(context());
  const document = JSON.parse(await readFile(options.stateFile, 'utf8'));
  document.activeClaimIds = [];
  await import('../src/server/storage/atomic-json-file.mjs').then(({ writeJsonFileAtomic }) => (
    writeJsonFileAtomic(options.stateFile, document)
  ));

  const reopened = createPromptBranchClassificationAttemptStore(options);
  await assert.rejects(
    reopened.readSnapshot(),
    (error) => error.code === 'CODEX_CLASSIFICATION_ATTEMPT_CAPACITY_INVALID'
  );
});
