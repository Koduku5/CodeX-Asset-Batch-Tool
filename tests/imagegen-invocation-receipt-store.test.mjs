import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import {
  ImagegenInvocationReceiptError,
  createImagegenInvocationReceiptStore,
  inspectGeneratedPng
} from '../src/server/imagegen-invocation-receipt-store.mjs';
import {
  PIPELINE_LOCK_PROTOCOL_VERSION,
  releasePipelineLock
} from '../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import {
  VERIFIED_CODEX_APP_SERVER_V0150_IMAGE_GENERATION_PROTOCOL,
  collectCodexAppServerV0150ImageGenerationEvidence
} from '../src/server/codex-app-server/image-generation-evidence.mjs';
import { writeJsonFileAtomic } from '../src/server/storage/atomic-json-file.mjs';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const execFileAsync = promisify(execFile);

const identity = Object.freeze({
  projectId: 'project-a',
  projectRootIdentity: '7:42:123456789',
  lane: 'generation',
  executionId: 'execution-a',
  slot: 2,
  claimId: 'claim-a',
  nonce: 'nonce-a-12345678',
  fenceEpoch: 3,
  runtimeGeneration: 'a'.repeat(32)
});

const appServerIdentity = Object.freeze({
  threadId: 'thread-a',
  turnId: 'turn-a',
  itemId: 'item-a'
});

const collectedEvidenceFor = ({
  savedPath,
  status = 'completed',
  failure = null,
  revisedPrompt = 'Codex revised prompt\nwith a second line',
  turnStatus = status === 'completed' ? 'completed' : 'failed',
  includeTerminalSnapshot = true
} = {}) => {
  const result = savedPath === null ? '' : `data:image/png;base64,${PNG.toString('base64')}`;
  const completedItem = {
    type: 'imageGeneration',
    id: appServerIdentity.itemId,
    status,
    result,
    revisedPrompt,
    savedPath,
    failure,
    transparentBackground: false
  };
  const terminalTurn = {
    id: appServerIdentity.turnId,
    status: turnStatus,
    itemsView: 'full',
    items: [completedItem]
  };
  const snapshotInputs = includeTerminalSnapshot ? {
    turnCompletedNotification: {
      method: 'turn/completed',
      params: {
        threadId: appServerIdentity.threadId,
        turn: terminalTurn
      }
    },
    threadReadResponse: {
      thread: {
        id: appServerIdentity.threadId,
        turns: [terminalTurn]
      }
    }
  } : {};
  return collectCodexAppServerV0150ImageGenerationEvidence({
    expectedIdentity: appServerIdentity,
    protocolToken: VERIFIED_CODEX_APP_SERVER_V0150_IMAGE_GENERATION_PROTOCOL,
    startedNotification: {
      method: 'item/started',
      params: {
        threadId: appServerIdentity.threadId,
        turnId: appServerIdentity.turnId,
        startedAtMs: 1000,
        item: {
          ...completedItem,
          status: 'inProgress',
          result: '',
          revisedPrompt: null,
          savedPath: null,
          failure: null
        }
      }
    },
    completedNotification: {
      method: 'item/completed',
      params: {
        threadId: appServerIdentity.threadId,
        turnId: appServerIdentity.turnId,
        completedAtMs: 2000,
        item: completedItem
      }
    },
    ...snapshotInputs
  });
};

const initialization = (overrides = {}) => ({
  identity,
  promptSha256: 'b'.repeat(64),
  sourceImageFingerprint: null,
  referenceFingerprints: [{ sha256: 'c'.repeat(64), byteLength: 123 }],
  ...overrides
});

const makeClock = () => {
  let tick = Date.parse('2026-08-28T01:00:00.000Z');
  return () => new Date(tick++);
};

const mutationGuardFor = (targetLockPath, token) => {
  const timestamp = new Date().toISOString();
  return {
    kind: 'lock_mutation',
    key: path.basename(targetLockPath),
    protocolVersion: PIPELINE_LOCK_PROTOCOL_VERSION,
    leaseMode: 'transient',
    processId: process.pid,
    processStartTime: new Date(Date.now() - process.uptime() * 1000).toISOString(),
    host: os.hostname(),
    token,
    createdAt: timestamp,
    updatedAt: timestamp
  };
};

const assertPathMissing = async (target) => assert.rejects(
  readFile(target),
  (error) => error?.code === 'ENOENT'
);

const makeFixture = async (context, options = {}) => {
  const createdRoot = await mkdtemp(path.join(os.tmpdir(), 'ka-invocation-receipt-'));
  const root = await realpath(createdRoot);
  const receiptRoot = path.join(root, 'project-cache', 'invocations');
  const generatedImagesRoot = path.join(root, 'codex-home', 'generated_images');
  await Promise.all([
    mkdir(receiptRoot, { recursive: true }),
    mkdir(generatedImagesRoot, { recursive: true })
  ]);
  context.after(() => rm(root, { recursive: true, force: true }));
  const receiptFile = path.join(receiptRoot, 'claim-a.invocation-receipt.v1.json');
  const store = createImagegenInvocationReceiptStore({
    receiptFile,
    generatedImagesRoot,
    now: options.now ?? makeClock(),
    ...options.dependencies
  });
  return { root, receiptRoot, generatedImagesRoot, receiptFile, store };
};

