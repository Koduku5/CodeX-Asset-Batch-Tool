import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CLAIM_FENCE_FIELDS,
  CLAIM_FENCE_LANES,
  CLAIM_STABLE_STATE_RANK,
  CLAIM_STABLE_STATES,
  CLAIM_STATE_OVERLAYS,
  ClaimFenceContractError,
  ClaimFenceRetiredError,
  advanceClaimFenceStableStateV1,
  applyClaimFenceOverlayV1,
  assertClaimFenceRequeueAllowedV1,
  assertClaimFenceV1,
  claimFenceV1Equals,
  claimFenceV1MismatchedFields,
  clearClaimFenceOverlayV1,
  initialClaimFenceStateV1,
  normalizeClaimFenceStateV1,
  normalizeClaimFenceV1,
  retireClaimFenceStateV1
} from '../engine/scripts/lib/imagegen-claim-contract.mjs';

const baseFence = (overrides = {}) => ({
  projectId: 'project-0001',
  lane: 'generation',
  executionId: 'execution-0001',
  slot: 1,
  claimId: 'claim-0001',
  nonce: 'nonce-0001',
  fenceEpoch: 0,
  runtimeGeneration: 'a'.repeat(32),
  ...overrides
});

const state = (stableState, overlay = null, overrides = {}) => ({
  version: 1,
  stableState,
  overlay,
  ...overrides
});

const expectCode = (code) => (error) => {
  assert.ok(error instanceof ClaimFenceContractError);
  assert.equal(error.code, code);
  return true;
};

test('ClaimFenceV1 normalizes exactly eight fields and deep-freezes its output', () => {
  const normalized = normalizeClaimFenceV1(baseFence());
  assert.deepEqual(Object.keys(normalized), CLAIM_FENCE_FIELDS);
  assert.deepEqual(normalized, baseFence());
  assert.equal(Object.isFrozen(normalized), true);
  assert.equal(CLAIM_FENCE_FIELDS.includes('projectRootIdentity'), false);
  assert.throws(
    () => normalizeClaimFenceV1(baseFence({ projectRootIdentity: 'root-proof' })),
    expectCode('CLAIM_FENCE_INVALID')
  );
  assert.throws(
    () => normalizeClaimFenceV1(new (class ClaimFenceLike {
      constructor() { Object.assign(this, baseFence()); }
    })()),
    expectCode('CLAIM_FENCE_INVALID')
  );
});

test('ClaimFenceV1 rejects symbol, hidden, and accessor properties without executing getters', () => {
  const symbolic = baseFence();
  symbolic[Symbol('extra')] = true;
  assert.throws(
    () => normalizeClaimFenceV1(symbolic),
    expectCode('CLAIM_FENCE_INVALID')
  );

  const hidden = baseFence();
  Object.defineProperty(hidden, 'extra', { value: true });
  assert.throws(
    () => normalizeClaimFenceV1(hidden),
    expectCode('CLAIM_FENCE_INVALID')
  );

  let getterCalls = 0;
  const accessor = baseFence();
  Object.defineProperty(accessor, 'claimId', {
    get() {
      getterCalls += 1;
      return 'must-not-be-read';
    },
    enumerable: true,
    configurable: true
  });
  assert.throws(
    () => normalizeClaimFenceV1(accessor),
    expectCode('CLAIM_FENCE_INVALID')
  );
  assert.equal(getterCalls, 0);

  const stateWithSymbol = state('claimed');
  stateWithSymbol[Symbol('extra')] = true;
  assert.throws(
    () => normalizeClaimFenceStateV1(stateWithSymbol),
    expectCode('CLAIM_STATE_INVALID')
  );
});

test('ClaimFenceV1 fails closed when any one of its eight fields is missing', () => {
  for (const field of CLAIM_FENCE_FIELDS) {
    const candidate = baseFence();
    delete candidate[field];
    assert.throws(
      () => normalizeClaimFenceV1(candidate),
      expectCode('CLAIM_FENCE_INVALID'),
      `missing ${field}`
    );
  }
});

