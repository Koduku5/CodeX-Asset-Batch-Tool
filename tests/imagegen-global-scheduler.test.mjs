import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createTurnWithoutImageEvidence,
  IMAGEGEN_AIMD_COOLDOWN_MS,
  IMAGEGEN_INITIAL_TOTAL_CAPACITY,
  IMAGEGEN_MIN_TOTAL_CAPACITY,
  ImagegenGlobalSchedulerError,
  openImagegenGlobalScheduler
} from '../src/server/imagegen-global-scheduler.mjs';

const ACCOUNT_A = 'a'.repeat(64);
const ACCOUNT_B = 'b'.repeat(64);
const RUNTIME_A = '1'.repeat(32);
const RUNTIME_B = '2'.repeat(32);
const RUNTIME_C = '3'.repeat(32);

const createClock = () => {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 7, 28, 0, 0, tick++));
};

const createManualClock = (initial = '2026-08-28T00:00:00.000Z') => {
  let current = Date.parse(initial);
  const clock = () => new Date(current);
  clock.advance = (milliseconds) => { current += milliseconds; };
  return clock;
};

const createTokenFactory = (prefix = 'reservation') => {
  let sequence = 0;
  return () => `${prefix}-${String(++sequence).padStart(6, '0')}`;
};

const identity = ({
  projectId,
  lane = 'generation',
  index,
  runtimeGeneration = RUNTIME_A,
  projectRootIdentity = `${projectId}-root`,
  executionId = `${projectId}-execution`,
  slot = ((index - 1) % 4) + 1
}) => ({
  projectId,
  projectRootIdentity,
  lane,
  executionId,
  slot,
  claimId: `${projectId}-${lane}-claim-${index}`,
  nonce: `${projectId}-${lane}-nonce-${index}`,
  fenceEpoch: index,
  runtimeGeneration,
  threadId: null,
  turnId: null,
  itemId: null
});

const bindGrant = async (scheduler, grant, suffix = grant.identity.claimId) => (
  scheduler.bindInvocationIdentity({
    reservationToken: grant.reservationToken,
    admissionIdentity: grant.identity,
    invocationIdentity: {
      threadId: `thread-${suffix}`,
      turnId: `turn-${suffix}`,
      itemId: `item-${suffix}`
    }
  })
);

const bindTurnGrant = async (scheduler, grant, suffix = grant.identity.claimId) => (
  scheduler.bindTurnIdentity({
    reservationToken: grant.reservationToken,
    admissionIdentity: grant.identity,
    turnIdentity: {
      threadId: `thread-${suffix}`,
      turnId: `turn-${suffix}`
    }
  })
);

const noImageEvidence = (turnBoundIdentity, suffix = turnBoundIdentity.claimId) => (
  createTurnWithoutImageEvidence({
    evidenceId: `evidence-${suffix}`,
    source: 'app_server_turn_read',
    runtimeGeneration: turnBoundIdentity.runtimeGeneration,
    threadId: turnBoundIdentity.threadId,
    turnId: turnBoundIdentity.turnId,
    terminalStatus: 'completed',
    verifiedAt: '2026-08-28T00:01:00.000Z'
  })
);

const createFixture = async (context, {
  accountIdentityHash = ACCOUNT_A,
  runtimeGeneration = RUNTIME_A,
  capacity = 4,
  tokenPrefix = 'reservation',
  createReservationToken = null,
  now = null
} = {}) => {
  const applicationStateRoot = await mkdtemp(path.join(os.tmpdir(), 'ka-imagegen-scheduler-'));
  context.after(() => rm(applicationStateRoot, { recursive: true, force: true }));
  const scheduler = await openImagegenGlobalScheduler({
    applicationStateRoot,
    accountIdentityHash,
    initialRuntimeGeneration: runtimeGeneration,
    initialEffectiveTotalCapacity: capacity,
    now: now ?? createClock(),
    createReservationToken: createReservationToken ?? createTokenFactory(tokenPrefix)
  });
  return { applicationStateRoot, scheduler };
};

const enqueueAll = async (scheduler, identities) => {
  for (const entry of identities) {
    assert.equal((await scheduler.enqueue(entry)).status, 'queued');
  }
};

test('capacity 4 gives four pending (projectId,lane) keys one grant each in a fair round', async (context) => {
  const { scheduler } = await createFixture(context);
  const projects = ['project-a', 'project-b', 'project-c', 'project-d'];
  await enqueueAll(scheduler, projects.flatMap((projectId) => [
    identity({ projectId, index: 1 }),
    identity({ projectId, index: 2 })
  ]));

  const dispatched = await scheduler.dispatch({ runtimeGeneration: RUNTIME_A });

  assert.equal(dispatched.status, 'granted');
  assert.equal(dispatched.grants.length, 4);
  assert.deepEqual(
    dispatched.grants.map((entry) => entry.identity.projectId),
    projects
  );
  assert.deepEqual(
    dispatched.grants.map((entry) => entry.identity.claimId),
    projects.map((projectId) => `${projectId}-generation-claim-1`)
  );
  const state = await scheduler.inspect();
  assert.equal(state.reservations.length, 4);
  assert.equal(state.queues.reduce((total, entry) => total + entry.pending.length, 0), 4);
});

test('claim slot is mandatory, bounded to 1..4, and may be reused by different projects', async (context) => {
  const { scheduler } = await createFixture(context);
  const missingSlot = identity({ projectId: 'missing-slot', index: 1 });
  delete missingSlot.slot;
  await assert.rejects(scheduler.enqueue(missingSlot), TypeError);
  await assert.rejects(
    scheduler.enqueue(identity({ projectId: 'slot-zero', index: 1, slot: 0 })),
    TypeError
  );
  await assert.rejects(
    scheduler.enqueue(identity({ projectId: 'slot-five', index: 1, slot: 5 })),
    TypeError
  );

  const sharedSlotClaims = [
    identity({ projectId: 'shared-slot-a', index: 1, slot: 1 }),
    identity({ projectId: 'shared-slot-b', index: 1, slot: 1 })
  ];
  await enqueueAll(scheduler, sharedSlotClaims);
  const grants = (await scheduler.dispatch({ runtimeGeneration: RUNTIME_A })).grants;
  assert.equal(grants.length, 2);
  assert.deepEqual(grants.map((entry) => entry.identity.slot), [1, 1]);
  assert.deepEqual(
    grants.map((entry) => entry.identity.projectId),
    ['shared-slot-a', 'shared-slot-b']
  );
});

test('slot is an exact fence for abort, binding, turn closure, and release', async (context) => {
  const { scheduler } = await createFixture(context);
  const claim = identity({ projectId: 'slot-fence', index: 1, slot: 1 });
  await scheduler.enqueue(claim);
  const grant = (await scheduler.dispatch({ runtimeGeneration: RUNTIME_A })).grants[0];
  const wrongAdmission = { ...grant.identity, slot: 2 };

  await assert.rejects(
    scheduler.abortUnboundReservation({
      reservationToken: grant.reservationToken,
      admissionIdentity: wrongAdmission,
      reasonCode: 'wrong_slot_must_not_abort'
    }),
    { code: 'IMAGEGEN_RESERVATION_IDENTITY_MISMATCH' }
  );
  await assert.rejects(
    scheduler.bindInvocationIdentity({
      reservationToken: grant.reservationToken,
      admissionIdentity: wrongAdmission,
      invocationIdentity: {
        threadId: 'wrong-slot-thread',
        turnId: 'wrong-slot-turn',
        itemId: 'wrong-slot-item'
      }
    }),
    { code: 'IMAGEGEN_RESERVATION_IDENTITY_MISMATCH' }
  );

  const turnBound = (await bindTurnGrant(scheduler, grant, 'slot-fence')).reservation;
  const wrongTurnBound = { ...turnBound.identity, slot: 2 };
  await assert.rejects(
    scheduler.closeTurnWithoutImage({
      reservationToken: grant.reservationToken,
      turnBoundIdentity: wrongTurnBound,
      evidence: noImageEvidence(wrongTurnBound, 'wrong-slot-close')
    }),
    { code: 'IMAGEGEN_RESERVATION_IDENTITY_MISMATCH' }
  );

  const imageBound = await scheduler.bindImageIdentity({
    reservationToken: grant.reservationToken,
    turnBoundIdentity: turnBound.identity,
    itemIdentity: { itemId: 'slot-fence-image-item' }
  });
  await assert.rejects(
    scheduler.release({
      reservationToken: grant.reservationToken,
      identity: { ...imageBound.reservation.identity, slot: 2 }
    }),
    { code: 'IMAGEGEN_RESERVATION_IDENTITY_MISMATCH' }
  );
  assert.equal((await scheduler.release({
    reservationToken: grant.reservationToken,
    identity: imageBound.reservation.identity
  })).status, 'released');
});

test('restart preserves claim slot and rejects persisted identities that omit it', async (context) => {
  const { applicationStateRoot, scheduler } = await createFixture(context);
  const claim = identity({ projectId: 'slot-restart', index: 1, slot: 4 });
  await scheduler.enqueue(claim);
  const grant = (await scheduler.dispatch({ runtimeGeneration: RUNTIME_A })).grants[0];

  assert.equal(grant.identity.slot, 4);
  assert.equal(grant.grantedSequence, 2);
  assert.notEqual(grant.identity.slot, grant.grantedSequence);
  assert.notEqual(grant.identity.slot, grant.reservationToken);

  const reopened = await openImagegenGlobalScheduler({
    applicationStateRoot,
    accountIdentityHash: ACCOUNT_A,
    initialRuntimeGeneration: RUNTIME_A,
    now: createClock(),
    createReservationToken: createTokenFactory('slot-reopened')
  });
  assert.equal((await reopened.inspect()).reservations[0].identity.slot, 4);

  const missingSlotState = JSON.parse(await readFile(scheduler.statePath, 'utf8'));
  delete missingSlotState.reservations[0].identity.slot;
  await writeFile(
    scheduler.statePath,
    `${JSON.stringify(missingSlotState, null, 2)}\n`,
    'utf8'
  );
  await assert.rejects(
    openImagegenGlobalScheduler({
      applicationStateRoot,
      accountIdentityHash: ACCOUNT_A,
      initialRuntimeGeneration: RUNTIME_A,
      now: createClock(),
      createReservationToken: createTokenFactory('slot-missing')
    }),
    { code: 'IMAGEGEN_CAPACITY_STATE_INVALID' }
  );

});

test('one project can borrow four capacity reservations in its lane when no other key is pending', async (context) => {
  const { scheduler } = await createFixture(context);
  const requests = Array.from({ length: 5 }, (_, offset) => identity({
    projectId: 'solo-project',
    index: offset + 1
  }));
  await enqueueAll(scheduler, requests);

  const first = await scheduler.dispatch({ runtimeGeneration: RUNTIME_A });

  assert.equal(first.grants.length, 4);
  assert.ok(first.grants.every((entry) => entry.identity.projectId === 'solo-project'));
  assert.equal((await scheduler.inspect()).queues[0].pending.length, 1);
  const bound = (await bindGrant(scheduler, first.grants[0])).reservation;

  const replacement = await scheduler.release({
    reservationToken: bound.reservationToken,
    identity: bound.identity
  });
  assert.equal(replacement.grants.length, 1);
  assert.equal(replacement.grants[0].identity.claimId, requests[4].claimId);
});

test('a newly pending key receives the next released capacity instead of starving behind a borrower', async (context) => {
  const { scheduler } = await createFixture(context);
  const borrowed = Array.from({ length: 5 }, (_, offset) => identity({
    projectId: 'borrower',
    index: offset + 1
  }));
  await enqueueAll(scheduler, borrowed);
  const active = await scheduler.dispatch({ runtimeGeneration: RUNTIME_A });
  const newcomer = identity({ projectId: 'newcomer', index: 1 });
  await scheduler.enqueue(newcomer);
  const bound = (await bindGrant(scheduler, active.grants[0])).reservation;

  const released = await scheduler.release({
    reservationToken: bound.reservationToken,
    identity: bound.identity
  });

  assert.equal(released.grants.length, 1);
  assert.equal(released.grants[0].identity.projectId, 'newcomer');
  assert.equal(released.grants[0].identity.claimId, newcomer.claimId);
});

test('replacement dispatch failure never rolls back an exact reservation release', async (context) => {
  let tokenCall = 0;
  const { scheduler } = await createFixture(context, {
    createReservationToken: () => {
      tokenCall += 1;
      if (tokenCall === 1) return 'close-safe-reservation-0001';
      throw new Error('injected replacement token failure');
    }
  });
  const activeClaim = identity({ projectId: 'closing-project', index: 1 });
  const waitingClaim = identity({ projectId: 'waiting-project', index: 1 });
  await scheduler.enqueue(activeClaim);
  const active = (await scheduler.dispatch({ runtimeGeneration: RUNTIME_A })).grants[0];
  await scheduler.enqueue(waitingClaim);
  const bound = (await bindGrant(scheduler, active)).reservation;

  const released = await scheduler.release({
    reservationToken: bound.reservationToken,
    identity: bound.identity
  });

  assert.equal(released.status, 'released');
  assert.equal(released.dispatchStatus, 'dispatch_failed');
  assert.equal(released.dispatchErrorCode, 'IMAGEGEN_REPLACEMENT_DISPATCH_FAILED');
  assert.deepEqual(released.grants, []);
  const state = await scheduler.inspect();
  assert.equal(state.reservations.length, 0);
  assert.equal(state.releasedReservations.length, 1);
  assert.equal(state.queues.reduce((total, entry) => total + entry.pending.length, 0), 1);
});

test('three lane caps remain 4 while effective global capacity can grow to 12', async (context) => {
  const { scheduler } = await createFixture(context, { capacity: 12 });
  const lanes = ['generation', 'gallery-revision', 'gallery-derivation'];
  await enqueueAll(scheduler, lanes.flatMap((lane) => Array.from(
    { length: 5 },
    (_, offset) => identity({ projectId: `project-${lane}`, lane, index: offset + 1 })
  )));

  const result = await scheduler.dispatch({ runtimeGeneration: RUNTIME_A });

  assert.equal(result.grants.length, 12);
  for (const lane of lanes) {
    assert.equal(result.grants.filter((entry) => entry.identity.lane === lane).length, 4);
  }
  const state = await scheduler.inspect();
  assert.equal(state.reservations.length, 12);
  assert.equal(state.queues.reduce((total, entry) => total + entry.pending.length, 0), 3);
  assert.throws(
    () => scheduler.setEffectiveTotalCapacity({
      runtimeGeneration: RUNTIME_A,
      effectiveTotalCapacity: 13
    }),
    TypeError
  );
});

