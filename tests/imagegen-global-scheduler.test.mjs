import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createTurnWithoutImageEvidence,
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
  createReservationToken = null
} = {}) => {
  const applicationStateRoot = await mkdtemp(path.join(os.tmpdir(), 'ka-imagegen-scheduler-'));
  context.after(() => rm(applicationStateRoot, { recursive: true, force: true }));
  const scheduler = await openImagegenGlobalScheduler({
    applicationStateRoot,
    accountIdentityHash,
    initialRuntimeGeneration: runtimeGeneration,
    initialEffectiveTotalCapacity: capacity,
    now: createClock(),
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

  await scheduler.setProjectAdmission({
    operationId: 'admission-project-c-paused-0003',
    projectId: 'project-c',
    runtimeGeneration: RUNTIME_A,
    state: 'paused'
  });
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

test('account identity hashes use independent v1 state files and persist reservations across reopen', async (context) => {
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

test('legacy exact v1 state gains an empty turn-closure journal and tampered evidence fails closed', async (context) => {
  const legacyFixture = await createFixture(context, { tokenPrefix: 'legacy' });
  const legacyState = JSON.parse(await readFile(legacyFixture.scheduler.statePath, 'utf8'));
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
  assert.deepEqual((await legacyReopened.inspect()).turnClosedReservations, []);
  await legacyReopened.setEffectiveTotalCapacity({
    runtimeGeneration: RUNTIME_A,
    effectiveTotalCapacity: 5
  });
  assert.deepEqual(
    JSON.parse(await readFile(legacyReopened.statePath, 'utf8')).turnClosedReservations,
    []
  );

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

test('strict paths and exact v1 schema fail closed instead of replacing corrupt account state', async (context) => {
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