const advanceToTurnStarted = async (store) => {
  await store.initializeClaim(initialization());
  await store.registerInvocation({ identity, threadId: 'thread-a' });
  await store.authorizeTurnStart({
    identity,
    threadId: 'thread-a',
    dispatchId: 'dispatch-a'
  });
  await store.bindTurn({
    identity,
    threadId: 'thread-a',
    turnId: 'turn-a',
    dispatchId: 'dispatch-a'
  });
};

const advanceToImageStarted = async (store) => {
  await advanceToTurnStarted(store);
  await store.bindImageStarted({
    identity,
    threadId: 'thread-a',
    turnId: 'turn-a',
    itemId: 'item-a'
  });
};

test('initializes one immutable version-1 receipt with the complete claim fence', async (context) => {
  const { store, receiptFile } = await makeFixture(context);

  const first = await store.initializeClaim(initialization());
  const replay = await store.initializeClaim(initialization());

  assert.equal(first.version, 1);
  assert.deepEqual(
    Object.fromEntries(Object.keys(identity).map((key) => [key, first[key]])),
    identity
  );
  assert.equal(first.state, 'claimed');
  assert.equal(first.stableState, 'claimed');
  assert.equal(first.threadId, null);
  assert.deepEqual(first.referenceFingerprints, [{ byteLength: 123, sha256: 'c'.repeat(64) }]);
  assert.deepEqual(replay, first);
  assert.deepEqual(JSON.parse(await readFile(receiptFile, 'utf8')), first);
  assert(Object.isFrozen(first));
  assert(Object.isFrozen(first.referenceFingerprints));
  assert.equal(Object.hasOwn(store, 'markCompleted'), false);
  assert.equal(Object.hasOwn(store, 'markEvidenceVerified'), false);
});

test('rejects a reused receipt path with different immutable prompt or reference evidence', async (context) => {
  const { store } = await makeFixture(context);
  await store.initializeClaim(initialization());

  await assert.rejects(
    store.initializeClaim(initialization({ promptSha256: 'd'.repeat(64) })),
    (error) => error?.code === 'IMAGEGEN_INVOCATION_RECEIPT_CONFLICT'
  );
  await assert.rejects(
    store.initializeClaim(initialization({
      referenceFingerprints: [{ sha256: 'e'.repeat(64), byteLength: 123 }]
    })),
    (error) => error?.code === 'IMAGEGEN_INVOCATION_RECEIPT_CONFLICT'
  );
});

test('cross-process initialization has one winner and never last-writer-wins', async (context) => {
  const { receiptFile, generatedImagesRoot } = await makeFixture(context);
  const moduleUrl = new URL(
    '../src/server/imagegen-invocation-receipt-store.mjs',
    import.meta.url
  ).href;
  const script = `
    import { createImagegenInvocationReceiptStore } from ${JSON.stringify(moduleUrl)};
    const [receiptFile, generatedImagesRoot, suffix] = process.argv.slice(1);
    const store = createImagegenInvocationReceiptStore({ receiptFile, generatedImagesRoot });
    const identity = {
      projectId: 'project-' + suffix,
      projectRootIdentity: '7:42:' + suffix,
      lane: 'generation',
      executionId: 'execution-' + suffix,
      slot: 1,
      claimId: 'claim-' + suffix,
      nonce: 'nonce-' + suffix + '-12345678',
      fenceEpoch: 1,
      runtimeGeneration: '${'a'.repeat(32)}'
    };
    try {
      const value = await store.initializeClaim({
        identity,
        promptSha256: '${'b'.repeat(64)}',
        sourceImageFingerprint: null,
        referenceFingerprints: []
      });
      process.stdout.write(JSON.stringify({ ok: true, projectId: value.projectId }));
    } catch (error) {
      process.stdout.write(JSON.stringify({ ok: false, code: error?.code ?? null }));
    }
  `;
  const run = (suffix) => execFileAsync(process.execPath, [
    '--input-type=module',
    '--eval',
    script,
    receiptFile,
    generatedImagesRoot,
    suffix
  ], { encoding: 'utf8' }).then(({ stdout }) => JSON.parse(stdout));

  const outcomes = await Promise.all([run('a'), run('b')]);
  assert.equal(outcomes.filter(({ ok }) => ok).length, 1);
  assert.deepEqual(
    outcomes.filter(({ ok }) => !ok).map(({ code }) => code),
    ['IMAGEGEN_INVOCATION_RECEIPT_CONFLICT']
  );
  const persisted = JSON.parse(await readFile(receiptFile, 'utf8'));
  assert.equal(persisted.projectId, outcomes.find(({ ok }) => ok).projectId);
});