test('adaptive capacity increase dispatches waiting work but never exceeds lane hard caps', async (context) => {
  const { scheduler } = await createFixture(context, { capacity: 4 });
  const lanes = ['generation', 'gallery-revision', 'gallery-derivation'];
  await enqueueAll(scheduler, lanes.flatMap((lane) => Array.from(
    { length: 4 },
    (_, offset) => identity({ projectId: `adaptive-${lane}`, lane, index: offset + 1 })
  )));
  assert.equal((await scheduler.dispatch({ runtimeGeneration: RUNTIME_A })).grants.length, 4);

  const grown = await scheduler.setEffectiveTotalCapacity({
    runtimeGeneration: RUNTIME_A,
    effectiveTotalCapacity: 12
  });

  assert.equal(grown.grants.length, 8);
  const state = await scheduler.inspect();
  assert.equal(state.reservations.length, 12);
  for (const lane of lanes) {
    assert.equal(state.reservations.filter((entry) => entry.identity.lane === lane).length, 4);
  }
});

test('default capacity remains 4 while the persisted hard lower bound is 1', async (context) => {
  assert.equal(IMAGEGEN_INITIAL_TOTAL_CAPACITY, 4);
  assert.equal(IMAGEGEN_MIN_TOTAL_CAPACITY, 1);
  const defaultFixture = await createFixture(context);
  assert.equal((await defaultFixture.scheduler.inspect()).effectiveTotalCapacity, 4);

  const minimumFixture = await createFixture(context, { capacity: 1, tokenPrefix: 'minimum' });
  await enqueueAll(minimumFixture.scheduler, [
    identity({ projectId: 'minimum-a', index: 1 }),
    identity({ projectId: 'minimum-b', index: 1 })
  ]);
  assert.equal((await minimumFixture.scheduler.dispatch({
    runtimeGeneration: RUNTIME_A
  })).grants.length, 1);
  assert.throws(
    () => minimumFixture.scheduler.setEffectiveTotalCapacity({
      runtimeGeneration: RUNTIME_A,
      effectiveTotalCapacity: 0
    }),
    TypeError
  );
});

test('four current-epoch provider successes add one capacity and return every fair grant', async (context) => {
  const clock = createManualClock();
  const { applicationStateRoot, scheduler } = await createFixture(context, {
    now: clock,
    tokenPrefix: 'success'
  });
  const claims = Array.from({ length: 10 }, (_, offset) => identity({
    projectId: `success-project-${String(offset + 1).padStart(2, '0')}`,
    lane: offset % 2 === 0 ? 'generation' : 'gallery-revision',
    index: 1
  }));
  await enqueueAll(scheduler, claims);
  const initial = (await scheduler.dispatch({ runtimeGeneration: RUNTIME_A })).grants;
  assert.equal(initial.length, 4);
  const bound = [];
  for (const grant of initial) bound.push((await bindGrant(scheduler, grant)).reservation);

  await assert.rejects(
    scheduler.settleReservation({
      reservationToken: bound[0].reservationToken,
      identity: { ...bound[0].identity, slot: bound[0].identity.slot === 1 ? 2 : 1 },
      outcome: 'provider_success'
    }),
    { code: 'IMAGEGEN_RESERVATION_IDENTITY_MISMATCH' }
  );
  assert.equal((await scheduler.inspect()).adaptiveCapacity.successStreak, 0);

  const settlements = [];
  for (const reservation of bound.slice(0, 3)) {
    settlements.push(await scheduler.settleReservation({
      reservationToken: reservation.reservationToken,
      identity: reservation.identity,
      outcome: 'provider_success'
    }));
  }
  const reopened = await openImagegenGlobalScheduler({
    applicationStateRoot,
    accountIdentityHash: ACCOUNT_A,
    initialRuntimeGeneration: RUNTIME_A,
    now: clock,
    createReservationToken: createTokenFactory('success-reopened')
  });
  assert.equal((await reopened.inspect()).adaptiveCapacity.successStreak, 3);
  settlements.push(await reopened.settleReservation({
    reservationToken: bound[3].reservationToken,
    identity: bound[3].identity,
    outcome: 'provider_success'
  }));

  assert.deepEqual(
    settlements.map((entry) => entry.feedback.status),
    ['success_recorded', 'success_recorded', 'success_recorded', 'capacity_increased']
  );
  assert.equal(settlements[3].grants.length, 2);
  const state = await reopened.inspect();
  assert.equal(state.effectiveTotalCapacity, 5);
  assert.equal(state.adaptiveCapacity.successStreak, 0);
  assert.equal(state.reservations.length, 5);
  for (const lane of ['generation', 'gallery-revision', 'gallery-derivation']) {
    assert.ok(state.reservations.filter((entry) => entry.identity.lane === lane).length <= 4);
  }

  const replay = await reopened.settleReservation({
    reservationToken: bound[3].reservationToken,
    identity: bound[3].identity,
    outcome: 'provider_success'
  });
  assert.equal(replay.status, 'already_settled');
  assert.deepEqual(replay.grants, []);
  assert.equal((await reopened.inspect()).effectiveTotalCapacity, 5);
  await assert.rejects(
    reopened.settleReservation({
      reservationToken: bound[3].reservationToken,
      identity: bound[3].identity,
      outcome: 'provider_rate_limit'
    }),
    { code: 'IMAGEGEN_RESERVATION_OUTCOME_CONFLICT' }
  );
});

test('neutral outcomes and legacy release never count as provider success', async (context) => {
  const { scheduler } = await createFixture(context, { tokenPrefix: 'neutral' });
  const claims = Array.from({ length: 5 }, (_, offset) => identity({
    projectId: `neutral-${offset + 1}`,
    index: 1
  }));
  await enqueueAll(scheduler, claims.slice(0, 4));
  const grants = (await scheduler.dispatch({ runtimeGeneration: RUNTIME_A })).grants;
  const bound = [];
  for (const grant of grants) bound.push((await bindGrant(scheduler, grant)).reservation);

  await scheduler.settleReservation({
    reservationToken: bound[0].reservationToken,
    identity: bound[0].identity,
    outcome: 'provider_success'
  });
  await scheduler.settleReservation({
    reservationToken: bound[1].reservationToken,
    identity: bound[1].identity,
    outcome: 'local_failure'
  });
  await scheduler.settleReservation({
    reservationToken: bound[2].reservationToken,
    identity: bound[2].identity,
    outcome: 'project_failure'
  });
  assert.equal((await scheduler.inspect()).adaptiveCapacity.successStreak, 0);
  const unknown = await scheduler.settleReservation({
    reservationToken: bound[3].reservationToken,
    identity: bound[3].identity,
    outcome: 'unknown_failure'
  });
  assert.equal(unknown.feedback.status, 'success_streak_reset');
  assert.equal((await scheduler.inspect()).adaptiveCapacity.successStreak, 0);
  assert.equal((await scheduler.inspect()).effectiveTotalCapacity, 4);

  await scheduler.enqueue(claims[4]);
  const legacyGrant = (await scheduler.dispatch({ runtimeGeneration: RUNTIME_A })).grants[0];
  const legacyBound = (await bindGrant(scheduler, legacyGrant)).reservation;
  assert.equal((await scheduler.release({
    reservationToken: legacyBound.reservationToken,
    identity: legacyBound.identity
  })).status, 'released');
  assert.equal((await scheduler.inspect()).adaptiveCapacity.successStreak, 0);
  await assert.rejects(
    scheduler.settleReservation({
      reservationToken: legacyBound.reservationToken,
      identity: legacyBound.identity,
      outcome: 'provider_success'
    }),
    { code: 'IMAGEGEN_RESERVATION_OUTCOME_MISSING' }
  );
  assert.throws(
    () => scheduler.settleReservation({
      reservationToken: legacyBound.reservationToken,
      identity: legacyBound.identity,
      outcome: 'rate_limit_maybe'
    }),
    TypeError
  );
});

test('rate limit halves capacity, fences old successes, and persists cooldown per account', async (context) => {
  const clock = createManualClock();
  const { applicationStateRoot, scheduler } = await createFixture(context, {
    capacity: 2,
    now: clock,
    tokenPrefix: 'throttle-a'
  });
  const accountB = await openImagegenGlobalScheduler({
    applicationStateRoot,
    accountIdentityHash: ACCOUNT_B,
    initialRuntimeGeneration: RUNTIME_A,
    now: clock,
    createReservationToken: createTokenFactory('throttle-b')
  });
  const oldClaims = [1, 2].map((index) => identity({
    projectId: `throttle-old-${index}`,
    index: 1
  }));
  await enqueueAll(scheduler, oldClaims);
  const oldGrants = (await scheduler.dispatch({ runtimeGeneration: RUNTIME_A })).grants;
  const oldBound = [];
  for (const grant of oldGrants) oldBound.push((await bindGrant(scheduler, grant)).reservation);
  const waitingClaims = [1, 2].map((index) => identity({
    projectId: `throttle-new-${index}`,
    index: 1
  }));
  await enqueueAll(scheduler, waitingClaims);

  const throttled = await scheduler.settleReservation({
    reservationToken: oldBound[0].reservationToken,
    identity: oldBound[0].identity,
    outcome: 'provider_rate_limit'
  });
  assert.equal(throttled.feedback.status, 'capacity_reduced');
  assert.equal(throttled.feedback.current.effectiveTotalCapacity, 1);
  assert.equal(throttled.feedback.current.feedbackEpoch, 1);
  assert.equal(
    Date.parse(throttled.feedback.current.cooldownUntil) - Date.parse(clock().toISOString()),
    IMAGEGEN_AIMD_COOLDOWN_MS
  );
  assert.deepEqual(throttled.grants, []);
  assert.equal((await scheduler.settleReservation({
    reservationToken: oldBound[0].reservationToken,
    identity: oldBound[0].identity,
    outcome: 'provider_rate_limit'
  })).status, 'already_settled');

  const stale = await scheduler.settleReservation({
    reservationToken: oldBound[1].reservationToken,
    identity: oldBound[1].identity,
    outcome: 'provider_success'
  });
  assert.equal(stale.feedback.status, 'stale_epoch_ignored');
  assert.equal(stale.grants.length, 1);
  const cooldownBound = (await bindGrant(scheduler, stale.grants[0])).reservation;
  const cooldown = await scheduler.settleReservation({
    reservationToken: cooldownBound.reservationToken,
    identity: cooldownBound.identity,
    outcome: 'provider_success'
  });
  assert.equal(cooldown.feedback.status, 'cooldown_ignored');
  assert.equal(cooldown.grants.length, 1);
  const afterCooldownGrant = cooldown.grants[0];

  const reopened = await openImagegenGlobalScheduler({
    applicationStateRoot,
    accountIdentityHash: ACCOUNT_A,
    initialRuntimeGeneration: RUNTIME_A,
    now: clock,
    createReservationToken: createTokenFactory('throttle-reopened')
  });
  assert.deepEqual((await reopened.inspect()).adaptiveCapacity, {
    cooldownUntil: throttled.feedback.current.cooldownUntil,
    feedbackEpoch: 1,
    successStreak: 0
  });
  assert.equal((await reopened.inspect()).effectiveTotalCapacity, 1);
  assert.equal((await accountB.inspect()).effectiveTotalCapacity, 4);
  assert.deepEqual((await accountB.inspect()).adaptiveCapacity, {
    cooldownUntil: null,
    feedbackEpoch: 0,
    successStreak: 0
  });

  const afterCooldownBound = (await bindGrant(reopened, afterCooldownGrant)).reservation;
  clock.advance(IMAGEGEN_AIMD_COOLDOWN_MS + 1);
  const recovered = await reopened.settleReservation({
    reservationToken: afterCooldownBound.reservationToken,
    identity: afterCooldownBound.identity,
    outcome: 'provider_success'
  });
  assert.equal(recovered.feedback.status, 'success_recorded');
  assert.equal(recovered.feedback.current.successStreak, 1);
  assert.equal(recovered.feedback.current.cooldownUntil, null);
  assert.equal(recovered.feedback.current.effectiveTotalCapacity, 1);
});

test('a second explicit rate limit extends cooldown and halves the already reduced capacity', async (context) => {
  const clock = createManualClock();
  const { scheduler } = await createFixture(context, {
    capacity: 4,
    now: clock,
    tokenPrefix: 'extended-throttle'
  });
  const claims = [1, 2].map((index) => identity({
    projectId: `extended-throttle-${index}`,
    index: 1
  }));
  await enqueueAll(scheduler, claims);
  const grants = (await scheduler.dispatch({ runtimeGeneration: RUNTIME_A })).grants;
  const first = (await bindGrant(scheduler, grants[0])).reservation;
  const second = (await bindGrant(scheduler, grants[1])).reservation;
  const firstThrottle = await scheduler.settleReservation({
    reservationToken: first.reservationToken,
    identity: first.identity,
    outcome: 'provider_rate_limit'
  });
  assert.equal(firstThrottle.feedback.current.effectiveTotalCapacity, 2);
  clock.advance(30_000);
  const secondThrottle = await scheduler.settleReservation({
    reservationToken: second.reservationToken,
    identity: second.identity,
    outcome: 'provider_rate_limit'
  });
  assert.equal(secondThrottle.feedback.current.effectiveTotalCapacity, 1);
  assert.equal(secondThrottle.feedback.current.feedbackEpoch, 2);
  assert.equal(
    Date.parse(secondThrottle.feedback.current.cooldownUntil)
      - Date.parse(firstThrottle.feedback.current.cooldownUntil),
    30_000
  );
});

