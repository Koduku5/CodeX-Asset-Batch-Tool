import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';

import { CLAIM_FENCE_FIELDS } from '../engine/scripts/lib/imagegen-claim-contract.mjs';
import { createQuarantinedResult } from '../src/server/builtin-generation/quarantined-result-contract.mjs';
import {
  RECOVERY_DECISION_FIELDS,
  RECOVERY_FENCE_FIELDS,
  RECOVERY_PORT_VERDICTS,
  RecoveryContractError,
  RecoveryFenceMismatchError,
  assertRecoveryFenceV1,
  createRecoveryPortDecision,
  normalizeRecoveryFenceV1,
  normalizeRecoveryPortDecision,
  recoveryFenceV1Equals,
  recoveryFenceV1MismatchedFields,
  recoveryFenceV1ToClaimFenceV1
} from '../src/server/imagegen-recovery/contracts.mjs';

const fence = (changes = {}) => ({
  accountIdentityHash: 'a'.repeat(64),
  projectRootIdentity: 'root-proof-0001',
  projectId: 'project-0001',
  lane: 'generation',
  executionId: 'execution-0001',
  slot: 1,
  claimId: 'claim-0001',
  nonce: 'nonce-0001',
  fenceEpoch: 0,
  runtimeGeneration: '1'.repeat(32),
  ...changes
});

const quarantined = (reasonCode = 'PNG_SHA256_MISMATCH') => createQuarantinedResult({
  claimId: 'claim-0001',
  executionId: 'execution-0001',
  lane: 'generation',
  assetKey: 'asset-0001',
  reasonCode,
  message: '隔离证据不一致',
  generatedImagePath: resolve('tmp', 'quarantined-image.png'),
  pngSha256: 'b'.repeat(64),
  threadId: 'thread-0001',
  turnId: 'turn-0001',
  itemId: 'item-0001',
  createdAt: '2026-08-29T00:00:00.000Z'
});

const decision = (changes = {}) => ({
  state: 'recovered',
  detected: 1,
  recovered: 1,
  retryQueued: 0,
  blocked: 0,
  nextRetryAt: null,
  message: '原图已幂等提交',
  quarantinedResults: [],
  blockedCount: 0,
  projectIntegrityBlocked: false,
  ...changes
});

const expectCode = (code) => (error) => {
  assert.ok(error instanceof RecoveryContractError);
  assert.equal(error.code, code);
  return true;
};

test('RecoveryFenceV1 is the exact ten-field extension of ClaimFenceV1', () => {
  assert.deepEqual(RECOVERY_FENCE_FIELDS, [
    'accountIdentityHash',
    'projectRootIdentity',
    ...CLAIM_FENCE_FIELDS
  ]);
  const normalized = normalizeRecoveryFenceV1(fence());
  assert.deepEqual(Object.keys(normalized), RECOVERY_FENCE_FIELDS);
  assert.deepEqual(normalized, fence());
  assert.equal(Object.isFrozen(normalized), true);

  const extracted = recoveryFenceV1ToClaimFenceV1(normalized);
  assert.deepEqual(Object.keys(extracted), CLAIM_FENCE_FIELDS);
  assert.deepEqual(
    extracted,
    Object.fromEntries(CLAIM_FENCE_FIELDS.map((field) => [field, fence()[field]]))
  );
  assert.equal(Object.isFrozen(extracted), true);
});

test('RecoveryFenceV1 fails closed on every missing, unknown, hidden, symbol, or accessor field', () => {
  for (const field of RECOVERY_FENCE_FIELDS) {
    const candidate = fence();
    delete candidate[field];
    assert.throws(
      () => normalizeRecoveryFenceV1(candidate),
      expectCode('RECOVERY_FENCE_INVALID'),
      `missing ${field}`
    );
  }

  assert.throws(
    () => normalizeRecoveryFenceV1({ ...fence(), unexpected: true }),
    expectCode('RECOVERY_FENCE_INVALID')
  );
  const hidden = fence();
  Object.defineProperty(hidden, 'hidden', { value: true });
  assert.throws(
    () => normalizeRecoveryFenceV1(hidden),
    expectCode('RECOVERY_FENCE_INVALID')
  );
  const symbolic = fence();
  symbolic[Symbol('unexpected')] = true;
  assert.throws(
    () => normalizeRecoveryFenceV1(symbolic),
    expectCode('RECOVERY_FENCE_INVALID')
  );
  let getterCalls = 0;
  const accessor = fence();
  Object.defineProperty(accessor, 'accountIdentityHash', {
    enumerable: true,
    configurable: true,
    get() {
      getterCalls += 1;
      return 'b'.repeat(64);
    }
  });
  assert.throws(
    () => normalizeRecoveryFenceV1(accessor),
    expectCode('RECOVERY_FENCE_INVALID')
  );
  assert.equal(getterCalls, 0);
  assert.throws(
    () => normalizeRecoveryFenceV1(new (class RecoveryFenceLike {
      constructor() { Object.assign(this, fence()); }
    })()),
    expectCode('RECOVERY_FENCE_INVALID')
  );
});