test('binds thread, turn, and item monotonically before recording an inspected PNG', async (context) => {
  const { store, generatedImagesRoot } = await makeFixture(context);
  await advanceToImageStarted(store);
  const savedPath = path.join(generatedImagesRoot, 'generated-a.png');
  await writeFile(savedPath, PNG);

  const recorded = await store.recordImageCompleted({
    identity,
    evidence: collectedEvidenceFor({ savedPath })
  });

  assert.equal(recorded.state, 'image_recorded');
  assert.equal(recorded.stableState, 'image_recorded');
  assert.equal(recorded.threadId, 'thread-a');
  assert.equal(recorded.turnId, 'turn-a');
  assert.equal(recorded.itemId, 'item-a');
  assert.equal(recorded.savedPath, savedPath);
  assert.equal(recorded.pngSha256, createHash('sha256').update(PNG).digest('hex'));
  assert.equal(recorded.revisedPrompt, 'Codex revised prompt\nwith a second line');
  assert.ok(recorded.registeredAt < recorded.turnStartedAt);
  assert.ok(recorded.turnStartedAt < recorded.imageStartedAt);
  assert.ok(recorded.imageStartedAt < recorded.imageCompletedAt);
});

test('never permits a thread, turn, or item identity to be rebound', async (context) => {
  const { store } = await makeFixture(context);
  await store.initializeClaim(initialization());
  await store.registerInvocation({ identity, threadId: 'thread-a' });
  await store.authorizeTurnStart({
    identity,
    threadId: 'thread-a',
    dispatchId: 'dispatch-a'
  });

  await assert.rejects(
    store.bindTurn({
      identity,
      threadId: 'thread-b',
      turnId: 'turn-a',
      dispatchId: 'dispatch-a'
    }),
    (error) => error?.code === 'IMAGEGEN_INVOCATION_IDENTITY_CONFLICT'
  );
  await store.bindTurn({
    identity,
    threadId: 'thread-a',
    turnId: 'turn-a',
    dispatchId: 'dispatch-a'
  });
  await assert.rejects(
    store.bindImageStarted({
      identity,
      threadId: 'thread-a',
      turnId: 'turn-b',
      itemId: 'item-a'
    }),
    (error) => error?.code === 'IMAGEGEN_INVOCATION_IDENTITY_CONFLICT'
  );
});

test('requires a one-shot persisted dispatch gate before any turn can bind', async (context) => {
  const { store } = await makeFixture(context);
  await store.initializeClaim(initialization());
  await store.registerInvocation({ identity, threadId: 'thread-a' });

  await assert.rejects(
    store.bindTurn({
      identity,
      threadId: 'thread-a',
      turnId: 'turn-a',
      dispatchId: 'dispatch-a'
    }),
    (error) => error?.code === 'IMAGEGEN_INVOCATION_TURN_UNCERTAIN'
  );
  await store.authorizeTurnStart({
    identity,
    threadId: 'thread-a',
    dispatchId: 'dispatch-a'
  });
  await assert.rejects(
    store.authorizeTurnStart({
      identity,
      threadId: 'thread-a',
      dispatchId: 'dispatch-b'
    }),
    (error) => error?.code === 'IMAGEGEN_INVOCATION_TURN_RECONCILIATION_REQUIRED'
  );
});

test('restart after a possible send cannot pass the dispatch gate a second time', async (context) => {
  const fixture = await makeFixture(context);
  await fixture.store.initializeClaim(initialization());
  await fixture.store.registerInvocation({ identity, threadId: 'thread-a' });
  let sendCalls = 0;
  const dispatch = async (store) => {
    await store.authorizeTurnStart({
      identity,
      threadId: 'thread-a',
      dispatchId: 'dispatch-a'
    });
    sendCalls += 1;
  };

  await dispatch(fixture.store);
  const restarted = createImagegenInvocationReceiptStore({
    receiptFile: fixture.receiptFile,
    generatedImagesRoot: fixture.generatedImagesRoot,
    now: makeClock()
  });
  await assert.rejects(
    dispatch(restarted),
    (error) => error?.code === 'IMAGEGEN_INVOCATION_TURN_RECONCILIATION_REQUIRED'
  );
  assert.equal(sendCalls, 1);
  assert.equal((await restarted.readSnapshot()).turnId, null);
});