test('exact pending withdrawal is durable, idempotent, and routes all resulting grants', async (context) => {
  const { applicationStateRoot, scheduler } = await createFixture(context, {
    tokenPrefix: 'pending-withdrawal'
  });
  const removed = identity({ projectId: 'withdraw-pending-a', index: 1 });
  const replacement = identity({ projectId: 'withdraw-pending-b', index: 1 });
  await enqueueAll(scheduler, [removed, replacement]);

  await assert.rejects(
    scheduler.withdrawPendingClaim({
      operationId: 'withdraw-wrong-pending-fence-0000',
      identity: { ...removed, nonce: `${removed.nonce}-different` }
    }),
    { code: 'IMAGEGEN_PENDING_CLAIM_IDENTITY_MISMATCH' }
  );

  const withdrawn = await scheduler.withdrawPendingClaim({
    operationId: 'withdraw-one-pending-claim-0001',
    identity: removed
  });
  assert.equal(withdrawn.status, 'withdrawn');
  assert.deepEqual(withdrawn.removedPendingClaim, removed);
  assert.equal(withdrawn.grants.length, 1);
  assert.equal(withdrawn.grants[0].identity.claimId, replacement.claimId);
  assert.equal((await scheduler.withdrawPendingClaim({
    operationId: 'withdraw-one-pending-claim-0001',
    identity: removed
  })).status, 'already_withdrawn');
  assert.deepEqual((await scheduler.withdrawPendingClaim({
    operationId: 'withdraw-one-pending-claim-0001',
    identity: removed
  })).grants, []);
  await assert.rejects(
    scheduler.withdrawPendingClaim({
      operationId: 'withdraw-active-claim-0002',
      identity: withdrawn.grants[0].identity
    }),
    { code: 'IMAGEGEN_PENDING_CLAIM_ALREADY_RESERVED' }
  );
  await assert.rejects(scheduler.enqueue(removed), { code: 'CLAIM_RESERVATION_WITHDRAWN' });
  const pendingWithdrawals = await scheduler.listPendingWithdrawals();
  assert.equal(pendingWithdrawals.length, 1);
  assert.equal(pendingWithdrawals[0].kind, 'pending_claim');
  assert.deepEqual(pendingWithdrawals[0].identities, [removed]);

  const reopened = await openImagegenGlobalScheduler({
    applicationStateRoot,
    accountIdentityHash: ACCOUNT_A,
    initialRuntimeGeneration: RUNTIME_A,
    now: createClock(),
    createReservationToken: createTokenFactory('pending-withdrawal-reopened')
  });
  assert.equal((await reopened.listPendingWithdrawals())[0].operationId,
    'withdraw-one-pending-claim-0001');
  await assert.rejects(reopened.enqueue(removed), { code: 'CLAIM_RESERVATION_WITHDRAWN' });
  await assert.rejects(
    reopened.withdrawPendingClaim({
      operationId: 'withdraw-one-pending-claim-0001',
      identity: replacement
    }),
    { code: 'WITHDRAWAL_OPERATION_CONFLICT' }
  );
});

test('pausing, cancelling and project integrity blocking only close that project admission', async (context) => {
  const { scheduler } = await createFixture(context);
  const activeA = identity({ projectId: 'project-a', index: 1 });
  const pendingA = identity({ projectId: 'project-a', index: 2 });
  const workB = [1, 2, 3].map((index) => identity({ projectId: 'project-b', index }));
  await scheduler.enqueue(activeA);
  const active = await scheduler.dispatch({ runtimeGeneration: RUNTIME_A });
  await scheduler.enqueue(pendingA);
  await enqueueAll(scheduler, workB);

  const cancelling = await scheduler.setProjectAdmission({
    operationId: 'admission-project-a-cancelling-0001',
    projectId: 'project-a',
    runtimeGeneration: RUNTIME_A,
    state: 'cancelling'
  });

  assert.equal(cancelling.removedPending, 1);
  assert.deepEqual(cancelling.removedPendingClaims, [pendingA]);
  assert.equal(Object.isFrozen(cancelling.removedPendingClaims), true);
  assert.equal(Object.isFrozen(cancelling.removedPendingClaims[0]), true);
  const retriedCancellation = await scheduler.setProjectAdmission({
    operationId: 'admission-project-a-cancelling-0001',
    projectId: 'project-a',
    runtimeGeneration: RUNTIME_A,
    state: 'cancelling'
  });
  assert.deepEqual(retriedCancellation.removedPendingClaims, [pendingA]);
  assert.equal((await scheduler.listPendingWithdrawals()).some(
    (entry) => entry.operationId === 'admission-project-a-cancelling-0001'
      && entry.identities[0].claimId === pendingA.claimId
  ), true);
  assert.equal((await scheduler.acknowledgeWithdrawal({
    operationId: 'admission-project-a-cancelling-0001'
  })).status, 'acknowledged');
  assert.equal((await scheduler.acknowledgeWithdrawal({
    operationId: 'admission-project-a-cancelling-0001'
  })).status, 'already_acknowledged');
  assert.equal(cancelling.activeReservations, 1);
  assert.equal(cancelling.grants.length, 3);
  assert.ok(cancelling.grants.every((entry) => entry.identity.projectId === 'project-b'));
  await assert.rejects(
    scheduler.enqueue(identity({ projectId: 'project-a', index: 3 })),
    (error) => error instanceof ImagegenGlobalSchedulerError
      && error.code === 'PROJECT_IMAGEGEN_ADMISSION_BLOCKED'
      && error.details.state === 'cancelling'
  );
  await scheduler.setProjectAdmission({
    operationId: 'admission-project-a-open-0002',
    projectId: 'project-a',
    runtimeGeneration: RUNTIME_A,
    state: 'open'
  });
  assert.equal((await scheduler.inspect()).queues.some((entry) => entry.pending.some(
    (pending) => pending.identity.claimId === pendingA.claimId
  )), false);
  await assert.rejects(
    scheduler.enqueue(pendingA),
    { code: 'CLAIM_RESERVATION_WITHDRAWN' }
  );
  assert.equal((await scheduler.enqueue(identity({ projectId: 'project-a', index: 3 }))).status, 'queued');
  assert.equal((await scheduler.enqueue(identity({
    projectId: 'project-c',
    lane: 'gallery-revision',
    index: 1
  }))).status, 'queued');

  const paused = await scheduler.setProjectAdmission({
    operationId: 'admission-project-c-paused-0003',
    projectId: 'project-c',
    runtimeGeneration: RUNTIME_A,
    state: 'paused'
  });
  assert.equal(paused.removedPending, 0);
  assert.equal((await scheduler.inspect()).queues.some((entry) => entry.pending.some(
    (pending) => pending.identity.projectId === 'project-c'
  )), true);
  await assert.rejects(
    scheduler.enqueue(identity({ projectId: 'project-c', index: 2 })),
    { code: 'PROJECT_IMAGEGEN_ADMISSION_BLOCKED' }
  );
  await scheduler.setProjectAdmission({
    operationId: 'admission-project-d-blocked-0004',
    projectId: 'project-d',
    runtimeGeneration: RUNTIME_A,
    state: 'project_integrity_blocked'
  });
  await assert.rejects(
    scheduler.enqueue(identity({ projectId: 'project-d', index: 1 })),
    (error) => error.code === 'PROJECT_IMAGEGEN_ADMISSION_BLOCKED'
      && error.details.state === 'project_integrity_blocked'
  );

  assert.equal((await scheduler.inspect()).reservations.some(
    (entry) => entry.reservationToken === active.grants[0].reservationToken
  ), true);
});

test('cancelling preserves exact publication authority for an already generated image', async (context) => {
  const { scheduler } = await createFixture(context, {
    tokenPrefix: 'cancel-publication'
  });
  const claim = identity({ projectId: 'project-cancel-publication', index: 1 });
  await scheduler.enqueue(claim);
  const grant = (await scheduler.dispatch({ runtimeGeneration: RUNTIME_A })).grants[0];
  const bound = (await bindGrant(scheduler, grant, 'cancel-publication')).reservation;

  await scheduler.setProjectAdmission({
    operationId: 'cancel-publication-draining',
    projectId: claim.projectId,
    runtimeGeneration: RUNTIME_A,
    state: 'cancelling'
  });
  await assert.rejects(
    scheduler.enqueue(identity({ projectId: claim.projectId, index: 2 })),
    { code: 'PROJECT_IMAGEGEN_ADMISSION_BLOCKED' }
  );

  const prepared = await scheduler.preparePublicationPermit({
    reservationToken: grant.reservationToken,
    identity: bound.identity,
    pngSha256: 'c'.repeat(64),
    receiptSha256: 'd'.repeat(64)
  });
  assert.equal(prepared.status, 'prepared');
  assert.equal((await scheduler.commitPublicationPermit({
    reservationToken: grant.reservationToken,
    identity: bound.identity,
    permitId: prepared.permit.permitId,
    outcome: 'provider_success'
  })).status, 'settled');
  const snapshot = await scheduler.inspect();
  assert.equal(snapshot.reservations.length, 0);
  assert.equal(snapshot.releasedReservations.at(-1).outcome, 'provider_success');
  assert.equal(snapshot.releasedReservations.at(-1).publicationPermit.permitId,
    prepared.permit.permitId);
});

test('a superseded generation control revision cannot overwrite newer project admission', async (context) => {
  const { scheduler } = await createFixture(context);
  const runId = `builtin-run-${'a'.repeat(32)}`;
  const pausedFence = { runId, revision: 1, desiredState: 'paused' };
  const runningFence = { runId, revision: 2, desiredState: 'running' };

  await scheduler.setProjectAdmission({
    operationId: 'generation-control-pause-revision-1',
    projectId: 'project-a',
    runtimeGeneration: RUNTIME_A,
    state: 'paused',
    generationControlFence: pausedFence
  });
  await scheduler.setProjectAdmission({
    operationId: 'generation-control-open-revision-2',
    projectId: 'project-a',
    runtimeGeneration: RUNTIME_A,
    state: 'open',
    generationControlFence: runningFence
  });

  await assert.rejects(
    scheduler.setProjectAdmission({
      operationId: 'generation-control-late-pause-revision-1',
      projectId: 'project-a',
      runtimeGeneration: RUNTIME_A,
      state: 'paused',
      generationControlFence: pausedFence
    }),
    (error) => error?.code === 'GENERATION_CONTROL_FENCE_STALE'
  );
  const snapshot = await scheduler.inspect();
  assert.deepEqual(snapshot.generationControlHeads, [{
    projectId: 'project-a',
    runId,
    revision: 2,
    desiredState: 'running',
    admissionState: 'open',
    supersededAt: null,
    updatedAt: snapshot.generationControlHeads[0].updatedAt
  }]);
  assert.equal(snapshot.projectAdmissions.some(
    (entry) => entry.projectId === 'project-a'
  ), false);
});

test('one cancellation revision can only advance and cannot bypass project integrity', async (context) => {
  const { scheduler } = await createFixture(context);
  const runId = `builtin-run-${'b'.repeat(32)}`;
  const cancellationFence = { runId, revision: 3, desiredState: 'cancelled' };
  await scheduler.setProjectAdmission({
    operationId: 'generation-control-cancelling-revision-3',
    projectId: 'project-a',
    runtimeGeneration: RUNTIME_A,
    state: 'cancelling',
    generationControlFence: cancellationFence
  });
  await scheduler.setProjectAdmission({
    operationId: 'generation-control-cancelled-revision-3',
    projectId: 'project-a',
    runtimeGeneration: RUNTIME_A,
    state: 'cancelled',
    generationControlFence: cancellationFence
  });
  assert.equal((await scheduler.setProjectAdmission({
    operationId: 'generation-control-late-cancelling-revision-3',
    projectId: 'project-a',
    runtimeGeneration: RUNTIME_A,
    state: 'cancelling',
    generationControlFence: cancellationFence
  })).status, 'cancelled');
  await scheduler.setProjectAdmission({
    operationId: 'generation-control-integrity-block',
    projectId: 'project-a',
    runtimeGeneration: RUNTIME_A,
    state: 'project_integrity_blocked'
  });
  await assert.rejects(
    scheduler.setProjectAdmission({
      operationId: 'generation-control-open-through-integrity',
      projectId: 'project-a',
      runtimeGeneration: RUNTIME_A,
      state: 'open',
      generationControlFence: {
        runId,
        revision: 4,
        desiredState: 'running'
      }
    }),
    { code: 'PROJECT_INTEGRITY_BLOCKED' }
  );
});

test('an unfenced reopen permanently supersedes an older generation cancellation', async (context) => {
  const { applicationStateRoot, scheduler } = await createFixture(context);
  const runId = `builtin-run-${'c'.repeat(32)}`;
  const cancellationFence = { runId, revision: 5, desiredState: 'cancelled' };
  await scheduler.setProjectAdmission({
    operationId: 'generation-control-cancelling-before-reopen',
    projectId: 'project-a',
    runtimeGeneration: RUNTIME_A,
    state: 'cancelling',
    generationControlFence: cancellationFence
  });
  await scheduler.setProjectAdmission({
    operationId: 'generation-control-cancelled-before-reopen',
    projectId: 'project-a',
    runtimeGeneration: RUNTIME_A,
    state: 'cancelled',
    generationControlFence: cancellationFence
  });
  await scheduler.setProjectAdmission({
    operationId: 'gallery-action-reopens-after-generation-cancel',
    projectId: 'project-a',
    runtimeGeneration: RUNTIME_A,
    state: 'open'
  });
  const galleryPending = identity({
    projectId: 'project-a',
    lane: 'gallery-revision',
    index: 1
  });
  await scheduler.enqueue(galleryPending);

  for (const [suffix, state] of [['draining', 'cancelling'], ['terminal', 'cancelled']]) {
    await assert.rejects(
      scheduler.setProjectAdmission({
        operationId: `late-generation-cancel-${suffix}`,
        projectId: 'project-a',
        runtimeGeneration: RUNTIME_A,
        state,
        generationControlFence: cancellationFence
      }),
      { code: 'GENERATION_CONTROL_FENCE_STALE' }
    );
  }
  const snapshot = await scheduler.inspect();
  assert.equal(snapshot.generationControlHeads[0].admissionState, 'open');
  assert.ok(snapshot.generationControlHeads[0].supersededAt);
  assert.equal(snapshot.queues.some((queue) => queue.pending.some(
    (entry) => entry.identity.claimId === galleryPending.claimId
  )), true);

  const reopened = await openImagegenGlobalScheduler({
    applicationStateRoot,
    accountIdentityHash: ACCOUNT_A,
    initialRuntimeGeneration: RUNTIME_A,
    now: createClock(),
    createReservationToken: createTokenFactory('reopen-control-tombstone')
  });
  await assert.rejects(
    reopened.setProjectAdmission({
      operationId: 'late-generation-cancel-after-scheduler-restart',
      projectId: 'project-a',
      runtimeGeneration: RUNTIME_A,
      state: 'cancelled',
      generationControlFence: cancellationFence
    }),
    { code: 'GENERATION_CONTROL_FENCE_STALE' }
  );
  assert.equal((await reopened.inspect()).queues.some((queue) => queue.pending.some(
    (entry) => entry.identity.claimId === galleryPending.claimId
  )), true);
});