test('account hash and project-root identity are strict, safe recovery identities', () => {
  for (const accountIdentityHash of [
    'A'.repeat(64),
    'a'.repeat(63),
    'a'.repeat(65),
    'g'.repeat(64)
  ]) {
    assert.throws(
      () => normalizeRecoveryFenceV1(fence({ accountIdentityHash })),
      expectCode('RECOVERY_FENCE_INVALID')
    );
  }
  for (const projectRootIdentity of [
    '',
    ' root-proof',
    'root-proof ',
    'root\nproof',
    `root\u0000proof`,
    'r'.repeat(513)
  ]) {
    assert.throws(
      () => normalizeRecoveryFenceV1(fence({ projectRootIdentity })),
      expectCode('RECOVERY_FENCE_INVALID')
    );
  }
});

test('all ten recovery-fence fields mismatch independently in canonical order', () => {
  const changes = {
    accountIdentityHash: 'b'.repeat(64),
    projectRootIdentity: 'root-proof-0002',
    projectId: 'project-0002',
    lane: 'gallery-revision',
    executionId: 'execution-0002',
    slot: 2,
    claimId: 'claim-0002',
    nonce: 'nonce-0002',
    fenceEpoch: 1,
    runtimeGeneration: '2'.repeat(32)
  };
  for (const field of RECOVERY_FENCE_FIELDS) {
    const observed = fence({ [field]: changes[field] });
    const mismatches = recoveryFenceV1MismatchedFields(fence(), observed);
    assert.deepEqual(mismatches, [field]);
    assert.equal(Object.isFrozen(mismatches), true);
    assert.equal(recoveryFenceV1Equals(fence(), observed), false);
    assert.throws(
      () => assertRecoveryFenceV1({ expected: fence(), observed }),
      (error) => {
        assert.ok(error instanceof RecoveryFenceMismatchError);
        assert.equal(error.code, 'RECOVERY_FENCE_MISMATCH');
        assert.deepEqual(error.mismatchedFields, [field]);
        assert.equal(Object.isFrozen(error.mismatchedFields), true);
        assert.equal(Object.isFrozen(error.details), true);
        return true;
      },
      `mismatch ${field}`
    );
  }
  assert.deepEqual(
    recoveryFenceV1MismatchedFields(fence(), fence(changes)),
    RECOVERY_FENCE_FIELDS
  );
  assert.equal(recoveryFenceV1Equals(fence(), fence()), true);
  assert.deepEqual(
    assertRecoveryFenceV1({ expected: fence(), observed: fence() }),
    fence()
  );
  assert.throws(
    () => assertRecoveryFenceV1({ observed: fence() }),
    expectCode('RECOVERY_FENCE_EXPECTED_REQUIRED')
  );
  assert.throws(
    () => assertRecoveryFenceV1({ expected: fence(), observed: fence(), extra: true }),
    expectCode('RECOVERY_FENCE_EXPECTED_REQUIRED')
  );
});

test('RecoveryPort accepts only five verdicts with one exact deeply frozen summary shape', () => {
  const localBlock = quarantined();
  const projectBlock = quarantined('FORMAL_OUTPUT_HASH_CONFLICT');
  const valid = [
    decision(),
    decision({ detected: 0, recovered: 0 }),
    decision({
      state: 'retry_wait',
      detected: 1,
      recovered: 0,
      nextRetryAt: '2026-08-29T00:01:00.000Z'
    }),
    decision({
      state: 'retry_wait',
      detected: 2,
      recovered: 0,
      blocked: 1,
      nextRetryAt: '2026-08-29T00:01:00.000Z',
      quarantinedResults: [localBlock],
      blockedCount: 1
    }),
    decision({
      state: 'integrity_blocked',
      recovered: 0,
      blocked: 1,
      quarantinedResults: [localBlock],
      blockedCount: 1
    }),
    decision({
      state: 'project_integrity_blocked',
      recovered: 0,
      blocked: 1,
      quarantinedResults: [projectBlock],
      blockedCount: 1,
      projectIntegrityBlocked: true
    }),
    decision({
      state: 'project_integrity_blocked',
      detected: 0,
      recovered: 0,
      projectIntegrityBlocked: true
    }),
    decision({
      state: 'no_trusted_image',
      detected: 0,
      recovered: 0
    })
  ];
  assert.deepEqual(
    [...new Set(valid.map(({ state }) => state))],
    RECOVERY_PORT_VERDICTS
  );
  for (const value of valid) {
    const normalized = normalizeRecoveryPortDecision(value);
    assert.deepEqual(Object.keys(normalized), RECOVERY_DECISION_FIELDS);
    assert.equal(Object.isFrozen(normalized), true);
    assert.equal(Object.isFrozen(normalized.quarantinedResults), true);
    if (normalized.quarantinedResults.length > 0) {
      assert.equal(Object.isFrozen(normalized.quarantinedResults[0]), true);
      assert.equal(
        Object.isFrozen(normalized.quarantinedResults[0].availableActions),
        true
      );
    }
  }
});

