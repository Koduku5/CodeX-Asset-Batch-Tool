import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import {
  CLAIM_FENCE_FIELDS,
  CLAIM_STABLE_STATES,
  ClaimFenceRetiredError
} from '../engine/scripts/lib/imagegen-claim-contract.mjs';
import {
  IMAGEGEN_PROJECT_CLAIM_JOURNAL_MAX_PHASE_EVIDENCE_BYTES,
  ImagegenProjectClaimJournalError,
  createImagegenProjectClaimJournal,
  normalizeImagegenProjectClaimJournalV1
} from '../src/server/imagegen-project-claim-journal.mjs';
import { writeJsonFileAtomic } from '../src/server/storage/atomic-json-file.mjs';

const execFileAsync = promisify(execFile);
const BASE_TIME = Date.parse('2026-08-28T02:00:00.000Z');

const baseFence = (overrides = {}) => ({
  projectId: 'project-a',
  lane: 'generation',
  executionId: 'execution-a',
  slot: 1,
  claimId: 'claim-a',
  nonce: 'nonce-a',
  fenceEpoch: 0,
  runtimeGeneration: 'a'.repeat(32),
  ...overrides
});

const initialization = (overrides = {}) => ({
  queueItemKey: 'asset:character:alice',
  fence: baseFence(),
  promptSha256: 'b'.repeat(64),
  sourceImageFingerprint: null,
  referenceFingerprints: [{ sha256: 'c'.repeat(64), byteLength: 123 }],
  ...overrides
});

const makeClock = () => {
  let milliseconds = BASE_TIME;
  return Object.freeze({
    now: () => new Date(milliseconds),
    iso: () => new Date(milliseconds).toISOString(),
    set: (next) => { milliseconds = next; },
    advance: (amount = 1) => { milliseconds += amount; }
  });
};

const diagnostic = (clock, overrides = {}) => ({
  reasonCode: 'WORKER_TRANSIENT_FAILURE',
  message: 'worker will be reconciled before the next claim action',
  observedAt: clock.iso(),
  ...overrides
});

const makeFixture = async (context, {
  clock = makeClock(),
  countWrites = true,
  projectId = 'project-a',
  projectRootIdentity = '7:42:123456789',
  lane = 'generation'
} = {}) => {
  const createdRoot = await mkdtemp(path.join(os.tmpdir(), 'ka-project-claim-journal-'));
  const root = await realpath(createdRoot);
  context.after(() => rm(root, { recursive: true, force: true }));
  const journalFile = path.join(root, 'cache', `${lane}.claim-journal.v1.json`);
  const writes = { count: 0 };
  const writeJsonFileAtomicImpl = countWrites
    ? async (...args) => {
        writes.count += 1;
        return writeJsonFileAtomic(...args);
      }
    : writeJsonFileAtomic;
  const store = createImagegenProjectClaimJournal({
    journalFile,
    projectId,
    projectRootIdentity,
    lane,
    now: clock.now,
    writeJsonFileAtomicImpl
  });
  return {
    root,
    journalFile,
    projectId,
    projectRootIdentity,
    lane,
    store,
    clock,
    writes
  };
};

const advanceTo = async (store, fence, targetState) => {
  const targetRank = CLAIM_STABLE_STATES.indexOf(targetState);
  for (const stableState of CLAIM_STABLE_STATES.slice(1, targetRank + 1)) {
    await store.advanceStable(fence, stableState, { phase: stableState });
  }
};

const expectCode = (code) => (error) => {
  assert.equal(error?.code, code);
  return true;
};