test('duplicate claims do not duplicate capacity and release requires the full exact identity', async (context) => {
  const { scheduler } = await createFixture(context);
  const claim = identity({ projectId: 'project-a', index: 1 });
  assert.equal((await scheduler.enqueue(claim)).status, 'queued');
  assert.equal((await scheduler.enqueue(claim)).status, 'already_queued');
  const dispatched = await scheduler.dispatch({ runtimeGeneration: RUNTIME_A });
  const reservation = dispatched.grants[0];
  const duplicate = await scheduler.enqueue(claim);
  assert.equal(duplicate.status, 'already_reserved');
  assert.equal(duplicate.reservation.reservationToken, reservation.reservationToken);
  await assert.rejects(
    scheduler.enqueue({
      ...claim,
      nonce: 'different-nonce'
    }),
    { code: 'QUEUE_ITEM_ALREADY_CLAIMED' }
  );
  assert.throws(
    () => scheduler.release({
      reservationToken: reservation.reservationToken,
      identity: reservation.identity
    }),
    /must bind threadId, turnId and itemId/u
  );
  const bound = await bindGrant(scheduler, reservation);
  assert.equal(bound.status, 'bound');
  assert.deepEqual(Object.keys(bound.reservation.identity).sort(), [
    'claimId',
    'executionId',
    'fenceEpoch',
    'itemId',
    'lane',
    'nonce',
    'projectId',
    'projectRootIdentity',
    'runtimeGeneration',
    'slot',
    'threadId',
    'turnId'
  ]);
  assert.equal((await bindGrant(scheduler, reservation)).status, 'already_bound');
  await assert.rejects(
    scheduler.bindInvocationIdentity({
      reservationToken: reservation.reservationToken,
      admissionIdentity: reservation.identity,
      invocationIdentity: {
        threadId: 'different-thread',
        turnId: 'different-turn',
        itemId: 'different-item'
      }
    }),
    { code: 'IMAGEGEN_INVOCATION_IDENTITY_ALREADY_BOUND' }
  );
  const boundReservation = bound.reservation;
  await assert.rejects(
    scheduler.abortUnboundReservation({
      reservationToken: boundReservation.reservationToken,
      admissionIdentity: reservation.identity,
      reasonCode: 'must_not_abort_bound_invocation'
    }),
    { code: 'IMAGEGEN_INVOCATION_IDENTITY_ALREADY_BOUND' }
  );

  await assert.rejects(
    scheduler.release({
      reservationToken: boundReservation.reservationToken,
      identity: { ...boundReservation.identity, projectRootIdentity: 'wrong-root' }
    }),
    { code: 'IMAGEGEN_RESERVATION_IDENTITY_MISMATCH' }
  );
  assert.equal((await scheduler.inspect()).reservations.length, 1);

  const released = await scheduler.release({
    reservationToken: boundReservation.reservationToken,
    identity: boundReservation.identity
  });
  assert.equal(released.status, 'released');
  const repeated = await scheduler.release({
    reservationToken: boundReservation.reservationToken,
    identity: boundReservation.identity
  });
  assert.equal(repeated.status, 'already_released');
  await assert.rejects(scheduler.enqueue(claim), { code: 'CLAIM_RESERVATION_RETIRED' });
});

test('account identity hashes use independent state files and persist reservations across reopen', async (context) => {
  const applicationStateRoot = await mkdtemp(path.join(os.tmpdir(), 'ka-imagegen-accounts-'));
  context.after(() => rm(applicationStateRoot, { recursive: true, force: true }));
  const schedulerA = await openImagegenGlobalScheduler({
    applicationStateRoot,
    accountIdentityHash: ACCOUNT_A,
    initialRuntimeGeneration: RUNTIME_A,
    now: createClock(),
    createReservationToken: createTokenFactory('account-a')
  });
  const schedulerB = await openImagegenGlobalScheduler({
    applicationStateRoot,
    accountIdentityHash: ACCOUNT_B,
    initialRuntimeGeneration: RUNTIME_B,
    now: createClock(),
    createReservationToken: createTokenFactory('account-b')
  });
  await schedulerA.enqueue(identity({ projectId: 'same-project', index: 1 }));
  await schedulerB.enqueue(identity({
    projectId: 'same-project',
    index: 1,
    runtimeGeneration: RUNTIME_B
  }));
  const [grantA, grantB] = await Promise.all([
    schedulerA.dispatch({ runtimeGeneration: RUNTIME_A }),
    schedulerB.dispatch({ runtimeGeneration: RUNTIME_B })
  ]);

  assert.equal(grantA.grants.length, 1);
  assert.equal(grantB.grants.length, 1);
  assert.notEqual(schedulerA.statePath, schedulerB.statePath);
  assert.match(schedulerA.statePath, new RegExp(`${ACCOUNT_A}\\.v1\\.json$`, 'u'));
  assert.match(schedulerB.statePath, new RegExp(`${ACCOUNT_B}\\.v1\\.json$`, 'u'));

  const reopenedA = await openImagegenGlobalScheduler({
    applicationStateRoot,
    accountIdentityHash: ACCOUNT_A,
    initialRuntimeGeneration: RUNTIME_A,
    now: createClock(),
    createReservationToken: createTokenFactory('reopened-a')
  });
  assert.equal((await reopenedA.inspect()).reservations.length, 1);
  assert.equal((await schedulerB.inspect()).reservations.length, 1);
});

test('runtime switch drains old reservations, drops old pending claims and atomically resumes only on the new generation', async (context) => {
  const { applicationStateRoot, scheduler } = await createFixture(context);
  const activeIdentity = identity({ projectId: 'project-a', index: 1 });
  const pendingIdentity = identity({ projectId: 'project-a', index: 2 });
  await scheduler.enqueue(activeIdentity);
  const active = (await scheduler.dispatch({ runtimeGeneration: RUNTIME_A })).grants[0];
  const boundActive = (await bindGrant(scheduler, active)).reservation;
  await scheduler.enqueue(pendingIdentity);

  const switching = await scheduler.switchRuntimeGeneration({
    operationId: 'runtime-switch-a-to-b-0001',
    expectedRuntimeGeneration: RUNTIME_A,
    nextRuntimeGeneration: RUNTIME_B
  });

  assert.equal(switching.status, 'waiting');
  assert.equal(switching.activeReservations, 1);
  assert.equal(switching.droppedPending, 1);
  assert.deepEqual(switching.droppedPendingClaims, [pendingIdentity]);
  assert.equal(Object.isFrozen(switching.droppedPendingClaims), true);
  assert.equal(Object.isFrozen(switching.droppedPendingClaims[0]), true);
  assert.equal((await scheduler.setProjectAdmission({
    operationId: 'admission-runtime-drain-cancel-0005',
    projectId: 'project-a',
    runtimeGeneration: RUNTIME_A,
    state: 'cancelling'
  })).status, 'cancelling');
  await assert.rejects(
    scheduler.setProjectAdmission({
      operationId: 'admission-runtime-drain-open-0006',
      projectId: 'project-a',
      runtimeGeneration: RUNTIME_A,
      state: 'open'
    }),
    { code: 'RUNTIME_GENERATION_SWITCH_PENDING' }
  );
  await assert.rejects(
    scheduler.dispatch({ runtimeGeneration: RUNTIME_A }),
    { code: 'RUNTIME_GENERATION_SWITCH_PENDING' }
  );
  await assert.rejects(
    scheduler.enqueue(identity({ projectId: 'project-b', index: 1 })),
    { code: 'RUNTIME_GENERATION_SWITCH_PENDING' }
  );
  await assert.rejects(
    scheduler.enqueue(identity({
      projectId: 'project-b',
      index: 1,
      runtimeGeneration: RUNTIME_B
    })),
    { code: 'RUNTIME_GENERATION_MISMATCH' }
  );

  const reopened = await openImagegenGlobalScheduler({
    applicationStateRoot,
    accountIdentityHash: ACCOUNT_A,
    initialRuntimeGeneration: RUNTIME_A,
    now: createClock(),
    createReservationToken: createTokenFactory('after-restart')
  });
  const replayedSwitch = await reopened.switchRuntimeGeneration({
    operationId: 'runtime-switch-a-to-b-0001',
    expectedRuntimeGeneration: RUNTIME_A,
    nextRuntimeGeneration: RUNTIME_B
  });
  assert.equal(replayedSwitch.status, 'waiting');
  assert.deepEqual(replayedSwitch.droppedPendingClaims, [pendingIdentity]);
  const drained = await reopened.release({
    reservationToken: boundActive.reservationToken,
    identity: boundActive.identity
  });
  assert.deepEqual(drained.runtimeSwitch, {
    status: 'completed',
    previousRuntimeGeneration: RUNTIME_A,
    runtimeGeneration: RUNTIME_B
  });
  assert.equal(drained.grants.length, 0);
  assert.equal((await reopened.inspect()).runtimeGeneration, RUNTIME_B);
  assert.equal((await reopened.inspect()).pendingRuntimeGeneration, null);
  const completedReplay = await reopened.switchRuntimeGeneration({
    operationId: 'runtime-switch-a-to-b-0001',
    expectedRuntimeGeneration: RUNTIME_A,
    nextRuntimeGeneration: RUNTIME_B
  });
  assert.equal(completedReplay.status, 'already_switched');
  assert.deepEqual(completedReplay.droppedPendingClaims, [pendingIdentity]);
  assert.equal((await reopened.release({
    reservationToken: boundActive.reservationToken,
    identity: boundActive.identity
  })).status, 'already_released');

  const nextIdentity = identity({
    projectId: 'project-b',
    index: 1,
    runtimeGeneration: RUNTIME_B
  });
  await reopened.enqueue(nextIdentity);
  assert.equal((await reopened.dispatch({ runtimeGeneration: RUNTIME_B })).grants.length, 1);
});

test('a definitively unstarted reservation aborts idempotently and cannot strand a runtime switch', async (context) => {
  const { applicationStateRoot, scheduler } = await createFixture(context);
  const claim = identity({ projectId: 'pre-turn-project', index: 1 });
  await scheduler.enqueue(claim);
  const reservation = (await scheduler.dispatch({ runtimeGeneration: RUNTIME_A })).grants[0];
  assert.equal((await scheduler.switchRuntimeGeneration({
    operationId: 'runtime-switch-unbound-a-to-b-0003',
    expectedRuntimeGeneration: RUNTIME_A,
    nextRuntimeGeneration: RUNTIME_B
  })).status, 'waiting');

  const aborted = await scheduler.abortUnboundReservation({
    reservationToken: reservation.reservationToken,
    admissionIdentity: reservation.identity,
    reasonCode: 'turn_start_definitively_failed'
  });

  assert.equal(aborted.status, 'aborted');
  assert.deepEqual(aborted.runtimeSwitch, {
    status: 'completed',
    previousRuntimeGeneration: RUNTIME_A,
    runtimeGeneration: RUNTIME_B
  });
  assert.equal((await scheduler.abortUnboundReservation({
    reservationToken: reservation.reservationToken,
    admissionIdentity: reservation.identity,
    reasonCode: 'turn_start_definitively_failed'
  })).status, 'already_aborted');
  await assert.rejects(
    scheduler.enqueue({ ...claim, runtimeGeneration: RUNTIME_B }),
    { code: 'CLAIM_RESERVATION_RETIRED' }
  );
  await assert.rejects(
    scheduler.release({
      reservationToken: reservation.reservationToken,
      identity: {
        ...reservation.identity,
        threadId: 'fabricated-thread',
        turnId: 'fabricated-turn',
        itemId: 'fabricated-item'
      }
    }),
    { code: 'IMAGEGEN_RESERVATION_ABORTED' }
  );

  const reopened = await openImagegenGlobalScheduler({
    applicationStateRoot,
    accountIdentityHash: ACCOUNT_A,
    initialRuntimeGeneration: RUNTIME_B,
    now: createClock(),
    createReservationToken: () => reservation.reservationToken
  });
  await reopened.enqueue(identity({
    projectId: 'fresh-project',
    index: 1,
    runtimeGeneration: RUNTIME_B
  }));
  await assert.rejects(
    reopened.dispatch({ runtimeGeneration: RUNTIME_B }),
    { code: 'IMAGEGEN_RESERVATION_TOKEN_INVALID' }
  );
  assert.equal((await reopened.inspect()).reservations.length, 0);
});