test('field-by-field comparison reports every exact mismatch in canonical order', () => {
  const changes = {
    projectId: 'project-0002',
    lane: 'gallery-revision',
    executionId: 'execution-0002',
    slot: 2,
    claimId: 'claim-0002',
    nonce: 'nonce-0002',
    fenceEpoch: 1,
    runtimeGeneration: 'b'.repeat(32)
  };
  for (const field of CLAIM_FENCE_FIELDS) {
    const mismatches = claimFenceV1MismatchedFields(
      baseFence(),
      baseFence({ [field]: changes[field] })
    );
    assert.deepEqual(mismatches, [field]);
    assert.equal(Object.isFrozen(mismatches), true);
  }
  assert.deepEqual(
    claimFenceV1MismatchedFields(baseFence(), baseFence(changes)),
    CLAIM_FENCE_FIELDS
  );
});

test('claimId and nonce mismatches independently retire the observed fence', () => {
  for (const field of ['claimId', 'nonce']) {
    const observed = baseFence({
      [field]: field === 'claimId' ? 'claim-replaced' : 'nonce-replaced'
    });
    assert.throws(
      () => assertClaimFenceV1({ expected: baseFence(), observed }),
      (error) => {
        assert.ok(error instanceof ClaimFenceRetiredError);
        assert.equal(error.code, 'CLAIM_RETIRED');
        assert.deepEqual(error.mismatchedFields, [field]);
        assert.equal(Object.isFrozen(error.mismatchedFields), true);
        assert.equal(Object.isFrozen(error.details), true);
        assert.equal(Object.isFrozen(error.details.mismatchedFields), true);
        return true;
      }
    );
  }
});

test('fence assertion requires independent expected and observed inputs', () => {
  assert.equal(claimFenceV1Equals(baseFence(), baseFence()), true);
  const observed = assertClaimFenceV1({ expected: baseFence(), observed: baseFence() });
  assert.deepEqual(observed, baseFence());
  assert.equal(Object.isFrozen(observed), true);
  assert.throws(
    () => assertClaimFenceV1({ observed: baseFence() }),
    expectCode('CLAIM_FENCE_EXPECTED_REQUIRED')
  );
  assert.throws(
    () => assertClaimFenceV1({ expected: baseFence() }),
    expectCode('CLAIM_FENCE_EXPECTED_REQUIRED')
  );
});

test('canonical lanes, slot, epoch, and runtime generation enforce exact boundaries', () => {
  for (const lane of CLAIM_FENCE_LANES) {
    assert.equal(normalizeClaimFenceV1(baseFence({ lane })).lane, lane);
  }
  for (const lane of ['', 'revision', 'gallery_revision', 'Generation']) {
    assert.throws(
      () => normalizeClaimFenceV1(baseFence({ lane })),
      expectCode('CLAIM_FENCE_INVALID')
    );
  }
  for (const slot of [1, 4]) {
    assert.equal(normalizeClaimFenceV1(baseFence({ slot })).slot, slot);
  }
  for (const slot of [0, 5, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () => normalizeClaimFenceV1(baseFence({ slot })),
      expectCode('CLAIM_FENCE_INVALID')
    );
  }
  for (const fenceEpoch of [0, Number.MAX_SAFE_INTEGER]) {
    assert.equal(
      normalizeClaimFenceV1(baseFence({ fenceEpoch })).fenceEpoch,
      fenceEpoch
    );
  }
  for (const fenceEpoch of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () => normalizeClaimFenceV1(baseFence({ fenceEpoch })),
      expectCode('CLAIM_FENCE_INVALID')
    );
  }
  for (const runtimeGeneration of [
    'A'.repeat(32),
    'a'.repeat(31),
    'a'.repeat(33),
    'g'.repeat(32)
  ]) {
    assert.throws(
      () => normalizeClaimFenceV1(baseFence({ runtimeGeneration })),
      expectCode('CLAIM_FENCE_INVALID')
    );
  }
});