test('initializes one strict version-1 journal and returns deeply frozen snapshots', async (context) => {
  const fixture = await makeFixture(context);
  const input = initialization({
    sourceImageFingerprint: { z: 2, a: 1 },
    referenceFingerprints: [{ byteLength: 123, sha256: 'c'.repeat(64) }]
  });

  const first = await fixture.store.initializeClaim(input);
  const replay = await fixture.store.initializeClaim(input);
  const inspected = await fixture.store.inspect(input.fence);
  const listed = await fixture.store.list();
  const persisted = JSON.parse(await readFile(fixture.journalFile, 'utf8'));

  assert.equal(fixture.writes.count, 1, 'idempotent initialize must be a zero-write replay');
  assert.deepEqual(replay, first);
  assert.deepEqual(inspected, first);
  assert.deepEqual(listed, [first]);
  assert.equal(persisted.version, 1);
  assert.deepEqual(Object.keys(persisted), [
    'version',
    'projectId',
    'projectRootIdentity',
    'lane',
    'createdAt',
    'updatedAt',
    'claims'
  ]);
  assert.deepEqual(Object.keys(persisted.claims[0]), [
    'queueItemKey',
    'fence',
    'state',
    'promptSha256',
    'sourceImageFingerprint',
    'referenceFingerprints',
    'createdAt',
    'updatedAt',
    'overlayDiagnostic',
    'phaseEvidence'
  ]);
  assert.deepEqual(Object.keys(persisted.claims[0].fence), CLAIM_FENCE_FIELDS);
  assert.deepEqual(persisted.claims[0].sourceImageFingerprint, { a: 1, z: 2 });
  assert.deepEqual(first.state, { version: 1, stableState: 'claimed', overlay: null });
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.fence), true);
  assert.equal(Object.isFrozen(first.state), true);
  assert.equal(Object.isFrozen(first.referenceFingerprints), true);
  assert.equal(Object.isFrozen(listed), true);
  assert.equal(Object.isFrozen(listed[0].sourceImageFingerprint), true);
  assert.equal(Object.isFrozen(fixture.store), true);
  assert.equal(Object.hasOwn(fixture.store, 'publish'), false);
  assert.equal(Object.hasOwn(fixture.store, 'recordReceipt'), false);
});

test('constructor accepts only canonical absolute journal files and fixes project scope', async (context) => {
  const fixture = await makeFixture(context);
  assert.throws(
    () => createImagegenProjectClaimJournal({
      journalFile: 'relative.json',
      projectId: fixture.projectId,
      projectRootIdentity: fixture.projectRootIdentity,
      lane: fixture.lane
    }),
    /absolute canonical file path/u
  );
  const nonCanonical = `${fixture.root}${path.sep}nested${path.sep}..${path.sep}journal.json`;
  assert.throws(
    () => createImagegenProjectClaimJournal({
      journalFile: nonCanonical,
      projectId: fixture.projectId,
      projectRootIdentity: fixture.projectRootIdentity,
      lane: fixture.lane
    }),
    /canonical/u
  );

  await fixture.store.initializeClaim(initialization());
  const wrongRoot = createImagegenProjectClaimJournal({
    journalFile: fixture.journalFile,
    projectId: fixture.projectId,
    projectRootIdentity: '7:42:different-root',
    lane: fixture.lane
  });
  await assert.rejects(
    wrongRoot.list(),
    expectCode('IMAGEGEN_PROJECT_CLAIM_JOURNAL_SCOPE_CONFLICT')
  );
  assert.equal(fixture.writes.count, 1);
});