test('invocation identity advances admission to turn to image without fabricating an item', async (context) => {
  const { applicationStateRoot, scheduler } = await createFixture(context);
  const claim = identity({ projectId: 'phase-project', index: 1 });
  await assert.rejects(
    scheduler.enqueue({ ...claim, threadId: 'partial-thread' }),
    /advance monotonically/u
  );
  await scheduler.enqueue(claim);
  const grant = (await scheduler.dispatch({ runtimeGeneration: RUNTIME_A })).grants[0];
  const turnBound = await bindTurnGrant(scheduler, grant, 'phase-1');

  assert.equal(turnBound.status, 'turn_bound');
  assert.equal(turnBound.reservation.identity.threadId, 'thread-phase-1');
  assert.equal(turnBound.reservation.identity.turnId, 'turn-phase-1');
  assert.equal(turnBound.reservation.identity.itemId, null);
  assert.equal((await scheduler.inspect()).reservations[0].identity.itemId, null);

  const reopened = await openImagegenGlobalScheduler({
    applicationStateRoot,
    accountIdentityHash: ACCOUNT_A,
    initialRuntimeGeneration: RUNTIME_A,
    now: createClock(),
    createReservationToken: createTokenFactory('phase-reopened')
  });
  assert.equal((await bindTurnGrant(reopened, grant, 'phase-1')).status, 'already_turn_bound');
  await assert.rejects(
    reopened.abortUnboundReservation({
      reservationToken: grant.reservationToken,
      admissionIdentity: grant.identity,
      reasonCode: 'must_not_abort_started_turn'
    }),
    { code: 'IMAGEGEN_INVOCATION_IDENTITY_ALREADY_BOUND' }
  );
  assert.throws(
    () => reopened.release({
      reservationToken: grant.reservationToken,
      identity: turnBound.reservation.identity
    }),
    /must bind threadId, turnId and itemId/u
  );
  await assert.rejects(
    reopened.release({
      reservationToken: grant.reservationToken,
      identity: { ...turnBound.reservation.identity, itemId: 'fabricated-release-item' }
    }),
    { code: 'IMAGEGEN_RESERVATION_IDENTITY_MISMATCH' }
  );

  const imageBound = await reopened.bindImageIdentity({
    reservationToken: grant.reservationToken,
    turnBoundIdentity: turnBound.reservation.identity,
    itemIdentity: { itemId: 'actual-image-item-phase-1' }
  });
  assert.equal(imageBound.status, 'image_bound');
  assert.equal(imageBound.reservation.identity.itemId, 'actual-image-item-phase-1');
  assert.notEqual(imageBound.reservation.identity.itemId, imageBound.reservation.identity.turnId);
  assert.equal((await reopened.bindImageIdentity({
    reservationToken: grant.reservationToken,
    turnBoundIdentity: turnBound.reservation.identity,
    itemIdentity: { itemId: 'actual-image-item-phase-1' }
  })).status, 'already_image_bound');
  await assert.rejects(
    reopened.bindImageIdentity({
      reservationToken: grant.reservationToken,
      turnBoundIdentity: turnBound.reservation.identity,
      itemIdentity: { itemId: 'different-image-item' }
    }),
    { code: 'IMAGEGEN_INVOCATION_IDENTITY_ALREADY_BOUND' }
  );
  assert.equal((await reopened.release({
    reservationToken: grant.reservationToken,
    identity: imageBound.reservation.identity
  })).status, 'released');
});

test('turn identity is exclusive and each closure path enforces its exact identity phase', async (context) => {
  const { scheduler } = await createFixture(context);
  const claims = [1, 2, 3].map((index) => identity({ projectId: 'phase-fences', index }));
  await enqueueAll(scheduler, claims);
  const grants = (await scheduler.dispatch({ runtimeGeneration: RUNTIME_A })).grants;
  const sharedTurn = { threadId: 'shared-thread', turnId: 'shared-turn' };
  const firstTurn = await scheduler.bindTurnIdentity({
    reservationToken: grants[0].reservationToken,
    admissionIdentity: grants[0].identity,
    turnIdentity: sharedTurn
  });
  await assert.rejects(
    scheduler.bindTurnIdentity({
      reservationToken: grants[1].reservationToken,
      admissionIdentity: grants[1].identity,
      turnIdentity: sharedTurn
    }),
    { code: 'IMAGEGEN_TURN_IDENTITY_CONFLICT' }
  );
  await assert.rejects(
    scheduler.abortUnboundReservation({
      reservationToken: grants[0].reservationToken,
      admissionIdentity: grants[0].identity,
      reasonCode: 'turn_is_not_unstarted'
    }),
    { code: 'IMAGEGEN_INVOCATION_IDENTITY_ALREADY_BOUND' }
  );

  const fabricatedTurnBound = {
    ...grants[2].identity,
    threadId: 'not-yet-bound-thread',
    turnId: 'not-yet-bound-turn',
    itemId: null
  };
  await assert.rejects(
    scheduler.closeTurnWithoutImage({
      reservationToken: grants[2].reservationToken,
      turnBoundIdentity: fabricatedTurnBound,
      evidence: noImageEvidence(fabricatedTurnBound, 'unstarted')
    }),
    { code: 'IMAGEGEN_TURN_IDENTITY_NOT_BOUND' }
  );

  const imageBound = await scheduler.bindImageIdentity({
    reservationToken: grants[0].reservationToken,
    turnBoundIdentity: firstTurn.reservation.identity,
    itemIdentity: { itemId: 'observed-image-item' }
  });
  await assert.rejects(
    scheduler.closeTurnWithoutImage({
      reservationToken: grants[0].reservationToken,
      turnBoundIdentity: firstTurn.reservation.identity,
      evidence: noImageEvidence(firstTurn.reservation.identity, 'image-observed')
    }),
    { code: 'IMAGEGEN_IMAGE_IDENTITY_ALREADY_BOUND' }
  );
  assert.equal((await scheduler.release({
    reservationToken: grants[0].reservationToken,
    identity: imageBound.reservation.identity
  })).status, 'released');
});

test('strict no-image evidence closes a turn durably and replays only with the same evidence', async (context) => {
  const { applicationStateRoot, scheduler } = await createFixture(context);
  const claim = identity({ projectId: 'no-image-project', index: 1 });
  await scheduler.enqueue(claim);
  const grant = (await scheduler.dispatch({ runtimeGeneration: RUNTIME_A })).grants[0];
  const turnBound = (await bindTurnGrant(scheduler, grant, 'no-image-1')).reservation;
  const evidence = noImageEvidence(turnBound.identity, 'no-image-1');

  assert.throws(
    () => scheduler.closeTurnWithoutImage({
      reservationToken: grant.reservationToken,
      turnBoundIdentity: turnBound.identity,
      evidence: { ...evidence, imageItemObserved: true }
    }),
    /imageItemObserved=false/u
  );
  assert.throws(
    () => createTurnWithoutImageEvidence({
      evidenceId: 'evidence-non-terminal',
      source: 'app_server_turn_read',
      runtimeGeneration: RUNTIME_A,
      threadId: turnBound.identity.threadId,
      turnId: turnBound.identity.turnId,
      terminalStatus: 'running',
      verifiedAt: '2026-08-28T00:01:00.000Z'
    }),
    /terminal turn status/u
  );
  const wrongTurnEvidence = createTurnWithoutImageEvidence({
    evidenceId: 'evidence-wrong-turn',
    source: 'app_server_reconciliation',
    runtimeGeneration: RUNTIME_A,
    threadId: turnBound.identity.threadId,
    turnId: 'different-turn',
    terminalStatus: 'failed',
    verifiedAt: '2026-08-28T00:01:01.000Z'
  });
  assert.throws(
    () => scheduler.closeTurnWithoutImage({
      reservationToken: grant.reservationToken,
      turnBoundIdentity: turnBound.identity,
      evidence: wrongTurnEvidence
    }),
    /does not match the turn-bound identity/u
  );

  const closed = await scheduler.closeTurnWithoutImage({
    reservationToken: grant.reservationToken,
    turnBoundIdentity: turnBound.identity,
    evidence
  });
  assert.equal(closed.status, 'closed_without_image');
  assert.equal(closed.closure.closureType, 'turn_terminated_without_image');
  assert.deepEqual(closed.closure.evidence, evidence);
  const state = await scheduler.inspect();
  assert.equal(state.reservations.length, 0);
  assert.equal(state.turnClosedReservations.length, 1);
  assert.equal(state.turnClosedReservations[0].identity.itemId, null);

  const reopened = await openImagegenGlobalScheduler({
    applicationStateRoot,
    accountIdentityHash: ACCOUNT_A,
    initialRuntimeGeneration: RUNTIME_A,
    now: createClock(),
    createReservationToken: () => grant.reservationToken
  });
  assert.equal((await reopened.closeTurnWithoutImage({
    reservationToken: grant.reservationToken,
    turnBoundIdentity: turnBound.identity,
    evidence
  })).status, 'already_closed_without_image');
  const differentEvidence = createTurnWithoutImageEvidence({
    evidenceId: 'evidence-no-image-replay-conflict',
    source: 'app_server_turn_read',
    runtimeGeneration: RUNTIME_A,
    threadId: turnBound.identity.threadId,
    turnId: turnBound.identity.turnId,
    terminalStatus: 'completed',
    verifiedAt: '2026-08-28T00:01:02.000Z'
  });
  await assert.rejects(
    reopened.closeTurnWithoutImage({
      reservationToken: grant.reservationToken,
      turnBoundIdentity: turnBound.identity,
      evidence: differentEvidence
    }),
    { code: 'IMAGEGEN_TURN_CLOSURE_CONFLICT' }
  );
  await assert.rejects(
    reopened.abortUnboundReservation({
      reservationToken: grant.reservationToken,
      admissionIdentity: grant.identity,
      reasonCode: 'late_unstarted_abort'
    }),
    { code: 'IMAGEGEN_TURN_ALREADY_CLOSED_WITHOUT_IMAGE' }
  );
  await assert.rejects(
    reopened.release({
      reservationToken: grant.reservationToken,
      identity: { ...turnBound.identity, itemId: 'fabricated-late-item' }
    }),
    { code: 'IMAGEGEN_TURN_ALREADY_CLOSED_WITHOUT_IMAGE' }
  );
  await assert.rejects(reopened.enqueue(claim), { code: 'CLAIM_RESERVATION_RETIRED' });
  await reopened.enqueue(identity({ projectId: 'fresh-after-close', index: 1 }));
  await assert.rejects(
    reopened.dispatch({ runtimeGeneration: RUNTIME_A }),
    { code: 'IMAGEGEN_RESERVATION_TOKEN_INVALID' }
  );
});

test('replacement dispatch failure cannot roll back a durable turn-without-image closure', async (context) => {
  let tokenCall = 0;
  const { scheduler } = await createFixture(context, {
    createReservationToken: () => {
      tokenCall += 1;
      if (tokenCall === 1) return 'turn-close-safe-reservation-0001';
      throw new Error('injected replacement token failure');
    }
  });
  const activeClaim = identity({ projectId: 'turn-close-active', index: 1 });
  const waitingClaim = identity({ projectId: 'turn-close-waiting', index: 1 });
  await scheduler.enqueue(activeClaim);
  const grant = (await scheduler.dispatch({ runtimeGeneration: RUNTIME_A })).grants[0];
  const turnBound = (await bindTurnGrant(scheduler, grant, 'close-safe')).reservation;
  await scheduler.enqueue(waitingClaim);

  const closed = await scheduler.closeTurnWithoutImage({
    reservationToken: grant.reservationToken,
    turnBoundIdentity: turnBound.identity,
    evidence: noImageEvidence(turnBound.identity, 'close-safe')
  });

  assert.equal(closed.status, 'closed_without_image');
  assert.equal(closed.dispatchStatus, 'dispatch_failed');
  assert.equal(closed.dispatchErrorCode, 'IMAGEGEN_REPLACEMENT_DISPATCH_FAILED');
  const state = await scheduler.inspect();
  assert.equal(state.reservations.length, 0);
  assert.equal(state.turnClosedReservations.length, 1);
  assert.equal(state.queues.reduce((total, entry) => total + entry.pending.length, 0), 1);
});

test('turn-without-image closure survives restart and completes a draining runtime switch', async (context) => {
  const { applicationStateRoot, scheduler } = await createFixture(context);
  const claim = identity({ projectId: 'turn-drain-project', index: 1 });
  await scheduler.enqueue(claim);
  const grant = (await scheduler.dispatch({ runtimeGeneration: RUNTIME_A })).grants[0];
  const turnBound = (await bindTurnGrant(scheduler, grant, 'turn-drain-1')).reservation;
  const evidence = noImageEvidence(turnBound.identity, 'turn-drain-1');
  assert.equal((await scheduler.switchRuntimeGeneration({
    operationId: 'runtime-switch-turn-close-a-to-b',
    expectedRuntimeGeneration: RUNTIME_A,
    nextRuntimeGeneration: RUNTIME_B
  })).status, 'waiting');

  const reopened = await openImagegenGlobalScheduler({
    applicationStateRoot,
    accountIdentityHash: ACCOUNT_A,
    initialRuntimeGeneration: RUNTIME_A,
    now: createClock(),
    createReservationToken: createTokenFactory('after-turn-drain')
  });
  const closed = await reopened.closeTurnWithoutImage({
    reservationToken: grant.reservationToken,
    turnBoundIdentity: turnBound.identity,
    evidence
  });
  assert.deepEqual(closed.runtimeSwitch, {
    status: 'completed',
    previousRuntimeGeneration: RUNTIME_A,
    runtimeGeneration: RUNTIME_B
  });
  assert.equal((await reopened.inspect()).runtimeGeneration, RUNTIME_B);
  assert.equal((await reopened.inspect()).pendingRuntimeGeneration, null);
  assert.equal((await reopened.closeTurnWithoutImage({
    reservationToken: grant.reservationToken,
    turnBoundIdentity: turnBound.identity,
    evidence
  })).status, 'already_closed_without_image');
});

