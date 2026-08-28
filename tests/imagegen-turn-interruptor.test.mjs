import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  IMAGEGEN_TURN_INTERRUPT_SUMMARY_VERSION,
  ImagegenTurnInterruptorError,
  createImagegenTurnInterruptor
} from '../src/server/codex-app-server/imagegen-turn-interruptor.mjs';
import {
  createImagegenInvocationReceiptStore
} from '../src/server/imagegen-invocation-receipt-store.mjs';

const PROJECT_ROOT_IDENTITY = '7:42:123456789';
const identity = Object.freeze({
  projectId: 'project-a',
  lane: 'generation',
  executionId: 'execution-a',
  slot: 2,
  claimId: 'claim-a',
  nonce: 'nonce-a-12345678',
  fenceEpoch: 3,
  runtimeGeneration: 'a'.repeat(32)
});
const input = Object.freeze({
  identity,
  threadId: 'thread-a',
  turnId: 'turn-a',
  dispatchId: 'interrupt-dispatch-a',
  reasonCode: 'USER_CANCELLED'
});

const receiptIdentity = Object.freeze({
  projectId: identity.projectId,
  projectRootIdentity: PROJECT_ROOT_IDENTITY,
  lane: identity.lane,
  executionId: identity.executionId,
  slot: identity.slot,
  claimId: identity.claimId,
  nonce: identity.nonce,
  fenceEpoch: identity.fenceEpoch,
  runtimeGeneration: identity.runtimeGeneration
});

const captureRejection = async (promise) => {
  let caught = null;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert(caught, 'expected promise to reject');
  return caught;
};

const codedError = (code, message = code) => Object.assign(new Error(message), { code });

const accountScopedManager = (
  client,
  runtimeGeneration = identity.runtimeGeneration,
  withAdmission = null
) => ({
  async withAccountScopedClientAdmission(operation) {
    if (withAdmission) return withAdmission(operation, client, runtimeGeneration);
    return operation(client, {
      runtimeGeneration,
      accountIdentityHash: 'c'.repeat(64)
    });
  }
});

const createHarness = ({
  authorize,
  interruptTurn,
  recordOutcome,
  admittedRuntimeGeneration = identity.runtimeGeneration,
  withAdmission = null
} = {}) => {
  const calls = [];
  const invocationReceiptStore = {
    async authorizeTurnInterrupt(value) {
      calls.push(['authorize', value]);
      return authorize ? authorize(value) : undefined;
    },
    async recordTurnInterruptOutcome(value) {
      calls.push(['outcome', value]);
      return recordOutcome ? recordOutcome(value) : undefined;
    }
  };
  const client = {
    async interruptTurn(threadId, turnId) {
      calls.push(['rpc', threadId, turnId]);
      return interruptTurn ? interruptTurn(threadId, turnId) : {};
    }
  };
  return {
    calls,
    invocationReceiptStore,
    client,
    interruptor: createImagegenTurnInterruptor({
      manager: accountScopedManager(client, admittedRuntimeGeneration, withAdmission),
      invocationReceiptStore,
      projectRootIdentity: PROJECT_ROOT_IDENTITY
    })
  };
};

const makeClock = () => {
  let milliseconds = Date.parse('2026-08-28T01:00:00.000Z');
  return () => new Date(milliseconds++);
};

const makeRealStoreFixture = async (context) => {
  const createdRoot = await mkdtemp(path.join(os.tmpdir(), 'ka-turn-interruptor-'));
  const root = await realpath(createdRoot);
  const receiptRoot = path.join(root, 'project-cache', 'invocations');
  const generatedImagesRoot = path.join(root, 'codex-home', 'generated_images');
  await Promise.all([
    mkdir(receiptRoot, { recursive: true }),
    mkdir(generatedImagesRoot, { recursive: true })
  ]);
  context.after(() => rm(root, { recursive: true, force: true }));
  const receiptFile = path.join(receiptRoot, 'claim-a.invocation-receipt.v1.json');
  const now = makeClock();
  const createStore = () => createImagegenInvocationReceiptStore({
    receiptFile,
    generatedImagesRoot,
    now
  });
  const store = createStore();
  await store.initializeClaim({
    identity: receiptIdentity,
    promptSha256: 'b'.repeat(64),
    sourceImageFingerprint: null,
    referenceFingerprints: []
  });
  await store.registerInvocation({
    identity: receiptIdentity,
    threadId: input.threadId
  });
  await store.authorizeTurnStart({
    identity: receiptIdentity,
    threadId: input.threadId,
    dispatchId: 'turn-start-dispatch-a'
  });
  await store.bindTurn({
    identity: receiptIdentity,
    threadId: input.threadId,
    turnId: input.turnId,
    dispatchId: 'turn-start-dispatch-a'
  });
  return { store, createStore };
};