test('initialize is immutable and enforces one active queue item and execution slot', async (context) => {
  const { store, clock, writes } = await makeFixture(context);
  const firstInput = initialization();
  await store.initializeClaim(firstInput);

  await assert.rejects(
    store.initializeClaim(initialization({ promptSha256: 'd'.repeat(64) })),
    expectCode('IMAGEGEN_PROJECT_CLAIM_INITIALIZATION_CONFLICT')
  );
  await assert.rejects(
    store.initializeClaim(initialization({
      fence: baseFence({
        executionId: 'execution-b',
        slot: 2,
        claimId: 'claim-b',
        nonce: 'nonce-b',
        fenceEpoch: 1,
        runtimeGeneration: 'b'.repeat(32)
      })
    })),
    expectCode('IMAGEGEN_PROJECT_CLAIM_QUEUE_ITEM_BUSY')
  );
  await assert.rejects(
    store.initializeClaim(initialization({
      queueItemKey: 'asset:character:bob',
      fence: baseFence({
        claimId: 'claim-c',
        nonce: 'nonce-c',
        fenceEpoch: 1,
        runtimeGeneration: 'c'.repeat(32)
      })
    })),
    expectCode('IMAGEGEN_PROJECT_CLAIM_EXECUTION_SLOT_BUSY')
  );
  assert.equal(writes.count, 1);

  const retired = await store.retire(firstInput.fence, diagnostic(clock, {
    reasonCode: 'USER_DISCARDED',
    message: 'old claim explicitly retired'
  }));
  assert.equal(retired.state.overlay, 'retired');
  const replacementFence = baseFence({
    claimId: 'claim-replacement',
    nonce: 'nonce-replacement',
    fenceEpoch: 1,
    runtimeGeneration: 'd'.repeat(32)
  });
  const replacement = await store.initializeClaim(initialization({ fence: replacementFence }));
  assert.equal(replacement.queueItemKey, firstInput.queueItemKey);
  assert.equal(replacement.fence.executionId, firstInput.fence.executionId);
  assert.equal(replacement.fence.slot, firstInput.fence.slot);
  assert.equal((await store.list()).length, 2, 'terminal history must be retained');

  await assert.rejects(
    store.initializeClaim(initialization({
      queueItemKey: 'asset:character:carol',
      fence: baseFence({
        executionId: 'execution-c',
        slot: 3,
        claimId: 'claim-nonce-reuse',
        nonce: firstInput.fence.nonce,
        fenceEpoch: 2,
        runtimeGeneration: 'e'.repeat(32)
      })
    })),
    expectCode('IMAGEGEN_PROJECT_CLAIM_INITIALIZATION_CONFLICT')
  );
});

test('every one of the eight stale fence fields fails CAS before any write', async (context) => {
  const { store, journalFile, writes } = await makeFixture(context);
  const fence = baseFence();
  await store.initializeClaim(initialization({ fence }));
  const before = await readFile(journalFile, 'utf8');
  const changes = {
    projectId: 'project-b',
    lane: 'gallery-revision',
    executionId: 'execution-b',
    slot: 2,
    claimId: 'claim-b',
    nonce: 'nonce-b',
    fenceEpoch: 1,
    runtimeGeneration: 'f'.repeat(32)
  };

  for (const field of CLAIM_FENCE_FIELDS) {
    await assert.rejects(
      store.advanceStable(
        { ...fence, [field]: changes[field] },
        'invocation_registered',
        { phase: 'must-not-write' }
      ),
      (error) => {
        assert.ok(error instanceof ClaimFenceRetiredError);
        assert.equal(error.code, 'CLAIM_RETIRED');
        assert.deepEqual(error.mismatchedFields, [field]);
        return true;
      },
      `changed ${field}`
    );
  }
  assert.equal(writes.count, 1);
  assert.equal(await readFile(journalFile, 'utf8'), before);
  assert.equal((await store.inspect(fence)).state.stableState, 'claimed');
});

test('stable phases advance one step, preserve immutable evidence, and replay without writes', async (context) => {
  const { store, writes } = await makeFixture(context);
  const fence = baseFence();
  await store.initializeClaim(initialization({ fence }));

  await assert.rejects(
    store.advanceStable(fence, 'turn_started', { phase: 'jump' }),
    expectCode('CLAIM_STATE_TRANSITION_INVALID')
  );
  const registered = await store.advanceStable(
    fence,
    'invocation_registered',
    { threadIdSha256: '1'.repeat(64) }
  );
  const writesAfterAdvance = writes.count;
  const replay = await store.advanceStable(
    fence,
    'invocation_registered',
    { threadIdSha256: '1'.repeat(64) }
  );
  assert.deepEqual(replay, registered);
  assert.equal(writes.count, writesAfterAdvance);
  assert.equal(registered.phaseEvidence.length, 1);
  assert.deepEqual(registered.phaseEvidence[0], {
    stableState: 'invocation_registered',
    evidenceSummary: { threadIdSha256: '1'.repeat(64) },
    observedAt: registered.updatedAt
  });
  assert.equal(Object.isFrozen(registered.phaseEvidence[0].evidenceSummary), true);

  await assert.rejects(
    store.advanceStable(fence, 'invocation_registered', { threadIdSha256: '2'.repeat(64) }),
    expectCode('IMAGEGEN_PROJECT_CLAIM_PHASE_EVIDENCE_CONFLICT')
  );
  await assert.rejects(
    store.advanceStable(fence, 'claimed', { phase: 'rollback' }),
    expectCode('CLAIM_STATE_TRANSITION_INVALID')
  );
  assert.equal(writes.count, writesAfterAdvance);
});