test('strict v1 migration upgrades active and released reservation feedback fields', async (context) => {
  const { applicationStateRoot, scheduler } = await createFixture(context, {
    tokenPrefix: 'v1-active'
  });
  const claims = [1, 2].map((index) => identity({ projectId: 'v1-active', index }));
  await enqueueAll(scheduler, claims);
  const grants = (await scheduler.dispatch({ runtimeGeneration: RUNTIME_A })).grants;
  const released = (await bindGrant(scheduler, grants[0], 'v1-released')).reservation;
  await bindGrant(scheduler, grants[1], 'v1-still-active');
  await scheduler.release({
    reservationToken: released.reservationToken,
    identity: released.identity
  });

  const legacy = JSON.parse(await readFile(scheduler.statePath, 'utf8'));
  legacy.version = 1;
  delete legacy.adaptiveCapacity;
  delete legacy.generationControlHeads;
  for (const reservation of legacy.reservations) {
    delete reservation.feedbackEpoch;
    delete reservation.publicationPermit;
  }
  for (const terminal of legacy.releasedReservations) {
    delete terminal.feedbackEpoch;
    delete terminal.outcome;
    delete terminal.publicationAcknowledgedAt;
    delete terminal.publicationPermit;
    delete terminal.quarantineAuthoritySha256;
  }
  await writeFile(scheduler.statePath, `${JSON.stringify(legacy, null, 2)}\n`, 'utf8');

  const reopened = await openImagegenGlobalScheduler({
    applicationStateRoot,
    accountIdentityHash: ACCOUNT_A,
    initialRuntimeGeneration: RUNTIME_A,
    now: createClock(),
    createReservationToken: createTokenFactory('v1-active-reopened')
  });
  const migrated = await reopened.inspect();
  assert.equal(migrated.version, 4);
  assert.deepEqual(migrated.adaptiveCapacity, {
    cooldownUntil: null,
    feedbackEpoch: 0,
    successStreak: 0
  });
  assert.equal(migrated.reservations[0].feedbackEpoch, 0);
  assert.equal(migrated.reservations[0].publicationPermit, null);
  assert.equal(migrated.releasedReservations[0].feedbackEpoch, 0);
  assert.equal(migrated.releasedReservations[0].outcome, null);
  assert.equal(migrated.releasedReservations[0].publicationAcknowledgedAt, null);
  assert.equal(migrated.releasedReservations[0].publicationPermit, null);
  assert.equal(migrated.releasedReservations[0].quarantineAuthoritySha256, null);
  assert.equal(JSON.parse(await readFile(reopened.statePath, 'utf8')).version, 4);

  const invalidV1 = await createFixture(context, { capacity: 1, tokenPrefix: 'invalid-v1' });
  const invalidState = JSON.parse(await readFile(invalidV1.scheduler.statePath, 'utf8'));
  invalidState.version = 1;
  delete invalidState.adaptiveCapacity;
  await writeFile(
    invalidV1.scheduler.statePath,
    `${JSON.stringify(invalidState, null, 2)}\n`,
    'utf8'
  );
  await assert.rejects(
    openImagegenGlobalScheduler({
      applicationStateRoot: invalidV1.applicationStateRoot,
      accountIdentityHash: ACCOUNT_A,
      initialRuntimeGeneration: RUNTIME_A
    }),
    { code: 'IMAGEGEN_CAPACITY_STATE_INVALID' }
  );

  const mixedV1 = await createFixture(context, { tokenPrefix: 'mixed-v1' });
  const mixedState = JSON.parse(await readFile(mixedV1.scheduler.statePath, 'utf8'));
  mixedState.version = 1;
  delete mixedState.adaptiveCapacity;
  delete mixedState.generationControlHeads;
  mixedState.withdrawalJournal.push({
    operationId: 'v2-kind-inside-v1-envelope',
    kind: 'pending_claim',
    projectId: 'mixed-v1-project',
    runtimeGeneration: RUNTIME_A,
    previousState: 'pending',
    nextState: 'withdrawn',
    createdAt: '2026-08-28T00:00:00.000Z',
    acknowledgedAt: null,
    identities: [identity({ projectId: 'mixed-v1-project', index: 1 })]
  });
  await writeFile(
    mixedV1.scheduler.statePath,
    `${JSON.stringify(mixedState, null, 2)}\n`,
    'utf8'
  );
  await assert.rejects(
    openImagegenGlobalScheduler({
      applicationStateRoot: mixedV1.applicationStateRoot,
      accountIdentityHash: ACCOUNT_A,
      initialRuntimeGeneration: RUNTIME_A
    }),
    { code: 'IMAGEGEN_CAPACITY_STATE_INVALID' }
  );
});

test('legacy exact v1 state migrates AIMD defaults and an empty turn-closure journal', async (context) => {
  const legacyFixture = await createFixture(context, { tokenPrefix: 'legacy' });
  const legacyState = JSON.parse(await readFile(legacyFixture.scheduler.statePath, 'utf8'));
  legacyState.version = 1;
  delete legacyState.adaptiveCapacity;
  delete legacyState.generationControlHeads;
  delete legacyState.turnClosedReservations;
  await writeFile(
    legacyFixture.scheduler.statePath,
    `${JSON.stringify(legacyState, null, 2)}\n`,
    'utf8'
  );
  const legacyReopened = await openImagegenGlobalScheduler({
    applicationStateRoot: legacyFixture.applicationStateRoot,
    accountIdentityHash: ACCOUNT_A,
    initialRuntimeGeneration: RUNTIME_A,
    now: createClock(),
    createReservationToken: createTokenFactory('legacy-reopened')
  });
  const migrated = await legacyReopened.inspect();
  assert.equal(migrated.version, 4);
  assert.deepEqual(migrated.adaptiveCapacity, {
    cooldownUntil: null,
    feedbackEpoch: 0,
    successStreak: 0
  });
  assert.deepEqual(migrated.turnClosedReservations, []);
  assert.equal(JSON.parse(await readFile(legacyReopened.statePath, 'utf8')).version, 4);
  await legacyReopened.setEffectiveTotalCapacity({
    runtimeGeneration: RUNTIME_A,
    effectiveTotalCapacity: 5
  });
  assert.deepEqual(
    JSON.parse(await readFile(legacyReopened.statePath, 'utf8')).turnClosedReservations,
    []
  );
});

test('pre-control v2 state migrates an empty durable generation control head list', async (context) => {
  const fixture = await createFixture(context, { tokenPrefix: 'pre-control-v2' });
  const state = JSON.parse(await readFile(fixture.scheduler.statePath, 'utf8'));
  delete state.generationControlHeads;
  await writeFile(
    fixture.scheduler.statePath,
    `${JSON.stringify(state, null, 2)}\n`,
    'utf8'
  );

  const reopened = await openImagegenGlobalScheduler({
    applicationStateRoot: fixture.applicationStateRoot,
    accountIdentityHash: ACCOUNT_A,
    initialRuntimeGeneration: RUNTIME_A,
    now: createClock(),
    createReservationToken: createTokenFactory('pre-control-v2-reopened')
  });
  assert.deepEqual((await reopened.inspect()).generationControlHeads, []);
  assert.deepEqual(
    JSON.parse(await readFile(reopened.statePath, 'utf8')).generationControlHeads,
    []
  );
});

test('tampered no-image evidence fails closed without replacing account state', async (context) => {
  const tamperFixture = await createFixture(context, { tokenPrefix: 'tamper' });
  const tamperClaim = identity({ projectId: 'tamper-project', index: 1 });
  await tamperFixture.scheduler.enqueue(tamperClaim);
  const tamperGrant = (await tamperFixture.scheduler.dispatch({
    runtimeGeneration: RUNTIME_A
  })).grants[0];
  const tamperTurn = (await bindTurnGrant(
    tamperFixture.scheduler,
    tamperGrant,
    'tamper-1'
  )).reservation;
  await tamperFixture.scheduler.closeTurnWithoutImage({
    reservationToken: tamperGrant.reservationToken,
    turnBoundIdentity: tamperTurn.identity,
    evidence: noImageEvidence(tamperTurn.identity, 'tamper-1')
  });
  const tamperedState = JSON.parse(await readFile(tamperFixture.scheduler.statePath, 'utf8'));
  tamperedState.turnClosedReservations[0].evidence.terminalStatus = 'failed';
  await writeFile(
    tamperFixture.scheduler.statePath,
    `${JSON.stringify(tamperedState, null, 2)}\n`,
    'utf8'
  );
  await assert.rejects(
    openImagegenGlobalScheduler({
      applicationStateRoot: tamperFixture.applicationStateRoot,
      accountIdentityHash: ACCOUNT_A,
      initialRuntimeGeneration: RUNTIME_A,
      now: createClock(),
      createReservationToken: createTokenFactory('tampered-reopen')
    }),
    { code: 'IMAGEGEN_CAPACITY_STATE_INVALID' }
  );
  assert.deepEqual(
    JSON.parse(await readFile(tamperFixture.scheduler.statePath, 'utf8')),
    tamperedState
  );
});

test('explicit bounded compaction removes only confirmed old terminal and acknowledged recovery history', async (context) => {
  const clock = createManualClock();
  const { applicationStateRoot, scheduler } = await createFixture(context, {
    now: clock,
    tokenPrefix: 'compaction'
  });
  const claims = [
    identity({ projectId: 'compact-released', index: 1 }),
    identity({ projectId: 'compact-aborted', index: 1 }),
    identity({ projectId: 'compact-closed', index: 1 })
  ];
  await enqueueAll(scheduler, claims);
  const grants = (await scheduler.dispatch({ runtimeGeneration: RUNTIME_A })).grants;
  const released = (await bindGrant(scheduler, grants[0], 'compact-release')).reservation;
  await scheduler.settleReservation({
    reservationToken: released.reservationToken,
    identity: released.identity,
    outcome: 'provider_success'
  });
  await scheduler.abortUnboundReservation({
    reservationToken: grants[1].reservationToken,
    admissionIdentity: grants[1].identity,
    reasonCode: 'confirmed_unstarted_abort'
  });
  const closedTurn = (await bindTurnGrant(scheduler, grants[2], 'compact-close')).reservation;
  await scheduler.closeTurnWithoutImage({
    reservationToken: grants[2].reservationToken,
    turnBoundIdentity: closedTurn.identity,
    evidence: noImageEvidence(closedTurn.identity, 'compact-close')
  });
  const withdrawnClaim = identity({ projectId: 'compact-withdrawn', index: 1 });
  await scheduler.enqueue(withdrawnClaim);
  await scheduler.withdrawPendingClaim({
    operationId: 'compact-withdrawal-operation-0001',
    identity: withdrawnClaim
  });
  assert.throws(
    () => scheduler.compactHistory({
      runtimeGeneration: RUNTIME_A,
      retentionCutoff: clock().toISOString(),
      confirmedTerminals: Array.from({ length: 513 }, () => null),
      acknowledgedWithdrawalOperationIds: []
    }),
    TypeError
  );
  await assert.rejects(
    scheduler.compactHistory({
      runtimeGeneration: RUNTIME_A,
      retentionCutoff: new Date(
        Date.parse(clock().toISOString()) + 1
      ).toISOString(),
      confirmedTerminals: [{
        reservationToken: released.reservationToken,
        identity: released.identity
      }],
      acknowledgedWithdrawalOperationIds: []
    }),
    { code: 'IMAGEGEN_HISTORY_RETENTION_CUTOFF_FUTURE' }
  );

  clock.advance(24 * 60 * 60 * 1000);
  await assert.rejects(
    scheduler.compactHistory({
      runtimeGeneration: RUNTIME_A,
      retentionCutoff: clock().toISOString(),
      confirmedTerminals: [],
      acknowledgedWithdrawalOperationIds: ['compact-withdrawal-operation-0001']
    }),
    { code: 'WITHDRAWAL_OPERATION_NOT_ACKNOWLEDGED' }
  );
  await scheduler.acknowledgeWithdrawal({
    operationId: 'compact-withdrawal-operation-0001'
  });
  await assert.rejects(
    scheduler.compactHistory({
      runtimeGeneration: RUNTIME_A,
      retentionCutoff: clock().toISOString(),
      confirmedTerminals: [],
      acknowledgedWithdrawalOperationIds: ['compact-withdrawal-operation-0001']
    }),
    { code: 'IMAGEGEN_HISTORY_RETENTION_NOT_MET' }
  );
  const maintenanceWaiting = identity({ projectId: 'compact-maintenance-waiting', index: 1 });
  await scheduler.enqueue(maintenanceWaiting);
  clock.advance(1);
  const retentionCutoff = clock().toISOString();
  await assert.rejects(
    scheduler.compactHistory({
      runtimeGeneration: RUNTIME_A,
      retentionCutoff,
      confirmedTerminals: [{
        reservationToken: released.reservationToken,
        identity: { ...released.identity, slot: released.identity.slot === 1 ? 2 : 1 }
      }],
      acknowledgedWithdrawalOperationIds: []
    }),
    { code: 'IMAGEGEN_RESERVATION_IDENTITY_MISMATCH' }
  );
  assert.equal((await scheduler.inspect()).releasedReservations.length, 1);

  const compacted = await scheduler.compactHistory({
    runtimeGeneration: RUNTIME_A,
    retentionCutoff,
    confirmedTerminals: [
      { reservationToken: released.reservationToken, identity: released.identity },
      { reservationToken: grants[1].reservationToken, identity: grants[1].identity },
      { reservationToken: grants[2].reservationToken, identity: closedTurn.identity }
    ],
    acknowledgedWithdrawalOperationIds: ['compact-withdrawal-operation-0001']
  });
  assert.equal(compacted.status, 'compacted');
  assert.deepEqual(compacted.removed, {
    aborted: 1,
    released: 1,
    turnClosed: 1,
    withdrawals: 1
  });
  assert.equal(compacted.grants.length, 1);
  assert.equal(compacted.grants[0].identity.claimId, maintenanceWaiting.claimId);
  const state = await scheduler.inspect();
  assert.deepEqual(state.abortedReservations, []);
  assert.deepEqual(state.releasedReservations, []);
  assert.deepEqual(state.turnClosedReservations, []);
  assert.deepEqual(state.withdrawalJournal, []);

  const reopened = await openImagegenGlobalScheduler({
    applicationStateRoot,
    accountIdentityHash: ACCOUNT_A,
    initialRuntimeGeneration: RUNTIME_A,
    now: clock,
    createReservationToken: createTokenFactory('compaction-reopened')
  });
  assert.equal((await reopened.inspect()).version, 4);
  assert.deepEqual((await reopened.inspect()).releasedReservations, []);
});

test('idle runtime switch is atomic and idempotent', async (context) => {
  const { scheduler } = await createFixture(context);
  assert.deepEqual(await scheduler.switchRuntimeGeneration({
    operationId: 'runtime-switch-a-to-c-0002',
    expectedRuntimeGeneration: RUNTIME_A,
    nextRuntimeGeneration: RUNTIME_C
  }), {
    operationId: 'runtime-switch-a-to-c-0002',
    status: 'switched',
    runtimeGeneration: RUNTIME_C,
    droppedPending: 0,
    droppedPendingClaims: []
  });
  assert.deepEqual(await scheduler.switchRuntimeGeneration({
    operationId: 'runtime-switch-a-to-c-0002',
    expectedRuntimeGeneration: RUNTIME_A,
    nextRuntimeGeneration: RUNTIME_C
  }), {
    operationId: 'runtime-switch-a-to-c-0002',
    status: 'already_switched',
    runtimeGeneration: RUNTIME_C,
    droppedPending: 0,
    droppedPendingClaims: []
  });
});