test('persists the exact gate before one RPC and records acknowledged only after resolve', async () => {
  const harness = createHarness({
    interruptTurn: async () => ({ deliberatelyIgnoredTransportPayload: true })
  });

  const summary = await harness.interruptor.interrupt(input);

  assert.deepEqual(harness.calls, [
    ['authorize', {
      identity: receiptIdentity,
      threadId: input.threadId,
      turnId: input.turnId,
      dispatchId: input.dispatchId
    }],
    ['rpc', input.threadId, input.turnId],
    ['outcome', {
      identity: receiptIdentity,
      threadId: input.threadId,
      turnId: input.turnId,
      dispatchId: input.dispatchId,
      outcome: 'acknowledged',
      reasonCode: input.reasonCode
    }]
  ]);
  assert.deepEqual(summary, {
    version: IMAGEGEN_TURN_INTERRUPT_SUMMARY_VERSION,
    identity,
    threadId: input.threadId,
    turnId: input.turnId,
    dispatchId: input.dispatchId,
    reasonCode: input.reasonCode,
    outcome: 'acknowledged'
  });
  assert(Object.isFrozen(summary));
  assert(Object.isFrozen(summary.identity));
  for (const forbidden of [
    'noImage', 'retired', 'completed', 'capacityReleased', 'businessState'
  ]) {
    assert.equal(Object.hasOwn(summary, forbidden), false);
  }
});

test('account-scoped runtime admission fences the gate and RPC to the claim generation', async () => {
  const mismatched = createHarness({ admittedRuntimeGeneration: 'd'.repeat(32) });
  const mismatch = await captureRejection(mismatched.interruptor.interrupt(input));

  assert.equal(mismatch.code, 'IMAGEGEN_TURN_INTERRUPT_RUNTIME_MISMATCH');
  assert.equal(mismatch.details.admittedRuntimeGeneration, 'd'.repeat(32));
  assert.equal(mismatch.details.markerPersisted, false);
  assert.equal(mismatch.details.rpcAttempted, false);
  assert.deepEqual(mismatched.calls, []);

  let leaseActive = false;
  const matched = createHarness({
    authorize: async () => assert.equal(leaseActive, true),
    interruptTurn: async () => assert.equal(leaseActive, true),
    recordOutcome: async () => assert.equal(leaseActive, true),
    withAdmission: async (operation, client, runtimeGeneration) => {
      assert.equal(leaseActive, false);
      leaseActive = true;
      try {
        return await operation(client, {
          runtimeGeneration,
          accountIdentityHash: 'e'.repeat(64)
        });
      } finally {
        leaseActive = false;
      }
    }
  });

  const result = await matched.interruptor.interrupt(input);
  assert.equal(result.outcome, 'acknowledged');
  assert.equal(leaseActive, false);
  assert.deepEqual(matched.calls.map(([stage]) => stage), ['authorize', 'rpc', 'outcome']);
});