test('retry/environment overlays clear explicitly while protected overlays cannot be generalized away', async (context) => {
  const { store, clock, writes } = await makeFixture(context);
  const fence = baseFence();
  await store.initializeClaim(initialization({ fence }));
  await advanceTo(store, fence, 'turn_started');
  const retryDiagnostic = diagnostic(clock);

  const waiting = await store.applyOverlay(fence, 'retry_wait', retryDiagnostic);
  assert.equal(waiting.state.stableState, 'turn_started');
  assert.equal(waiting.state.overlay, 'retry_wait');
  assert.deepEqual(waiting.overlayDiagnostic, retryDiagnostic);
  const writesAfterWaiting = writes.count;
  assert.deepEqual(
    await store.applyOverlay(fence, 'retry_wait', retryDiagnostic),
    waiting
  );
  assert.equal(writes.count, writesAfterWaiting);

  const cleared = await store.clearRecoverableOverlay(fence);
  assert.equal(cleared.state.overlay, null);
  assert.equal(cleared.overlayDiagnostic, null);
  const writesAfterClear = writes.count;
  await store.clearRecoverableOverlay(fence);
  assert.equal(writes.count, writesAfterClear, 'stale clear must be zero-write');

  const protectedClaim = await store.applyOverlay(
    fence,
    'integrity_blocked',
    diagnostic(clock, {
      reasonCode: 'PNG_SHA256_CONFLICT',
      message: 'formal output hash differs'
    })
  );
  assert.equal(protectedClaim.state.overlay, 'integrity_blocked');
  const writesBeforeForbiddenClear = writes.count;
  await assert.rejects(
    store.clearRecoverableOverlay(fence),
    expectCode('IMAGEGEN_PROJECT_CLAIM_OVERLAY_CLEAR_FORBIDDEN')
  );
  await assert.rejects(
    store.applyOverlay(fence, 'environment_blocked', diagnostic(clock)),
    expectCode('CLAIM_STATE_OVERLAY_TRANSITION_INVALID')
  );
  assert.equal(writes.count, writesBeforeForbiddenClear);

  const retirementDiagnostic = diagnostic(clock, {
    reasonCode: 'QUARANTINE_DISCARDED',
    message: 'blocked claim explicitly retired after evidence disposition'
  });
  const retired = await store.retire(fence, retirementDiagnostic);
  assert.equal(retired.state.overlay, 'retired');
  const writesAfterRetire = writes.count;
  await store.retire(fence, retirementDiagnostic);
  assert.equal(writes.count, writesAfterRetire, 'stale retire must be zero-write');
  await assert.rejects(
    store.retire(fence, { ...retirementDiagnostic, message: 'different retirement' }),
    expectCode('CLAIM_RETIRED')
  );
  assert.equal(writes.count, writesAfterRetire);
});