test('RecoveryContractError deeply freezes descendants inside an already frozen child', () => {
  const nested = { value: 'immutable' };
  const shallowFrozen = Object.freeze({ nested });
  const error = new RecoveryContractError('TEST', 'test', {
    details: { shallowFrozen }
  });
  assert.equal(Object.isFrozen(error.details), true);
  assert.equal(Object.isFrozen(error.details.shallowFrozen), true);
  assert.equal(Object.isFrozen(error.details.shallowFrozen.nested), true);
});

test('decision constructor derives quarantine counts and the project gate through one normalizer', () => {
  const localBlock = createRecoveryPortDecision({
    state: 'integrity_blocked',
    detected: 1,
    message: 'claim 局部隔离',
    quarantinedResults: [quarantined()]
  });
  assert.equal(localBlock.blocked, 1);
  assert.equal(localBlock.blockedCount, 1);
  assert.equal(localBlock.projectIntegrityBlocked, false);
  assert.equal(localBlock.retryQueued, 0);

  const projectBlock = createRecoveryPortDecision({
    state: 'project_integrity_blocked',
    detected: 1,
    message: '项目正式状态隔离',
    quarantinedResults: [quarantined('FORMAL_OUTPUT_HASH_CONFLICT')]
  });
  assert.equal(projectBlock.blocked, 1);
  assert.equal(projectBlock.blockedCount, 1);
  assert.equal(projectBlock.projectIntegrityBlocked, true);
});

test('RecoveryPort rejects requeue, count drift, gate drift, state drift, and noncanonical retry time', () => {
  const localBlock = quarantined();
  const projectBlock = quarantined('FORMAL_OUTPUT_HASH_CONFLICT');
  for (const candidate of [
    decision({ retryQueued: 1 }),
    decision({ blockedCount: 1 }),
    decision({ detected: 1, recovered: 0 }),
    decision({
      state: 'integrity_blocked',
      recovered: 0,
      blocked: 1,
      quarantinedResults: [localBlock],
      blockedCount: 1,
      projectIntegrityBlocked: true
    }),
    decision({
      state: 'integrity_blocked',
      recovered: 0,
      blocked: 1,
      quarantinedResults: [projectBlock],
      blockedCount: 1,
      projectIntegrityBlocked: true
    }),
    decision({
      state: 'recovered',
      recovered: 0,
      blocked: 1,
      quarantinedResults: [localBlock],
      blockedCount: 1
    }),
    decision({ state: 'retry_wait', recovered: 0 }),
    decision({ nextRetryAt: '2026-08-29T00:00:00+00:00' }),
    decision({ state: 'future_verdict' })
  ]) {
    assert.throws(
      () => normalizeRecoveryPortDecision(candidate),
      expectCode('RECOVERY_PORT_DECISION_INVALID')
    );
  }
});

test('RecoveryPort exact fields reject missing, extra, symbol, and accessor properties', () => {
  for (const field of RECOVERY_DECISION_FIELDS) {
    const candidate = decision();
    delete candidate[field];
    assert.throws(
      () => normalizeRecoveryPortDecision(candidate),
      expectCode('RECOVERY_PORT_DECISION_INVALID'),
      `missing ${field}`
    );
  }
  assert.throws(
    () => normalizeRecoveryPortDecision({ ...decision(), extra: true }),
    expectCode('RECOVERY_PORT_DECISION_INVALID')
  );
  const symbolic = decision();
  symbolic[Symbol('extra')] = true;
  assert.throws(
    () => normalizeRecoveryPortDecision(symbolic),
    expectCode('RECOVERY_PORT_DECISION_INVALID')
  );
  let getterCalls = 0;
  const accessor = decision();
  Object.defineProperty(accessor, 'state', {
    enumerable: true,
    configurable: true,
    get() {
      getterCalls += 1;
      return 'recovered';
    }
  });
  assert.throws(
    () => normalizeRecoveryPortDecision(accessor),
    expectCode('RECOVERY_PORT_DECISION_INVALID')
  );
  assert.equal(getterCalls, 0);
});