test('project root identity is construction-scoped and cannot be supplied or overridden per call', async () => {
  const harness = createHarness();
  await harness.interruptor.interrupt({ ...input, reasonCode: null });
  assert.equal(harness.calls[0][1].identity.projectRootIdentity, PROJECT_ROOT_IDENTITY);
  assert.equal(Object.hasOwn(input.identity, 'projectRootIdentity'), false);

  const topLevelOverride = await captureRejection(harness.interruptor.interrupt({
    ...input,
    projectRootIdentity: 'attacker-root'
  }));
  assert.equal(topLevelOverride.code, 'IMAGEGEN_TURN_INTERRUPT_INPUT_INVALID');

  const identityOverride = await captureRejection(harness.interruptor.interrupt({
    ...input,
    identity: { ...identity, projectRootIdentity: 'attacker-root' }
  }));
  assert.equal(identityOverride.code, 'IMAGEGEN_TURN_INTERRUPT_INPUT_INVALID');
  assert.equal(harness.calls.filter(([stage]) => stage === 'rpc').length, 1);
});

test('strict input rejects extra or incomplete fields and a non-independent dispatchId before I/O', async (context) => {
  const symbolicInput = { ...input };
  symbolicInput[Symbol('extra')] = true;
  const hiddenInput = { ...input };
  Object.defineProperty(hiddenInput, 'hidden', { value: true });
  for (const [name, candidate] of [
    ['extra top-level field', { ...input, extra: true }],
    ['symbol top-level field', symbolicInput],
    ['non-enumerable top-level field', hiddenInput],
    ['extra fence field', { ...input, identity: { ...identity, extra: true } }],
    ['missing fence field', {
      ...input,
      identity: Object.fromEntries(
        Object.entries(identity).filter(([field]) => field !== 'fenceEpoch')
      )
    }],
    ['colliding claim dispatch', { ...input, dispatchId: identity.claimId }],
    ['colliding turn dispatch', { ...input, dispatchId: input.turnId }],
    ['invalid reason code', { ...input, reasonCode: ' BAD ' }]
  ]) {
    await context.test(name, async () => {
      const harness = createHarness();
      const error = await captureRejection(harness.interruptor.interrupt(candidate));
      assert(error instanceof ImagegenTurnInterruptorError);
      assert.equal(error.code, 'IMAGEGEN_TURN_INTERRUPT_INPUT_INVALID');
      assert.deepEqual(harness.calls, []);
    });
  }
});

test('constructor requires the exact injectable interfaces and a fixed root identity', () => {
  assert.throws(
    () => createImagegenTurnInterruptor({
      manager: {},
      invocationReceiptStore: {},
      projectRootIdentity: PROJECT_ROOT_IDENTITY
    }),
    TypeError
  );
  assert.throws(
    () => createImagegenTurnInterruptor({
      manager: accountScopedManager({ interruptTurn() {} }),
      invocationReceiptStore: {
        authorizeTurnInterrupt() {},
        recordTurnInterruptOutcome() {}
      },
      projectRootIdentity: ' bad-root '
    }),
    (error) => error instanceof ImagegenTurnInterruptorError
      && error.code === 'IMAGEGEN_TURN_INTERRUPT_INPUT_INVALID'
  );
});

test('an RPC rejection is recorded as uncertain and is never returned as a normal result', async () => {
  const rpcError = Object.assign(new Error('transport closed after write'), {
    code: 'CODEX_APP_SERVER_TRANSPORT_CLOSED',
    outcomeUnknown: true
  });
  const harness = createHarness({
    interruptTurn: async () => { throw rpcError; }
  });

  const error = await captureRejection(harness.interruptor.interrupt(input));

  assert(error instanceof ImagegenTurnInterruptorError);
  assert.equal(error.code, 'IMAGEGEN_TURN_INTERRUPT_UNCERTAIN');
  assert.equal(error.cause, rpcError);
  assert.equal(error.details.interruptMayHaveBeenSent, true);
  assert.equal(error.details.intendedOutcome, 'uncertain');
  assert.equal(error.details.outcomePersistenceUncertain, false);
  assert(Object.isFrozen(error.details));
  assert(Object.isFrozen(error.details.identity));
  assert(Object.isFrozen(error.details.rpcFailure));
  assert.deepEqual(harness.calls.map(([stage]) => stage), ['authorize', 'rpc', 'outcome']);
  assert.equal(harness.calls.filter(([stage]) => stage === 'rpc').length, 1);
  assert.equal(harness.calls[2][1].outcome, 'uncertain');
  assert.equal(harness.calls[2][1].reasonCode, input.reasonCode);
});