test('turn interrupt requires an exact persisted turn and its dispatch gate is one-shot', async (context) => {
  const { store } = await makeFixture(context);
  await store.initializeClaim(initialization());
  await store.registerInvocation({ identity, threadId: 'thread-a' });

  await assert.rejects(
    store.authorizeTurnInterrupt({
      identity,
      threadId: 'thread-a',
      turnId: 'turn-a',
      dispatchId: 'interrupt-dispatch-a'
    }),
    (error) => error?.code === 'IMAGEGEN_INVOCATION_TURN_NOT_BOUND'
  );
  await store.authorizeTurnStart({
    identity,
    threadId: 'thread-a',
    dispatchId: 'dispatch-a'
  });
  await store.bindTurn({
    identity,
    threadId: 'thread-a',
    turnId: 'turn-a',
    dispatchId: 'dispatch-a'
  });
  await assert.rejects(
    store.recordTurnInterruptOutcome({
      identity,
      threadId: 'thread-a',
      turnId: 'turn-a',
      dispatchId: 'interrupt-dispatch-a',
      outcome: 'acknowledged'
    }),
    (error) => error?.code === 'IMAGEGEN_INVOCATION_INTERRUPT_NOT_AUTHORIZED'
  );

  const authorized = await store.authorizeTurnInterrupt({
    identity,
    threadId: 'thread-a',
    turnId: 'turn-a',
    dispatchId: 'interrupt-dispatch-a'
  });
  assert.equal(authorized.state, 'turn_started');
  assert.equal(authorized.stableState, 'turn_started');
  assert.equal(authorized.turnInterruptDispatchId, 'interrupt-dispatch-a');
  assert.ok(authorized.turnInterruptRequestedAt >= authorized.turnStartedAt);
  assert.equal(authorized.turnInterruptOutcome, null);
  assert.equal(authorized.retiredAt, null);

  for (const dispatchId of ['interrupt-dispatch-a', 'interrupt-dispatch-b']) {
    await assert.rejects(
      store.authorizeTurnInterrupt({
        identity,
        threadId: 'thread-a',
        turnId: 'turn-a',
        dispatchId
      }),
      (error) => error?.code
        === 'IMAGEGEN_INVOCATION_INTERRUPT_RECONCILIATION_REQUIRED'
    );
  }
});

test('restart cannot authorize or send turn interrupt a second time', async (context) => {
  const fixture = await makeFixture(context);
  await advanceToTurnStarted(fixture.store);
  let sendCalls = 0;
  const sendInterrupt = async (store) => {
    await store.authorizeTurnInterrupt({
      identity,
      threadId: 'thread-a',
      turnId: 'turn-a',
      dispatchId: 'interrupt-restart-a'
    });
    sendCalls += 1;
  };

  await sendInterrupt(fixture.store);
  const restarted = createImagegenInvocationReceiptStore({
    receiptFile: fixture.receiptFile,
    generatedImagesRoot: fixture.generatedImagesRoot,
    now: makeClock()
  });
  await assert.rejects(
    sendInterrupt(restarted),
    (error) => error?.code === 'IMAGEGEN_INVOCATION_INTERRUPT_RECONCILIATION_REQUIRED'
  );
  assert.equal(sendCalls, 1);
  assert.equal(
    (await restarted.readSnapshot()).turnInterruptDispatchId,
    'interrupt-restart-a'
  );
});