test('strict v2 AIMD, feedback epoch, and terminal outcome schema fail closed on tamper', async (context) => {
  const activeFixture = await createFixture(context, { tokenPrefix: 'v2-tamper-active' });
  const claim = identity({ projectId: 'v2-tamper-active', index: 1 });
  await activeFixture.scheduler.enqueue(claim);
  await activeFixture.scheduler.dispatch({ runtimeGeneration: RUNTIME_A });
  const original = JSON.parse(await readFile(activeFixture.scheduler.statePath, 'utf8'));

  const invalidStreak = structuredClone(original);
  invalidStreak.adaptiveCapacity.successStreak = 4;
  await writeFile(
    activeFixture.scheduler.statePath,
    `${JSON.stringify(invalidStreak, null, 2)}\n`,
    'utf8'
  );
  await assert.rejects(
    activeFixture.scheduler.inspect(),
    { code: 'IMAGEGEN_CAPACITY_STATE_INVALID' }
  );
  await writeFile(
    activeFixture.scheduler.statePath,
    `${JSON.stringify(original, null, 2)}\n`,
    'utf8'
  );

  const impossibleCooldown = structuredClone(original);
  impossibleCooldown.adaptiveCapacity.cooldownUntil = '2026-08-28T00:01:00.000Z';
  await writeFile(
    activeFixture.scheduler.statePath,
    `${JSON.stringify(impossibleCooldown, null, 2)}\n`,
    'utf8'
  );
  await assert.rejects(
    activeFixture.scheduler.inspect(),
    { code: 'IMAGEGEN_CAPACITY_STATE_INVALID' }
  );
  await writeFile(
    activeFixture.scheduler.statePath,
    `${JSON.stringify(original, null, 2)}\n`,
    'utf8'
  );

  const futureEpoch = structuredClone(original);
  futureEpoch.reservations[0].feedbackEpoch = 1;
  await writeFile(
    activeFixture.scheduler.statePath,
    `${JSON.stringify(futureEpoch, null, 2)}\n`,
    'utf8'
  );
  await assert.rejects(
    activeFixture.scheduler.inspect(),
    { code: 'IMAGEGEN_CAPACITY_STATE_INVALID' }
  );
  await writeFile(
    activeFixture.scheduler.statePath,
    `${JSON.stringify(original, null, 2)}\n`,
    'utf8'
  );

  const terminalFixture = await createFixture(context, { tokenPrefix: 'v2-tamper-terminal' });
  const terminalClaim = identity({ projectId: 'v2-tamper-terminal', index: 1 });
  await terminalFixture.scheduler.enqueue(terminalClaim);
  const grant = (await terminalFixture.scheduler.dispatch({
    runtimeGeneration: RUNTIME_A
  })).grants[0];
  const bound = (await bindGrant(terminalFixture.scheduler, grant)).reservation;
  await terminalFixture.scheduler.settleReservation({
    reservationToken: bound.reservationToken,
    identity: bound.identity,
    outcome: 'provider_success'
  });
  const invalidOutcome = JSON.parse(await readFile(terminalFixture.scheduler.statePath, 'utf8'));
  invalidOutcome.releasedReservations[0].outcome = 'probably_success';
  await writeFile(
    terminalFixture.scheduler.statePath,
    `${JSON.stringify(invalidOutcome, null, 2)}\n`,
    'utf8'
  );
  await assert.rejects(
    terminalFixture.scheduler.inspect(),
    { code: 'IMAGEGEN_CAPACITY_STATE_INVALID' }
  );
});

test('strict paths and exact v2 schema fail closed instead of replacing corrupt account state', async (context) => {
  const { applicationStateRoot, scheduler } = await createFixture(context);
  await assert.rejects(
    openImagegenGlobalScheduler({
      applicationStateRoot,
      accountIdentityHash: '../not-an-account-hash',
      initialRuntimeGeneration: RUNTIME_A
    }),
    TypeError
  );
  const original = JSON.parse(await readFile(scheduler.statePath, 'utf8'));
  const corrupt = { ...original, unexpected: true };
  await writeFile(scheduler.statePath, `${JSON.stringify(corrupt, null, 2)}\n`, 'utf8');

  await assert.rejects(
    scheduler.inspect(),
    { code: 'IMAGEGEN_CAPACITY_STATE_INVALID' }
  );
  assert.deepEqual(JSON.parse(await readFile(scheduler.statePath, 'utf8')), corrupt);
});

test('an exact committed publication permit replays from released history without feedback', async (context) => {
  const { applicationStateRoot, scheduler } = await createFixture(context, {
    tokenPrefix: 'publication-replay'
  });
  const claim = identity({ projectId: 'publication-replay', index: 1 });
  await scheduler.enqueue(claim);
  const grant = (await scheduler.dispatch({ runtimeGeneration: RUNTIME_A })).grants[0];
  const bound = (await bindGrant(scheduler, grant, 'publication-replay')).reservation;
  const preparation = {
    reservationToken: grant.reservationToken,
    identity: bound.identity,
    pngSha256: 'c'.repeat(64),
    receiptSha256: 'e'.repeat(64)
  };
  const prepared = await scheduler.preparePublicationPermit(preparation);
  assert.equal(prepared.status, 'prepared');
  assert.equal((await scheduler.commitPublicationPermit({
    reservationToken: grant.reservationToken,
    identity: bound.identity,
    permitId: prepared.permit.permitId,
    outcome: 'provider_success'
  })).status, 'settled');

  const reopened = await openImagegenGlobalScheduler({
    applicationStateRoot,
    accountIdentityHash: ACCOUNT_A,
    initialRuntimeGeneration: RUNTIME_A,
    now: createClock(),
    createReservationToken: createTokenFactory('publication-replay-reopened')
  });
  const beforeReplay = await reopened.inspect();
  const replay = await reopened.preparePublicationPermit(preparation);
  assert.equal(replay.status, 'already_committed');
  assert.deepEqual(replay.permit, prepared.permit);
  assert.equal((await reopened.commitPublicationPermit({
    reservationToken: grant.reservationToken,
    identity: bound.identity,
    permitId: replay.permit.permitId,
    outcome: 'provider_success'
  })).status, 'already_committed');
  assert.deepEqual(await reopened.inspect(), beforeReplay);

  await assert.rejects(reopened.preparePublicationPermit({
    ...preparation,
    pngSha256: 'f'.repeat(64)
  }), { code: 'IMAGEGEN_RESERVATION_PUBLICATION_PERMIT_CONFLICT' });
  await assert.rejects(reopened.preparePublicationPermit({
    ...preparation,
    identity: { ...bound.identity, itemId: 'different-item' }
  }), { code: 'IMAGEGEN_RESERVATION_IDENTITY_MISMATCH' });
  const acknowledgement = {
    reservationToken: grant.reservationToken,
    identity: bound.identity,
    outcome: 'provider_success',
    permitId: prepared.permit.permitId,
    pngSha256: preparation.pngSha256,
    receiptSha256: preparation.receiptSha256,
    quarantineAuthoritySha256: null
  };
  assert.equal((await reopened.acknowledgePublicationPermit(acknowledgement)).status,
    'acknowledged');
  const afterAcknowledgement = await openImagegenGlobalScheduler({
    applicationStateRoot,
    accountIdentityHash: ACCOUNT_A,
    initialRuntimeGeneration: RUNTIME_A,
    now: createClock(),
    createReservationToken: createTokenFactory('publication-acknowledged-reopened')
  });
  await assert.rejects(
    afterAcknowledgement.preparePublicationPermit(preparation),
    { code: 'IMAGEGEN_RESERVATION_PUBLICATION_ACKNOWLEDGED' }
  );
});

test('quarantine settlement releases capacity but ordinary publication cannot revive it', async (context) => {
  const { scheduler } = await createFixture(context, {
    capacity: 1,
    tokenPrefix: 'quarantine-release'
  });
  const quarantinedClaim = identity({ projectId: 'quarantine-release', index: 1 });
  const waitingClaim = identity({ projectId: 'quarantine-waiting', index: 1 });
  await scheduler.enqueue(quarantinedClaim);
  const grant = (await scheduler.dispatch({ runtimeGeneration: RUNTIME_A })).grants[0];
  const bound = (await bindGrant(scheduler, grant, 'quarantine-release')).reservation;
  await scheduler.enqueue(waitingClaim);
  const quarantineAuthoritySha256 = '7'.repeat(64);

  const settled = await scheduler.settleQuarantinedReservation({
    reservationToken: grant.reservationToken,
    identity: bound.identity,
    quarantineAuthoritySha256
  });
  assert.equal(settled.status, 'settled');
  assert.equal(settled.outcome, 'project_failure');
  assert.equal(settled.grants.length, 1);
  assert.equal(settled.grants[0].identity.claimId, waitingClaim.claimId);
  const released = (await scheduler.inspect()).releasedReservations[0];
  assert.equal(released.quarantineAuthoritySha256, quarantineAuthoritySha256);
  assert.equal(released.publicationPermit, null);

  await assert.rejects(scheduler.preparePublicationPermit({
    reservationToken: grant.reservationToken,
    identity: bound.identity,
    pngSha256: '8'.repeat(64),
    receiptSha256: '9'.repeat(64)
  }), { code: 'IMAGEGEN_RESERVATION_PUBLICATION_AUTHORITY_RETIRED' });
  await assert.rejects(scheduler.settleQuarantinedReservation({
    reservationToken: grant.reservationToken,
    identity: bound.identity,
    quarantineAuthoritySha256: 'a'.repeat(64)
  }), { code: 'IMAGEGEN_RESERVATION_QUARANTINE_AUTHORITY_CONFLICT' });
  await assert.rejects(scheduler.prepareQuarantinedPublicationPermit({
    reservationToken: grant.reservationToken,
    identity: { ...bound.identity, itemId: 'another-item' },
    pngSha256: '8'.repeat(64),
    receiptSha256: '9'.repeat(64),
    quarantineAuthoritySha256
  }), { code: 'IMAGEGEN_RESERVATION_IDENTITY_MISMATCH' });
});

test('normal permit failure atomically quarantines and exact restart backfill settles only once', async (context) => {
  const activeFixture = await createFixture(context, {
    capacity: 1,
    tokenPrefix: 'permit-quarantine-active'
  });
  const activeClaim = identity({ projectId: 'permit-quarantine-active', index: 1 });
  const waitingClaim = identity({ projectId: 'permit-quarantine-waiting', index: 1 });
  await activeFixture.scheduler.enqueue(activeClaim);
  const activeGrant = (await activeFixture.scheduler.dispatch({
    runtimeGeneration: RUNTIME_A
  })).grants[0];
  const activeBound = (await bindGrant(
    activeFixture.scheduler,
    activeGrant,
    'permit-quarantine-active'
  )).reservation;
  await activeFixture.scheduler.enqueue(waitingClaim);
  const activePreparation = {
    reservationToken: activeGrant.reservationToken,
    identity: activeBound.identity,
    pngSha256: '4'.repeat(64),
    receiptSha256: '5'.repeat(64)
  };
  const activePermit = await activeFixture.scheduler.preparePublicationPermit(activePreparation);
  const activeFailure = {
    ...activePreparation,
    permitId: activePermit.permit.permitId,
    quarantineAuthoritySha256: '6'.repeat(64)
  };
  const failed = await activeFixture.scheduler.failQuarantinedPublicationPermit(activeFailure);
  assert.equal(failed.status, 'settled');
  assert.equal(failed.grants.length, 1);
  assert.equal(failed.grants[0].identity.claimId, waitingClaim.claimId);
  const afterFailure = await activeFixture.scheduler.inspect();
  assert.equal(afterFailure.releasedReservations[0].quarantineAuthoritySha256,
    activeFailure.quarantineAuthoritySha256);
  assert.equal(
    afterFailure.releasedReservations[0].publicationPermit.quarantineAuthoritySha256,
    null
  );
  assert.equal((await activeFixture.scheduler.failQuarantinedPublicationPermit(
    activeFailure
  )).status, 'already_quarantined');
  assert.deepEqual(await activeFixture.scheduler.inspect(), afterFailure);
  await assert.rejects(activeFixture.scheduler.failQuarantinedPublicationPermit({
    ...activeFailure,
    quarantineAuthoritySha256: '7'.repeat(64)
  }), { code: 'IMAGEGEN_RESERVATION_QUARANTINE_AUTHORITY_CONFLICT' });
  await assert.rejects(activeFixture.scheduler.failQuarantinedPublicationPermit({
    ...activeFailure,
    pngSha256: '8'.repeat(64)
  }), { code: 'IMAGEGEN_RESERVATION_PUBLICATION_PERMIT_MISMATCH' });
  const special = await activeFixture.scheduler.prepareQuarantinedPublicationPermit({
    ...activePreparation,
    quarantineAuthoritySha256: activeFailure.quarantineAuthoritySha256
  });
  assert.equal(special.status, 'prepared');
  assert.notEqual(special.permit.permitId, activePermit.permit.permitId);

  const backfillFixture = await createFixture(context, {
    tokenPrefix: 'permit-quarantine-backfill'
  });
  const backfillClaim = identity({ projectId: 'permit-quarantine-backfill', index: 1 });
  await backfillFixture.scheduler.enqueue(backfillClaim);
  const backfillGrant = (await backfillFixture.scheduler.dispatch({
    runtimeGeneration: RUNTIME_A
  })).grants[0];
  const backfillBound = (await bindGrant(
    backfillFixture.scheduler,
    backfillGrant,
    'permit-quarantine-backfill'
  )).reservation;
  const backfillPreparation = {
    reservationToken: backfillGrant.reservationToken,
    identity: backfillBound.identity,
    pngSha256: '9'.repeat(64),
    receiptSha256: 'a'.repeat(64)
  };
  const backfillPermit = await backfillFixture.scheduler.preparePublicationPermit(
    backfillPreparation
  );
  await backfillFixture.scheduler.failPublicationPermit({
    reservationToken: backfillGrant.reservationToken,
    identity: backfillBound.identity,
    permitId: backfillPermit.permit.permitId,
    outcome: 'project_failure'
  });
  const beforeBackfill = await backfillFixture.scheduler.inspect();
  assert.equal(beforeBackfill.releasedReservations[0].quarantineAuthoritySha256, null);
  const backfillFailure = {
    ...backfillPreparation,
    permitId: backfillPermit.permit.permitId,
    quarantineAuthoritySha256: 'b'.repeat(64)
  };
  assert.equal((await backfillFixture.scheduler.failQuarantinedPublicationPermit(
    backfillFailure
  )).status, 'quarantine_backfilled');
  const afterBackfill = await backfillFixture.scheduler.inspect();
  assert.deepEqual(afterBackfill.adaptiveCapacity, beforeBackfill.adaptiveCapacity);
  assert.equal(afterBackfill.effectiveTotalCapacity, beforeBackfill.effectiveTotalCapacity);
  assert.equal(afterBackfill.reservations.length, 0);
  assert.equal(afterBackfill.releasedReservations[0].quarantineAuthoritySha256,
    backfillFailure.quarantineAuthoritySha256);
  assert.equal((await backfillFixture.scheduler.retireQuarantinedPublicationAuthority({
    ...backfillFailure
  })).status, 'retired');
});