test('an existing marker propagates reconciliation-required unchanged without an RPC', async () => {
  const reconciliation = codedError(
    'IMAGEGEN_INVOCATION_INTERRUPT_RECONCILIATION_REQUIRED',
    'already gated'
  );
  const harness = createHarness({
    authorize: async () => { throw reconciliation; }
  });

  const error = await captureRejection(harness.interruptor.interrupt(input));

  assert.equal(error, reconciliation);
  assert.deepEqual(harness.calls.map(([stage]) => stage), ['authorize']);
});

test('stale fence and exact turn identity failures propagate before RPC dispatch', async (context) => {
  for (const code of ['CLAIM_RETIRED', 'IMAGEGEN_INVOCATION_IDENTITY_CONFLICT']) {
    await context.test(code, async () => {
      const authoritative = codedError(code);
      const harness = createHarness({
        authorize: async () => { throw authoritative; }
      });
      const error = await captureRejection(harness.interruptor.interrupt(input));
      assert.equal(error, authoritative);
      assert.deepEqual(harness.calls.map(([stage]) => stage), ['authorize']);
    });
  }
});

test('a raw marker persistence failure is typed and never calls the App Server', async () => {
  const markerFailure = new Error('atomic marker write failed');
  const harness = createHarness({
    authorize: async () => { throw markerFailure; }
  });

  const error = await captureRejection(harness.interruptor.interrupt(input));

  assert(error instanceof ImagegenTurnInterruptorError);
  assert.equal(error.code, 'IMAGEGEN_TURN_INTERRUPT_GATE_PERSIST_FAILED');
  assert.equal(error.cause, markerFailure);
  assert.equal(error.details.markerPersisted, null);
  assert.equal(error.details.markerPersistenceUncertain, true);
  assert.equal(error.details.rpcAttempted, false);
  assert.equal(error.details.interruptMayHaveBeenSent, false);
  assert.deepEqual(harness.calls.map(([stage]) => stage), ['authorize']);
});

test('acknowledged outcome write failure fails closed after exactly one RPC', async () => {
  const outcomeFailure = new Error('acknowledgement receipt write failed');
  const harness = createHarness({
    recordOutcome: async () => { throw outcomeFailure; }
  });

  const error = await captureRejection(harness.interruptor.interrupt(input));

  assert(error instanceof ImagegenTurnInterruptorError);
  assert.equal(error.code, 'IMAGEGEN_TURN_INTERRUPT_OUTCOME_PERSIST_FAILED');
  assert.equal(error.cause, outcomeFailure);
  assert.equal(error.details.intendedOutcome, 'acknowledged');
  assert.equal(error.details.markerPersisted, true);
  assert.equal(error.details.markerPersistenceUncertain, false);
  assert.equal(error.details.interruptMayHaveBeenSent, true);
  assert.equal(error.details.outcomePersistenceUncertain, true);
  assert.equal(harness.calls.filter(([stage]) => stage === 'rpc').length, 1);
  assert.deepEqual(harness.calls.map(([stage]) => stage), ['authorize', 'rpc', 'outcome']);
});

test('uncertain outcome write failure preserves both RPC and persistence diagnostics without retry', async () => {
  const rpcFailure = Object.assign(new Error('socket reset'), {
    code: 'ECONNRESET',
    outcomeUnknown: true
  });
  const outcomeFailure = Object.assign(new Error('uncertain receipt write failed'), {
    code: 'EIO'
  });
  const harness = createHarness({
    interruptTurn: async () => { throw rpcFailure; },
    recordOutcome: async () => { throw outcomeFailure; }
  });

  const error = await captureRejection(harness.interruptor.interrupt(input));

  assert.equal(error.code, 'IMAGEGEN_TURN_INTERRUPT_OUTCOME_PERSIST_FAILED');
  assert.equal(error.cause, outcomeFailure);
  assert.equal(error.details.intendedOutcome, 'uncertain');
  assert.equal(error.details.rpcFailure.code, 'ECONNRESET');
  assert.equal(error.details.rpcFailure.outcomeUnknown, true);
  assert.equal(error.details.persistenceFailure.code, 'EIO');
  assert.equal(error.details.interruptMayHaveBeenSent, true);
  assert.equal(harness.calls.filter(([stage]) => stage === 'rpc').length, 1);
  assert.deepEqual(harness.calls.map(([stage]) => stage), ['authorize', 'rpc', 'outcome']);
});