test('turn interrupt outcome is exact, uncertain is durable, and stale evidence cannot overwrite it', async (context) => {
  const fixture = await makeFixture(context);
  await advanceToTurnStarted(fixture.store);
  await fixture.store.authorizeTurnInterrupt({
    identity,
    threadId: 'thread-a',
    turnId: 'turn-a',
    dispatchId: 'interrupt-uncertain-a'
  });

  await assert.rejects(
    fixture.store.recordTurnInterruptOutcome({
      identity: { ...identity, fenceEpoch: identity.fenceEpoch + 1 },
      threadId: 'thread-a',
      turnId: 'turn-a',
      dispatchId: 'interrupt-uncertain-a',
      outcome: 'uncertain'
    }),
    (error) => error?.code === 'CLAIM_RETIRED'
  );
  for (const [threadId, turnId] of [
    ['thread-other', 'turn-a'],
    ['thread-a', 'turn-other']
  ]) {
    await assert.rejects(
      fixture.store.recordTurnInterruptOutcome({
        identity,
        threadId,
        turnId,
        dispatchId: 'interrupt-uncertain-a',
        outcome: 'uncertain'
      }),
      (error) => error?.code === 'IMAGEGEN_INVOCATION_IDENTITY_CONFLICT'
    );
  }
  await assert.rejects(
    fixture.store.recordTurnInterruptOutcome({
      identity,
      threadId: 'thread-a',
      turnId: 'turn-a',
      dispatchId: 'interrupt-other',
      outcome: 'uncertain'
    }),
    (error) => error?.code === 'IMAGEGEN_INVOCATION_INTERRUPT_DISPATCH_MISMATCH'
  );
  await assert.rejects(
    fixture.store.recordTurnInterruptOutcome({
      identity,
      threadId: 'thread-a',
      turnId: 'turn-a',
      dispatchId: 'interrupt-uncertain-a',
      outcome: 'rejected'
    }),
    TypeError
  );

  const uncertain = await fixture.store.recordTurnInterruptOutcome({
    identity,
    threadId: 'thread-a',
    turnId: 'turn-a',
    dispatchId: 'interrupt-uncertain-a',
    outcome: 'uncertain',
    reasonCode: 'RPC_CONNECTION_CLOSED'
  });
  const observedAt = uncertain.turnInterruptObservedAt;
  assert.equal(uncertain.turnInterruptOutcome, 'uncertain');
  assert.equal(uncertain.turnInterruptReasonCode, 'RPC_CONNECTION_CLOSED');
  assert.equal(uncertain.state, 'turn_started');
  assert.equal(uncertain.retiredAt, null);

  const replay = await fixture.store.recordTurnInterruptOutcome({
    identity,
    threadId: 'thread-a',
    turnId: 'turn-a',
    dispatchId: 'interrupt-uncertain-a',
    outcome: 'uncertain',
    reasonCode: 'LATE_DIAGNOSTIC_MUST_NOT_OVERWRITE'
  });
  assert.equal(replay.turnInterruptObservedAt, observedAt);
  assert.equal(replay.turnInterruptReasonCode, 'RPC_CONNECTION_CLOSED');
  await assert.rejects(
    fixture.store.recordTurnInterruptOutcome({
      identity,
      threadId: 'thread-a',
      turnId: 'turn-a',
      dispatchId: 'interrupt-uncertain-a',
      outcome: 'acknowledged'
    }),
    (error) => error?.code === 'IMAGEGEN_INVOCATION_INTERRUPT_OUTCOME_CONFLICT'
  );

  const restarted = createImagegenInvocationReceiptStore({
    receiptFile: fixture.receiptFile,
    generatedImagesRoot: fixture.generatedImagesRoot,
    now: makeClock()
  });
  const restartedSnapshot = await restarted.readSnapshot();
  assert.equal(restartedSnapshot.turnInterruptOutcome, 'uncertain');
  assert.equal(restartedSnapshot.state, 'turn_started');
});

test('interrupt settlement does not replace image, exception, or retirement semantics', async (context) => {
  const imageFixture = await makeFixture(context);
  await advanceToImageStarted(imageFixture.store);
  await imageFixture.store.authorizeTurnInterrupt({
    identity,
    threadId: 'thread-a',
    turnId: 'turn-a',
    dispatchId: 'interrupt-image-a'
  });
  const savedPath = path.join(imageFixture.generatedImagesRoot, 'generated-interrupted.png');
  await writeFile(savedPath, PNG);
  const recorded = await imageFixture.store.recordImageCompleted({
    identity,
    evidence: collectedEvidenceFor({ savedPath })
  });
  assert.equal(recorded.state, 'image_recorded');
  assert.equal(recorded.turnInterruptOutcome, null);

  const acknowledged = await imageFixture.store.recordTurnInterruptOutcome({
    identity,
    threadId: 'thread-a',
    turnId: 'turn-a',
    dispatchId: 'interrupt-image-a',
    outcome: 'acknowledged'
  });
  assert.equal(acknowledged.state, 'image_recorded');
  assert.equal(acknowledged.stableState, 'image_recorded');
  assert.equal(acknowledged.turnInterruptOutcome, 'acknowledged');
  assert.equal(acknowledged.savedPath, savedPath);
  assert.equal(acknowledged.pngSha256, createHash('sha256').update(PNG).digest('hex'));
  assert.equal(acknowledged.retiredAt, null);

  const retired = await imageFixture.store.retire({
    identity,
    reasonCode: 'CANCEL_SETTLED',
    message: 'business claim retirement remains an explicit separate transition'
  });
  assert.equal(retired.state, 'retired');
  assert.equal(retired.stableState, 'image_recorded');
  assert.equal(retired.turnInterruptOutcome, 'acknowledged');
  assert.equal(retired.pngSha256, acknowledged.pngSha256);
  await assert.rejects(
    imageFixture.store.recordTurnInterruptOutcome({
      identity,
      threadId: 'thread-a',
      turnId: 'turn-a',
      dispatchId: 'interrupt-image-a',
      outcome: 'acknowledged'
    }),
    (error) => error?.code === 'CLAIM_RETIRED'
  );

  const exceptionFixture = await makeFixture(context);
  await advanceToTurnStarted(exceptionFixture.store);
  await exceptionFixture.store.authorizeTurnInterrupt({
    identity,
    threadId: 'thread-a',
    turnId: 'turn-a',
    dispatchId: 'interrupt-exception-a'
  });
  await exceptionFixture.store.markException({
    identity,
    state: 'integrity_blocked',
    reasonCode: 'IMAGE_IDENTITY_CONFLICT',
    message: 'interrupt acknowledgement cannot resolve an integrity conflict'
  });
  const uncertainException = await exceptionFixture.store.recordTurnInterruptOutcome({
    identity,
    threadId: 'thread-a',
    turnId: 'turn-a',
    dispatchId: 'interrupt-exception-a',
    outcome: 'uncertain'
  });
  assert.equal(uncertainException.state, 'integrity_blocked');
  assert.equal(uncertainException.stableState, 'turn_started');
  assert.equal(uncertainException.exception.reasonCode, 'IMAGE_IDENTITY_CONFLICT');
  assert.equal(uncertainException.turnInterruptOutcome, 'uncertain');
});