test('failed_retryable is permitted only before image_started and is never generally clearable', async (context) => {
  const first = await makeFixture(context);
  await first.store.initializeClaim(initialization());
  const retryable = await first.store.applyOverlay(
    baseFence(),
    'failed_retryable',
    diagnostic(first.clock, {
      reasonCode: 'PRE_DISPATCH_FAILURE',
      message: 'no ImageGen item was started'
    })
  );
  assert.equal(retryable.state.overlay, 'failed_retryable');
  await assert.rejects(
    first.store.clearRecoverableOverlay(baseFence()),
    expectCode('IMAGEGEN_PROJECT_CLAIM_OVERLAY_CLEAR_FORBIDDEN')
  );

  const second = await makeFixture(context);
  await second.store.initializeClaim(initialization());
  await advanceTo(second.store, baseFence(), 'image_started');
  const beforeWrites = second.writes.count;
  await assert.rejects(
    second.store.applyOverlay(
      baseFence(),
      'failed_retryable',
      diagnostic(second.clock, {
        reasonCode: 'POST_IMAGE_FAILURE',
        message: 'an image item already started'
      })
    ),
    expectCode('CLAIM_REQUEUE_FORBIDDEN')
  );
  assert.equal(second.writes.count, beforeWrites);
  assert.equal((await second.store.inspect(baseFence())).state.stableState, 'image_started');
});

test('publishing cannot retire, completed is terminal, and stale terminal calls are zero-write', async (context) => {
  const { store, clock, writes, journalFile } = await makeFixture(context);
  const fence = baseFence();
  await store.initializeClaim(initialization({ fence }));
  await advanceTo(store, fence, 'publishing');
  const beforeRetire = await readFile(journalFile, 'utf8');
  const writesAtPublishing = writes.count;
  await assert.rejects(
    store.retire(fence, diagnostic(clock, {
      reasonCode: 'CANCEL_DEADLINE',
      message: 'publishing cannot be discarded by cancellation'
    })),
    expectCode('CLAIM_PUBLISHING_RECOVERY_REQUIRED')
  );
  assert.equal(writes.count, writesAtPublishing);
  assert.equal(await readFile(journalFile, 'utf8'), beforeRetire);

  const completed = await store.advanceStable(fence, 'completed', { phase: 'completed' });
  assert.equal(completed.state.stableState, 'completed');
  const writesAtCompletion = writes.count;
  await store.advanceStable(fence, 'completed', { phase: 'completed' });
  await store.clearRecoverableOverlay(fence);
  await assert.rejects(
    store.applyOverlay(fence, 'failed_retryable', diagnostic(clock)),
    expectCode('CLAIM_STATE_TERMINAL')
  );
  await assert.rejects(
    store.retire(fence, diagnostic(clock)),
    expectCode('CLAIM_STATE_TERMINAL')
  );
  assert.equal(writes.count, writesAtCompletion);
});

test('clock rollback fails closed without rewriting journal time or claim state', async (context) => {
  const { store, clock, writes, journalFile } = await makeFixture(context);
  await store.initializeClaim(initialization());
  const before = await readFile(journalFile, 'utf8');
  clock.set(BASE_TIME - 1);
  await assert.rejects(
    store.advanceStable(baseFence(), 'invocation_registered', { phase: 'clock-rollback' }),
    expectCode('IMAGEGEN_PROJECT_CLAIM_JOURNAL_CLOCK_ROLLBACK')
  );
  assert.equal(writes.count, 1);
  assert.equal(await readFile(journalFile, 'utf8'), before);
});

test('strict stored schema rejects corruption, old versions, unknown keys, and scope tampering', async (context) => {
  const fixture = await makeFixture(context);
  await fixture.store.initializeClaim(initialization());
  const original = JSON.parse(await readFile(fixture.journalFile, 'utf8'));

  await writeFile(fixture.journalFile, '{"version":1', 'utf8');
  const corruptText = await readFile(fixture.journalFile, 'utf8');
  await assert.rejects(
    fixture.store.list(),
    expectCode('IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID')
  );
  await assert.rejects(
    fixture.store.initializeClaim(initialization()),
    expectCode('IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID')
  );
  assert.equal(await readFile(fixture.journalFile, 'utf8'), corruptText);

  for (const candidate of [
    { ...original, version: 0 },
    { ...original, futureField: true },
    { ...original, projectRootIdentity: 'different-root' },
    {
      ...original,
      claims: [{ ...original.claims[0], futureClaimField: true }]
    }
  ]) {
    await writeFile(fixture.journalFile, `${JSON.stringify(candidate)}\n`, 'utf8');
    await assert.rejects(
      fixture.store.list(),
      (error) => error instanceof ImagegenProjectClaimJournalError
        && [
          'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
          'IMAGEGEN_PROJECT_CLAIM_JOURNAL_SCOPE_CONFLICT'
        ].includes(error.code)
    );
  }
});