test('restart sees the durable marker and cannot resend an acknowledged interrupt', async (context) => {
  const fixture = await makeRealStoreFixture(context);
  let firstSendCount = 0;
  const firstClient = {
    async interruptTurn() {
      firstSendCount += 1;
      return {};
    }
  };
  const first = createImagegenTurnInterruptor({
    manager: accountScopedManager(firstClient),
    invocationReceiptStore: fixture.store,
    projectRootIdentity: PROJECT_ROOT_IDENTITY
  });

  await first.interrupt(input);
  assert.equal(firstSendCount, 1);

  let restartedSendCount = 0;
  const restartedClient = {
    async interruptTurn() {
      restartedSendCount += 1;
      return {};
    }
  };
  const restarted = createImagegenTurnInterruptor({
    manager: accountScopedManager(restartedClient),
    invocationReceiptStore: fixture.createStore(),
    projectRootIdentity: PROJECT_ROOT_IDENTITY
  });
  const error = await captureRejection(restarted.interrupt({
    ...input,
    dispatchId: 'interrupt-dispatch-after-restart'
  }));

  assert.equal(error.code, 'IMAGEGEN_INVOCATION_INTERRUPT_RECONCILIATION_REQUIRED');
  assert.equal(restartedSendCount, 0);
  const snapshot = await fixture.store.readSnapshot();
  assert.equal(snapshot.turnInterruptDispatchId, input.dispatchId);
  assert.equal(snapshot.turnInterruptOutcome, 'acknowledged');
});

test('real receipt rejects stale fence and exact turn mismatch before an App Server send', async (context) => {
  const fixture = await makeRealStoreFixture(context);
  let sendCount = 0;
  const client = {
    async interruptTurn() {
      sendCount += 1;
      return {};
    }
  };
  const interruptor = createImagegenTurnInterruptor({
    manager: accountScopedManager(client),
    invocationReceiptStore: fixture.store,
    projectRootIdentity: PROJECT_ROOT_IDENTITY
  });

  const stale = await captureRejection(interruptor.interrupt({
    ...input,
    identity: { ...identity, fenceEpoch: identity.fenceEpoch + 1 }
  }));
  assert.equal(stale.code, 'CLAIM_RETIRED');

  const wrongTurn = await captureRejection(interruptor.interrupt({
    ...input,
    turnId: 'turn-from-another-claim'
  }));
  assert.equal(wrongTurn.code, 'IMAGEGEN_INVOCATION_IDENTITY_CONFLICT');
  assert.equal(sendCount, 0);
});

test('concurrent executors sharing one receipt produce only one App Server send', async (context) => {
  const fixture = await makeRealStoreFixture(context);
  let sendCount = 0;
  const makeInterruptor = () => {
    const client = {
      async interruptTurn() {
        sendCount += 1;
        return {};
      }
    };
    return createImagegenTurnInterruptor({
      manager: accountScopedManager(client),
      invocationReceiptStore: fixture.createStore(),
      projectRootIdentity: PROJECT_ROOT_IDENTITY
    });
  };
  const results = await Promise.allSettled([
    makeInterruptor().interrupt({ ...input, dispatchId: 'concurrent-interrupt-a' }),
    makeInterruptor().interrupt({ ...input, dispatchId: 'concurrent-interrupt-b' })
  ]);

  assert.equal(sendCount, 1);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  const rejected = results.find((result) => result.status === 'rejected');
  assert.equal(
    rejected.reason.code,
    'IMAGEGEN_INVOCATION_INTERRUPT_RECONCILIATION_REQUIRED'
  );
});