test('fails closed when any complete claim-fence field changes', async (context) => {
  const { store } = await makeFixture(context);
  await store.initializeClaim(initialization());

  for (const [key, value] of [
    ['projectId', 'project-b'],
    ['projectRootIdentity', '8:42:123456789'],
    ['lane', 'gallery-revision'],
    ['executionId', 'execution-b'],
    ['slot', 3],
    ['claimId', 'claim-b'],
    ['nonce', 'nonce-b-12345678'],
    ['fenceEpoch', 4],
    ['runtimeGeneration', 'f'.repeat(32)]
  ]) {
    await assert.rejects(
      store.registerInvocation({ identity: { ...identity, [key]: value }, threadId: 'thread-a' }),
      (error) => error?.code === 'CLAIM_RETIRED',
      `changed ${key} must be fenced`
    );
  }
  assert.equal((await store.readSnapshot()).state, 'claimed');
});

test('persists turn/start uncertainty without inventing a turn or resending', async (context) => {
  const { store } = await makeFixture(context);
  await store.initializeClaim(initialization());
  await store.registerInvocation({ identity, threadId: 'thread-a' });
  const proof = {
    identity,
    threadId: 'thread-a',
    dispatchId: 'dispatch-a',
    lifecycleState: 'turn_start_uncertain',
    failureCode: 'RPC_CONNECTION_CLOSED',
    requestId: 19,
    runtimeGeneration: identity.runtimeGeneration,
    connectionEpoch: 7
  };

  await store.authorizeTurnStart({
    identity,
    threadId: 'thread-a',
    dispatchId: 'dispatch-a'
  });
  await assert.rejects(
    store.authorizeTurnStart({
      identity,
      threadId: 'thread-a',
      dispatchId: 'dispatch-a'
    }),
    (error) => error?.code === 'IMAGEGEN_INVOCATION_TURN_RECONCILIATION_REQUIRED'
  );
  await store.protectUncertainTurnStart(proof);
  await store.protectUncertainTurnStart(proof);
  const protectedReceipt = await store.readSnapshot();
  assert.equal(protectedReceipt.state, 'invocation_registered');
  assert.equal(protectedReceipt.turnId, null);
  assert.equal(protectedReceipt.turnStartProtection.lifecycleState, 'turn_start_uncertain');

  await store.bindTurn({
    identity,
    threadId: 'thread-a',
    turnId: 'turn-reconciled',
    dispatchId: 'dispatch-a'
  });
  const reconciled = await store.readSnapshot();
  assert.equal(reconciled.state, 'turn_started');
  assert.equal(reconciled.turnId, 'turn-reconciled');
  assert.equal(reconciled.turnStartProtection.requestId, 19);
});

test('accepts only audited exact-identity completion evidence and rejects failed items', async (context) => {
  const { store, generatedImagesRoot } = await makeFixture(context);
  await advanceToImageStarted(store);
  const savedPath = path.join(generatedImagesRoot, 'generated-a.png');
  await writeFile(savedPath, PNG);
  const evidence = collectedEvidenceFor({ savedPath });

  await assert.rejects(
    store.recordImageCompleted({
      identity,
      evidence: { ...evidence, threadId: 'thread-other' }
    }),
    (error) => error?.code === 'CODEX_IMAGEGEN_EVIDENCE_PROVENANCE_REQUIRED'
  );
  await assert.rejects(
    store.recordImageCompleted({
      identity,
      evidence: { ...evidence, result: 'caller-injected-result' }
    }),
    (error) => error?.code === 'CODEX_IMAGEGEN_EVIDENCE_PROVENANCE_REQUIRED'
  );
  await assert.rejects(
    store.recordImageCompleted({
      identity,
      evidence: structuredClone(evidence)
    }),
    (error) => error?.code === 'CODEX_IMAGEGEN_EVIDENCE_PROVENANCE_REQUIRED'
  );
  await assert.rejects(
    store.recordImageCompleted({
      identity,
      evidence: collectedEvidenceFor({ savedPath, includeTerminalSnapshot: false })
    }),
    (error) => error?.code === 'IMAGEGEN_INVOCATION_COMPLETION_UNUSABLE'
  );
  await assert.rejects(
    store.recordImageCompleted({
      identity,
      evidence: collectedEvidenceFor({
        savedPath: null,
        status: 'failed',
        failure: {
          type: 'usageLimitExceeded',
          limitId: 'image_generation'
        }
      })
    }),
    (error) => error?.code === 'IMAGEGEN_INVOCATION_COMPLETION_UNUSABLE'
  );
  assert.equal((await store.readSnapshot()).state, 'image_started');
});