test('phase and fingerprint evidence reject base64, oversized values, non-plain JSON, and extra fields', async (context) => {
  const fixture = await makeFixture(context);
  await fixture.store.initializeClaim(initialization());
  const writesBefore = fixture.writes.count;
  const dataUri = 'data:image/png;base64,' + 'A'.repeat(512);

  for (const evidenceSummary of [
    { result: dataUri },
    { result: 'A'.repeat(256) },
    { message: 'x'.repeat(IMAGEGEN_PROJECT_CLAIM_JOURNAL_MAX_PHASE_EVIDENCE_BYTES + 1) },
    Buffer.from('not plain JSON')
  ]) {
    await assert.rejects(
      fixture.store.advanceStable(baseFence(), 'invocation_registered', evidenceSummary),
      (error) => [
        'IMAGEGEN_PROJECT_CLAIM_EVIDENCE_BASE64_FORBIDDEN',
        'IMAGEGEN_PROJECT_CLAIM_EVIDENCE_TOO_LARGE',
        'IMAGEGEN_PROJECT_CLAIM_EVIDENCE_INVALID'
      ].includes(error?.code)
    );
  }
  await assert.rejects(
    fixture.store.applyOverlay(
      baseFence(),
      'retry_wait',
      { ...diagnostic(fixture.clock), extra: true }
    ),
    expectCode('IMAGEGEN_PROJECT_CLAIM_DIAGNOSTIC_INVALID')
  );
  assert.equal(fixture.writes.count, writesBefore);
  assert.equal((await fixture.store.inspect(baseFence())).state.stableState, 'claimed');

  const emptyFixture = await makeFixture(context);
  assert.throws(
    () => emptyFixture.store.initializeClaim(initialization({
      sourceImageFingerprint: { result: dataUri }
    })),
    expectCode('IMAGEGEN_PROJECT_CLAIM_EVIDENCE_BASE64_FORBIDDEN')
  );
  assert.throws(
    () => emptyFixture.store.initializeClaim({ ...initialization(), extra: true }),
    expectCode('IMAGEGEN_PROJECT_CLAIM_JOURNAL_INPUT_INVALID')
  );
  assert.deepEqual(await emptyFixture.store.list(), []);
});

test('normalizer validates exact persisted schema and deep-freezes independently', async (context) => {
  const fixture = await makeFixture(context);
  await fixture.store.initializeClaim(initialization());
  const value = JSON.parse(await readFile(fixture.journalFile, 'utf8'));
  const normalized = normalizeImagegenProjectClaimJournalV1(value, {
    projectId: fixture.projectId,
    projectRootIdentity: fixture.projectRootIdentity,
    lane: fixture.lane
  });
  assert.deepEqual(normalized, value);
  assert.equal(Object.isFrozen(normalized), true);
  assert.equal(Object.isFrozen(normalized.claims), true);
  assert.equal(Object.isFrozen(normalized.claims[0].phaseEvidence), true);
  value.claims[0].state = { version: 1, stableState: 'future_phase', overlay: null };
  assert.equal(normalized.claims[0].state.stableState, 'claimed');
});