test('a failed quarantine recheck atomically replaces its released-history authority', async (context) => {
  const { scheduler } = await createFixture(context, {
    tokenPrefix: 'quarantine-recheck-upgrade'
  });
  const claim = identity({ projectId: 'quarantine-recheck-upgrade', index: 1 });
  await scheduler.enqueue(claim);
  const grant = (await scheduler.dispatch({ runtimeGeneration: RUNTIME_A })).grants[0];
  const bound = (await bindGrant(scheduler, grant, 'quarantine-recheck-upgrade')).reservation;
  const ordinary = {
    reservationToken: grant.reservationToken,
    identity: bound.identity,
    pngSha256: '1'.repeat(64),
    receiptSha256: '2'.repeat(64)
  };
  const ordinaryPermit = await scheduler.preparePublicationPermit(ordinary);
  const oldAuthority = '3'.repeat(64);
  await scheduler.failQuarantinedPublicationPermit({
    ...ordinary,
    permitId: ordinaryPermit.permit.permitId,
    quarantineAuthoritySha256: oldAuthority
  });
  const special = await scheduler.prepareQuarantinedPublicationPermit({
    ...ordinary,
    quarantineAuthoritySha256: oldAuthority
  });
  const newAuthority = '4'.repeat(64);
  const replaced = await scheduler.replaceQuarantinedPublicationAuthority({
    ...ordinary,
    permitId: special.permit.permitId,
    previousQuarantineAuthoritySha256: oldAuthority,
    quarantineAuthoritySha256: newAuthority
  });
  assert.equal(replaced.status, 'quarantine_replaced');
  const snapshot = await scheduler.inspect();
  assert.equal(snapshot.releasedReservations[0].outcome, 'project_failure');
  assert.equal(snapshot.releasedReservations[0].quarantineAuthoritySha256, newAuthority);
  assert.equal(snapshot.releasedReservations[0].publicationPermit, null);
  await assert.rejects(scheduler.commitQuarantinedPublicationPermit({
    ...ordinary,
    permitId: special.permit.permitId,
    quarantineAuthoritySha256: oldAuthority
  }), { code: 'IMAGEGEN_RESERVATION_PUBLICATION_PERMIT_MISMATCH' });
  const retry = await scheduler.prepareQuarantinedPublicationPermit({
    ...ordinary,
    quarantineAuthoritySha256: newAuthority
  });
  assert.equal(retry.status, 'prepared');
});

test('exact quarantine recheck permit survives restart, commits once, and ends at business ack', async (context) => {
  const { applicationStateRoot, scheduler } = await createFixture(context, {
    tokenPrefix: 'quarantine-recheck'
  });
  const claim = identity({ projectId: 'quarantine-recheck', index: 1 });
  await scheduler.enqueue(claim);
  const grant = (await scheduler.dispatch({ runtimeGeneration: RUNTIME_A })).grants[0];
  const bound = (await bindGrant(scheduler, grant, 'quarantine-recheck')).reservation;
  const quarantineAuthoritySha256 = '1'.repeat(64);
  const preparation = {
    reservationToken: grant.reservationToken,
    identity: bound.identity,
    pngSha256: '2'.repeat(64),
    receiptSha256: '3'.repeat(64),
    quarantineAuthoritySha256
  };
  assert.equal((await scheduler.switchRuntimeGeneration({
    operationId: 'quarantine-recheck-runtime-switch-0001',
    expectedRuntimeGeneration: RUNTIME_A,
    nextRuntimeGeneration: RUNTIME_B
  })).status, 'waiting');
  const quarantineSettlement = await scheduler.settleQuarantinedReservation({
    reservationToken: grant.reservationToken,
    identity: bound.identity,
    quarantineAuthoritySha256
  });
  assert.equal(quarantineSettlement.runtimeSwitch.status, 'completed');
  assert.equal(quarantineSettlement.runtimeSwitch.runtimeGeneration, RUNTIME_B);
  const afterQuarantine = await scheduler.inspect();
  const prepared = await scheduler.prepareQuarantinedPublicationPermit(preparation);
  assert.equal(prepared.status, 'prepared');
  await assert.rejects(scheduler.prepareQuarantinedPublicationPermit({
    ...preparation,
    receiptSha256: '4'.repeat(64)
  }), { code: 'IMAGEGEN_RESERVATION_PUBLICATION_PERMIT_CONFLICT' });

  const reopened = await openImagegenGlobalScheduler({
    applicationStateRoot,
    accountIdentityHash: ACCOUNT_A,
    initialRuntimeGeneration: RUNTIME_B,
    now: createClock(),
    createReservationToken: createTokenFactory('quarantine-recheck-reopened')
  });
  const replayPrepared = await reopened.prepareQuarantinedPublicationPermit(preparation);
  assert.equal(replayPrepared.status, 'already_prepared');
  assert.deepEqual(replayPrepared.permit, prepared.permit);
  assert.equal((await reopened.commitQuarantinedPublicationPermit({
    ...preparation,
    permitId: prepared.permit.permitId
  })).status, 'committed');
  const replayCommitted = await reopened.prepareQuarantinedPublicationPermit(preparation);
  assert.equal(replayCommitted.status, 'already_committed');
  assert.equal((await reopened.commitQuarantinedPublicationPermit({
    ...preparation,
    permitId: prepared.permit.permitId
  })).status, 'already_committed');
  const beforeAcknowledgement = await reopened.inspect();
  assert.deepEqual(beforeAcknowledgement.adaptiveCapacity, afterQuarantine.adaptiveCapacity);
  assert.equal(beforeAcknowledgement.effectiveTotalCapacity,
    afterQuarantine.effectiveTotalCapacity);
  assert.equal(beforeAcknowledgement.releasedReservations[0].outcome, 'provider_success');
  assert.equal(beforeAcknowledgement.releasedReservations[0].quarantineAuthoritySha256, null);

  const acknowledgement = {
    reservationToken: grant.reservationToken,
    identity: bound.identity,
    outcome: 'provider_success',
    permitId: prepared.permit.permitId,
    pngSha256: preparation.pngSha256,
    receiptSha256: preparation.receiptSha256,
    quarantineAuthoritySha256
  };
  assert.equal((await reopened.acknowledgePublicationPermit(acknowledgement)).status,
    'acknowledged');
  assert.equal((await reopened.acknowledgePublicationPermit(acknowledgement)).status,
    'already_acknowledged');
  await assert.rejects(
    reopened.prepareQuarantinedPublicationPermit(preparation),
    { code: 'IMAGEGEN_RESERVATION_PUBLICATION_ACKNOWLEDGED' }
  );
  await assert.rejects(reopened.acknowledgePublicationPermit({
    ...acknowledgement,
    pngSha256: '5'.repeat(64)
  }), { code: 'IMAGEGEN_RESERVATION_PUBLICATION_PERMIT_MISMATCH' });
});

test('history compaction rejects unresolved quarantine and unacknowledged publication permits', async (context) => {
  const clock = createManualClock();
  const { scheduler } = await createFixture(context, {
    now: clock,
    tokenPrefix: 'quarantine-compaction'
  });
  const claims = [
    identity({ projectId: 'quarantine-discard', index: 1 }),
    identity({ projectId: 'quarantine-commit', index: 1 })
  ];
  await enqueueAll(scheduler, claims);
  const grants = (await scheduler.dispatch({ runtimeGeneration: RUNTIME_A })).grants;
  const discarded = (await bindGrant(scheduler, grants[0], 'quarantine-discard')).reservation;
  const committed = (await bindGrant(scheduler, grants[1], 'quarantine-commit')).reservation;
  const discardedAuthority = 'a'.repeat(64);
  const committedAuthority = 'b'.repeat(64);
  await scheduler.settleQuarantinedReservation({
    reservationToken: discarded.reservationToken,
    identity: discarded.identity,
    quarantineAuthoritySha256: discardedAuthority
  });
  await scheduler.settleQuarantinedReservation({
    reservationToken: committed.reservationToken,
    identity: committed.identity,
    quarantineAuthoritySha256: committedAuthority
  });
  const committedPreparation = {
    reservationToken: committed.reservationToken,
    identity: committed.identity,
    pngSha256: 'c'.repeat(64),
    receiptSha256: 'd'.repeat(64),
    quarantineAuthoritySha256: committedAuthority
  };
  const committedPermit = await scheduler.prepareQuarantinedPublicationPermit(
    committedPreparation
  );
  await scheduler.commitQuarantinedPublicationPermit({
    ...committedPreparation,
    permitId: committedPermit.permit.permitId
  });
  clock.advance(24 * 60 * 60 * 1000);
  const retentionCutoff = clock().toISOString();
  const compact = (reservation) => scheduler.compactHistory({
    runtimeGeneration: RUNTIME_A,
    retentionCutoff,
    confirmedTerminals: [{
      reservationToken: reservation.reservationToken,
      identity: reservation.identity
    }],
    acknowledgedWithdrawalOperationIds: []
  });
  await assert.rejects(compact(discarded), {
    code: 'IMAGEGEN_TERMINAL_QUARANTINE_UNRESOLVED'
  });
  await assert.rejects(compact(committed), {
    code: 'IMAGEGEN_TERMINAL_PUBLICATION_UNACKNOWLEDGED'
  });

  const discardedPreparation = {
    reservationToken: discarded.reservationToken,
    identity: discarded.identity,
    quarantineAuthoritySha256: discardedAuthority,
    pngSha256: '8'.repeat(64),
    receiptSha256: '9'.repeat(64)
  };
  const discardedPermit = await scheduler.prepareQuarantinedPublicationPermit(
    discardedPreparation
  );
  await assert.rejects(scheduler.retireQuarantinedPublicationAuthority({
    ...discardedPreparation,
    permitId: discardedPermit.permit.permitId,
    pngSha256: '0'.repeat(64)
  }), { code: 'IMAGEGEN_RESERVATION_PUBLICATION_PERMIT_MISMATCH' });
  assert.equal((await scheduler.retireQuarantinedPublicationAuthority({
    ...discardedPreparation,
    permitId: discardedPermit.permit.permitId
  })).status, 'retired');
  await scheduler.acknowledgePublicationPermit({
    ...committedPreparation,
    permitId: committedPermit.permit.permitId,
    outcome: 'provider_success'
  });
  assert.equal((await compact(discarded)).status, 'compacted');
  assert.equal((await compact(committed)).status, 'compacted');
});

test('strict v3 publication state migrates acknowledgement and quarantine authority fields', async (context) => {
  const { applicationStateRoot, scheduler } = await createFixture(context, {
    tokenPrefix: 'v3-publication-migration'
  });
  const claim = identity({ projectId: 'v3-publication-migration', index: 1 });
  await scheduler.enqueue(claim);
  const grant = (await scheduler.dispatch({ runtimeGeneration: RUNTIME_A })).grants[0];
  const bound = (await bindGrant(scheduler, grant, 'v3-publication-migration')).reservation;
  const preparation = {
    reservationToken: grant.reservationToken,
    identity: bound.identity,
    pngSha256: 'e'.repeat(64),
    receiptSha256: 'f'.repeat(64)
  };
  const prepared = await scheduler.preparePublicationPermit(preparation);
  await scheduler.commitPublicationPermit({
    reservationToken: grant.reservationToken,
    identity: bound.identity,
    permitId: prepared.permit.permitId,
    outcome: 'provider_success'
  });
  const v3 = JSON.parse(await readFile(scheduler.statePath, 'utf8'));
  v3.version = 3;
  for (const reservation of v3.reservations) {
    if (reservation.publicationPermit !== null) {
      delete reservation.publicationPermit.quarantineAuthoritySha256;
    }
  }
  for (const released of v3.releasedReservations) {
    delete released.publicationAcknowledgedAt;
    delete released.quarantineAuthoritySha256;
    if (released.publicationPermit !== null) {
      delete released.publicationPermit.quarantineAuthoritySha256;
    }
  }
  await writeFile(scheduler.statePath, `${JSON.stringify(v3, null, 2)}\n`, 'utf8');

  const reopened = await openImagegenGlobalScheduler({
    applicationStateRoot,
    accountIdentityHash: ACCOUNT_A,
    initialRuntimeGeneration: RUNTIME_A,
    now: createClock(),
    createReservationToken: createTokenFactory('v3-publication-reopened')
  });
  const migrated = await reopened.inspect();
  assert.equal(migrated.version, 4);
  assert.equal(migrated.releasedReservations[0].publicationAcknowledgedAt, null);
  assert.equal(migrated.releasedReservations[0].quarantineAuthoritySha256, null);
  assert.equal(
    migrated.releasedReservations[0].publicationPermit.quarantineAuthoritySha256,
    null
  );
  assert.equal(JSON.parse(await readFile(reopened.statePath, 'utf8')).version, 4);
});