test('claim identifiers are non-empty, trimmed, control-safe, and claimId is distinct from nonce', () => {
  for (const field of ['projectId', 'executionId', 'claimId', 'nonce']) {
    for (const value of ['', ' padded', 'padded ', 'line\nbreak', `nul\u0000byte`]) {
      assert.throws(
        () => normalizeClaimFenceV1(baseFence({ [field]: value })),
        expectCode('CLAIM_FENCE_INVALID'),
        `${field}=${JSON.stringify(value)}`
      );
    }
  }
  assert.throws(
    () => normalizeClaimFenceV1(baseFence({ nonce: 'claim-0001' })),
    expectCode('CLAIM_FENCE_INVALID')
  );
});

test('stable claim stages advance exactly one step, preserve rank, and are idempotent', () => {
  assert.deepEqual(Object.keys(CLAIM_STABLE_STATE_RANK), CLAIM_STABLE_STATES);
  let current = initialClaimFenceStateV1();
  assert.deepEqual(current, state('claimed'));
  assert.equal(Object.isFrozen(current), true);
  for (let index = 0; index < CLAIM_STABLE_STATES.length; index += 1) {
    const expectedStableState = CLAIM_STABLE_STATES[index];
    assert.equal(current.stableState, expectedStableState);
    const idempotent = advanceClaimFenceStableStateV1(current, expectedStableState);
    assert.deepEqual(idempotent, current);
    assert.equal(Object.isFrozen(idempotent), true);
    if (index + 1 < CLAIM_STABLE_STATES.length) {
      current = advanceClaimFenceStableStateV1(
        current,
        CLAIM_STABLE_STATES[index + 1]
      );
    }
  }
  assert.equal(current.stableState, 'completed');
  assert.throws(
    () => applyClaimFenceOverlayV1(current, 'retry_wait'),
    expectCode('CLAIM_STATE_TERMINAL')
  );
});

test('stable state jumps, rollback, unknown state, and active-overlay advancement fail closed', () => {
  assert.throws(
    () => advanceClaimFenceStableStateV1(state('claimed'), 'turn_started'),
    expectCode('CLAIM_STATE_TRANSITION_INVALID')
  );
  assert.throws(
    () => advanceClaimFenceStableStateV1(state('turn_started'), 'claimed'),
    expectCode('CLAIM_STATE_TRANSITION_INVALID')
  );
  assert.throws(
    () => advanceClaimFenceStableStateV1(state('claimed'), 'future_state'),
    expectCode('CLAIM_STATE_INVALID')
  );
  assert.throws(
    () => advanceClaimFenceStableStateV1(
      state('turn_started', 'retry_wait'),
      'image_started'
    ),
    expectCode('CLAIM_STATE_OVERLAY_ACTIVE')
  );
});

test('overlays preserve stableState, require explicit clearing, and are homomorphically idempotent', () => {
  const base = state('turn_started');
  for (const overlay of [
    'retry_wait',
    'environment_blocked',
    'integrity_blocked'
  ]) {
    const applied = applyClaimFenceOverlayV1(base, overlay);
    assert.deepEqual(applied, state('turn_started', overlay));
    assert.equal(Object.isFrozen(applied), true);
    assert.deepEqual(applyClaimFenceOverlayV1(applied, overlay), applied);
    assert.deepEqual(clearClaimFenceOverlayV1(applied), base);
  }
  const waiting = applyClaimFenceOverlayV1(base, 'retry_wait');
  assert.throws(
    () => applyClaimFenceOverlayV1(waiting, 'environment_blocked'),
    expectCode('CLAIM_STATE_OVERLAY_TRANSITION_INVALID')
  );
  const retiredFromWaiting = retireClaimFenceStateV1(waiting);
  assert.deepEqual(retiredFromWaiting, state('turn_started', 'retired'));
  assert.throws(
    () => clearClaimFenceOverlayV1(retiredFromWaiting),
    expectCode('CLAIM_STATE_TERMINAL')
  );
  assert.deepEqual(clearClaimFenceOverlayV1(base), base);
});