const runChildInitialization = async ({
  journalFile,
  queueItemKey,
  executionId,
  slot,
  claimId,
  nonce,
  runtimeGeneration
}) => {
  const moduleUrl = new URL(
    '../src/server/imagegen-project-claim-journal.mjs',
    import.meta.url
  ).href;
  const script = `
    import { createImagegenProjectClaimJournal } from ${JSON.stringify(moduleUrl)};
    const [journalFile, queueItemKey, executionId, slotText, claimId, nonce, runtimeGeneration] = process.argv.slice(1);
    const store = createImagegenProjectClaimJournal({
      journalFile,
      projectId: 'project-a',
      projectRootIdentity: '7:42:child-process-root',
      lane: 'generation'
    });
    try {
      const claim = await store.initializeClaim({
        queueItemKey,
        fence: {
          projectId: 'project-a',
          lane: 'generation',
          executionId,
          slot: Number(slotText),
          claimId,
          nonce,
          fenceEpoch: 1,
          runtimeGeneration
        },
        promptSha256: '${'b'.repeat(64)}',
        sourceImageFingerprint: null,
        referenceFingerprints: []
      });
      process.stdout.write(JSON.stringify({ ok: true, claimId: claim.fence.claimId }));
    } catch (error) {
      process.stdout.write(JSON.stringify({ ok: false, code: error?.code ?? null }));
    }
  `;
  const { stdout } = await execFileAsync(process.execPath, [
    '--input-type=module',
    '--eval',
    script,
    journalFile,
    queueItemKey,
    executionId,
    String(slot),
    claimId,
    nonce,
    runtimeGeneration
  ], {
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true
  });
  return JSON.parse(stdout);
};

test('two real child processes competing for one queue item have exactly one durable winner', async (context) => {
  const fixture = await makeFixture(context, {
    countWrites: false,
    projectRootIdentity: '7:42:child-process-root'
  });
  const outcomes = await Promise.all([
    runChildInitialization({
      journalFile: fixture.journalFile,
      queueItemKey: 'asset:shared',
      executionId: 'execution-a',
      slot: 1,
      claimId: 'claim-child-a',
      nonce: 'nonce-child-a',
      runtimeGeneration: 'a'.repeat(32)
    }),
    runChildInitialization({
      journalFile: fixture.journalFile,
      queueItemKey: 'asset:shared',
      executionId: 'execution-b',
      slot: 2,
      claimId: 'claim-child-b',
      nonce: 'nonce-child-b',
      runtimeGeneration: 'b'.repeat(32)
    })
  ]);

  assert.equal(outcomes.filter(({ ok }) => ok).length, 1);
  assert.deepEqual(
    outcomes.filter(({ ok }) => !ok).map(({ code }) => code),
    ['IMAGEGEN_PROJECT_CLAIM_QUEUE_ITEM_BUSY']
  );
  const claims = await fixture.store.list();
  assert.equal(claims.length, 1);
  assert.equal(claims[0].fence.claimId, outcomes.find(({ ok }) => ok).claimId);
});

test('two real child processes competing for one execution slot have exactly one durable winner', async (context) => {
  const fixture = await makeFixture(context, {
    countWrites: false,
    projectRootIdentity: '7:42:child-process-root'
  });
  const outcomes = await Promise.all([
    runChildInitialization({
      journalFile: fixture.journalFile,
      queueItemKey: 'asset:a',
      executionId: 'execution-shared',
      slot: 4,
      claimId: 'claim-slot-a',
      nonce: 'nonce-slot-a',
      runtimeGeneration: 'c'.repeat(32)
    }),
    runChildInitialization({
      journalFile: fixture.journalFile,
      queueItemKey: 'asset:b',
      executionId: 'execution-shared',
      slot: 4,
      claimId: 'claim-slot-b',
      nonce: 'nonce-slot-b',
      runtimeGeneration: 'd'.repeat(32)
    })
  ]);

  assert.equal(outcomes.filter(({ ok }) => ok).length, 1);
  assert.deepEqual(
    outcomes.filter(({ ok }) => !ok).map(({ code }) => code),
    ['IMAGEGEN_PROJECT_CLAIM_EXECUTION_SLOT_BUSY']
  );
  const persisted = JSON.parse(await readFile(fixture.journalFile, 'utf8'));
  assert.equal(persisted.claims.length, 1, 'atomic lock must prevent last-writer-wins');
  assert.equal(
    persisted.claims[0].fence.claimId,
    outcomes.find(({ ok }) => ok).claimId
  );
});