test('generated PNG inspection rejects files outside generated_images and non-PNG bytes', async (context) => {
  const { root, generatedImagesRoot } = await makeFixture(context);
  const outside = path.join(root, 'outside.png');
  const fake = path.join(generatedImagesRoot, 'fake.png');
  await Promise.all([writeFile(outside, PNG), writeFile(fake, Buffer.from('not a png'))]);

  await assert.rejects(
    inspectGeneratedPng({ generatedImagesRoot, savedPath: outside }),
    (error) => error?.code === 'IMAGEGEN_SAVED_PATH_UNSAFE'
  );
  await assert.rejects(
    inspectGeneratedPng({ generatedImagesRoot, savedPath: fake }),
    (error) => error?.code === 'IMAGEGEN_SAVED_PATH_UNSAFE'
  );
});

test('exception states preserve the last stable phase and require explicit retirement', async (context) => {
  const { store } = await makeFixture(context);
  await store.initializeClaim(initialization());
  await store.registerInvocation({ identity, threadId: 'thread-a' });

  const blocked = await store.markException({
    identity,
    state: 'integrity_blocked',
    reasonCode: 'PROMPT_EVIDENCE_MISMATCH',
    message: 'actual prompt evidence does not match the registered prompt hash'
  });
  assert.equal(blocked.state, 'integrity_blocked');
  assert.equal(blocked.stableState, 'invocation_registered');
  await assert.rejects(
    store.bindTurn({
      identity,
      threadId: 'thread-a',
      turnId: 'turn-a',
      dispatchId: 'dispatch-a'
    }),
    (error) => error?.code === 'IMAGEGEN_INVOCATION_STATE_CONFLICT'
  );

  const retired = await store.retire({
    identity,
    reasonCode: 'USER_DISCARDED',
    message: 'user discarded the quarantined result'
  });
  assert.equal(retired.state, 'retired');
  assert.equal(retired.stableState, 'invocation_registered');
  assert.equal(retired.retiredAt, retired.retirement.observedAt);
  assert.equal(retired.exception.reasonCode, 'PROMPT_EVIDENCE_MISMATCH');
  assert.equal(retired.retirement.reasonCode, 'USER_DISCARDED');
  await assert.rejects(
    store.registerInvocation({ identity, threadId: 'thread-a' }),
    (error) => error?.code === 'CLAIM_RETIRED'
  );
});

test('a corrupt or unknown-field receipt is rejected instead of normalized permissively', async (context) => {
  const { store, receiptFile } = await makeFixture(context);
  const receipt = await store.initializeClaim(initialization());
  const missingInterruptGateField = structuredClone(receipt);
  delete missingInterruptGateField.turnInterruptDispatchId;
  await writeFile(receiptFile, `${JSON.stringify(missingInterruptGateField)}\n`, 'utf8');

  await assert.rejects(
    store.readSnapshot(),
    (error) => error?.code === 'IMAGEGEN_INVOCATION_RECEIPT_INVALID'
  );

  await writeFile(receiptFile, `${JSON.stringify({ ...receipt, adoptedWithoutProof: true })}\n`, 'utf8');

  await assert.rejects(
    store.readSnapshot(),
    (error) => error?.code === 'IMAGEGEN_INVOCATION_RECEIPT_INVALID'
  );
});