test('failed_retryable and requeue are forbidden at image_started or later', () => {
  for (const stableState of ['claimed', 'invocation_registered', 'turn_started']) {
    const retryable = applyClaimFenceOverlayV1(state(stableState), 'failed_retryable');
    assert.deepEqual(assertClaimFenceRequeueAllowedV1(retryable), retryable);
  }
  for (const stableState of CLAIM_STABLE_STATES.slice(
    CLAIM_STABLE_STATE_RANK.image_started
  )) {
    assert.throws(
      () => applyClaimFenceOverlayV1(state(stableState), 'failed_retryable'),
      expectCode(stableState === 'completed'
        ? 'CLAIM_STATE_TERMINAL'
        : 'CLAIM_REQUEUE_FORBIDDEN')
    );
    if (stableState !== 'completed') {
      assert.throws(
        () => normalizeClaimFenceStateV1(state(stableState, 'failed_retryable')),
        expectCode('CLAIM_REQUEUE_FORBIDDEN')
      );
      const persistenceWait = applyClaimFenceOverlayV1(state(stableState), 'retry_wait');
      assert.equal(persistenceWait.overlay, 'retry_wait');
      assert.throws(
        () => assertClaimFenceRequeueAllowedV1(persistenceWait),
        expectCode('CLAIM_REQUEUE_FORBIDDEN')
      );
    }
  }
  assert.throws(
    () => assertClaimFenceRequeueAllowedV1(state('turn_started')),
    expectCode('CLAIM_REQUEUE_FORBIDDEN')
  );
});

test('retired and completed are immutable terminals', () => {
  const retired = applyClaimFenceOverlayV1(state('image_recorded'), 'retired');
  assert.deepEqual(retired, state('image_recorded', 'retired'));
  assert.deepEqual(applyClaimFenceOverlayV1(retired, 'retired'), retired);
  assert.deepEqual(
    advanceClaimFenceStableStateV1(retired, 'image_recorded'),
    retired
  );
  assert.throws(
    () => advanceClaimFenceStableStateV1(retired, 'staged'),
    expectCode('CLAIM_STATE_TERMINAL')
  );
  assert.throws(
    () => clearClaimFenceOverlayV1(retired),
    expectCode('CLAIM_STATE_TERMINAL')
  );
  const completed = state('completed');
  assert.deepEqual(
    advanceClaimFenceStableStateV1(completed, 'completed'),
    completed
  );
  assert.throws(
    () => normalizeClaimFenceStateV1(state('completed', 'retired')),
    expectCode('CLAIM_STATE_INVALID')
  );
  assert.throws(
    () => retireClaimFenceStateV1(state('publishing')),
    expectCode('CLAIM_PUBLISHING_RECOVERY_REQUIRED')
  );
  assert.throws(
    () => retireClaimFenceStateV1(state('publishing', 'integrity_blocked')),
    expectCode('CLAIM_PUBLISHING_RECOVERY_REQUIRED')
  );
  assert.throws(
    () => normalizeClaimFenceStateV1(state('publishing', 'retired')),
    expectCode('CLAIM_PUBLISHING_RECOVERY_REQUIRED')
  );
});

test('state normalization rejects missing, extra, and unknown fields while deep-freezing valid overlays', () => {
  for (const field of ['version', 'stableState', 'overlay']) {
    const candidate = state('claimed');
    delete candidate[field];
    assert.throws(
      () => normalizeClaimFenceStateV1(candidate),
      expectCode('CLAIM_STATE_INVALID')
    );
  }
  for (const candidate of [
    state('claimed', null, { extra: true }),
    state('claimed', null, { version: 2 }),
    state('future_state'),
    state('claimed', 'future_overlay')
  ]) {
    assert.throws(
      () => normalizeClaimFenceStateV1(candidate),
      expectCode('CLAIM_STATE_INVALID')
    );
  }
  for (const overlay of CLAIM_STATE_OVERLAYS) {
    if (overlay === 'failed_retryable') continue;
    const normalized = normalizeClaimFenceStateV1(state('turn_started', overlay));
    assert.equal(Object.isFrozen(normalized), true);
  }
});