test('committed receipt retries one short mutation-guard release conflict with the same token', async (context) => {
  let mutationGuardPath = null;
  let acquiredToken = null;
  let releaseClock = 10_000;
  const releaseExpectedValues = [];
  const releaseDelays = [];
  const busy = Object.assign(new Error('injected receipt mutation guard contention'), {
    code: 'PIPELINE_LOCKED'
  });
  const { store, receiptFile } = await makeFixture(context, {
    dependencies: {
      writeJsonFileAtomicImpl: async (...args) => {
        await writeJsonFileAtomic(...args);
        const targetLockPath = `${args[0]}.lock`;
        acquiredToken = JSON.parse(await readFile(targetLockPath, 'utf8')).token;
        mutationGuardPath = path.join(path.dirname(targetLockPath), '.pipeline.mutation.lock');
        await writeFile(
          mutationGuardPath,
          `${JSON.stringify(mutationGuardFor(targetLockPath, 'receipt-contender-token'))}\n`,
          'utf8'
        );
      },
      lockReleaseNow: () => releaseClock,
      lockReleaseWaitImpl: async (milliseconds) => {
        releaseDelays.push(milliseconds);
        releaseClock += milliseconds;
        await rm(mutationGuardPath);
      },
      releasePipelineLockImpl: async (lockPath, expected) => {
        releaseExpectedValues.push(expected);
        if (releaseExpectedValues.length === 1) {
          const guard = JSON.parse(await readFile(mutationGuardPath, 'utf8'));
          assert.equal(guard.kind, 'lock_mutation');
          assert.equal(guard.key, path.basename(lockPath));
          throw busy;
        }
        return releasePipelineLock(lockPath, expected);
      }
    }
  });

  const result = await store.initializeClaim(initialization());
  const persisted = JSON.parse(await readFile(receiptFile, 'utf8'));
  const targetLockPath = `${receiptFile}.lock`;

  assert.equal(result.claimId, identity.claimId);
  assert.equal(persisted.claimId, identity.claimId);
  assert.equal(releaseExpectedValues.length, 2);
  assert.strictEqual(releaseExpectedValues[1], releaseExpectedValues[0]);
  assert.deepEqual(releaseExpectedValues.map(({ token }) => token), [acquiredToken, acquiredToken]);
  assert.deepEqual(releaseDelays, [25]);
  await Promise.all([
    assertPathMissing(targetLockPath),
    assertPathMissing(mutationGuardPath)
  ]);
});

test('receipt busy release exhaustion is explicit, bounded, and preserves the last cause', async (context) => {
  let acquiredToken = null;
  let releaseClock = 20_000;
  let releaseCalls = 0;
  const releaseDelays = [];
  const busyErrors = Array.from({ length: 3 }, (_, index) => Object.assign(
    new Error(`injected receipt release busy ${index + 1}`),
    { code: 'PIPELINE_LOCKED' }
  ));
  const { store, receiptFile } = await makeFixture(context, {
    dependencies: {
      writeJsonFileAtomicImpl: async (...args) => {
        await writeJsonFileAtomic(...args);
        acquiredToken = JSON.parse(await readFile(`${args[0]}.lock`, 'utf8')).token;
      },
      lockReleaseNow: () => releaseClock,
      lockReleaseWaitImpl: async (milliseconds) => {
        releaseDelays.push(milliseconds);
        releaseClock += milliseconds;
      },
      releasePipelineLockImpl: async (_lockPath, expected) => {
        assert.equal(expected.token, acquiredToken);
        throw busyErrors[releaseCalls++];
      }
    }
  });
  const targetLockPath = `${receiptFile}.lock`;

  try {
    await assert.rejects(
      store.initializeClaim(initialization()),
      (error) => {
        assert.ok(error instanceof ImagegenInvocationReceiptError);
        assert.equal(error.code, 'IMAGEGEN_INVOCATION_RECEIPT_RELEASE_UNCERTAIN');
        assert.strictEqual(error.cause, busyErrors[2]);
        assert.deepEqual(error.details, {
          attempts: 3,
          retryWindowMs: 500,
          targetPathSha256: createHash('sha256').update(targetLockPath).digest('hex'),
          tokenSha256: createHash('sha256').update(acquiredToken).digest('hex')
        });
        return true;
      }
    );
  } finally {
    if (acquiredToken !== null) {
      await releasePipelineLock(targetLockPath, { token: acquiredToken });
    }
  }

  assert.equal(releaseCalls, 3);
  assert.deepEqual(releaseDelays, [25, 50]);
  assert.equal(JSON.parse(await readFile(receiptFile, 'utf8')).claimId, identity.claimId);
});

test('receipt release does not retry or wrap a non-busy error', async (context) => {
  let acquiredToken = null;
  let releaseCalls = 0;
  let releaseWaits = 0;
  const nonBusy = Object.assign(new Error('injected receipt release I/O failure'), { code: 'EIO' });
  const { store, receiptFile } = await makeFixture(context, {
    dependencies: {
      writeJsonFileAtomicImpl: async (...args) => {
        await writeJsonFileAtomic(...args);
        acquiredToken = JSON.parse(await readFile(`${args[0]}.lock`, 'utf8')).token;
      },
      lockReleaseWaitImpl: async () => { releaseWaits += 1; },
      releasePipelineLockImpl: async () => {
        releaseCalls += 1;
        throw nonBusy;
      }
    }
  });
  const targetLockPath = `${receiptFile}.lock`;

  try {
    await assert.rejects(
      store.initializeClaim(initialization()),
      (error) => {
        assert.strictEqual(error, nonBusy);
        return true;
      }
    );
  } finally {
    if (acquiredToken !== null) {
      await releasePipelineLock(targetLockPath, { token: acquiredToken });
    }
  }

  assert.equal(releaseCalls, 1);
  assert.equal(releaseWaits, 0);
  assert.equal(JSON.parse(await readFile(receiptFile, 'utf8')).claimId, identity.claimId);
});
