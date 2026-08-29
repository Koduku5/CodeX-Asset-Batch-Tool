import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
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
  PIPELINE_LOCK_PROTOCOL_VERSION,
  releasePipelineLock
} from '../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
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

const makeFixture = async (context, {
  clock = makeClock(),
  countWrites = true,
  writeJsonFileAtomicOverride = null,
  verifyIntegrityResolutionVerdict = (value) => value,
  syncDirectoryImpl = async () => true,
  lockDependencies = {},
  projectId = 'project-a',
  projectRootIdentity = '7:42:123456789',
  lane = 'generation'
} = {}) => {
  const createdRoot = await mkdtemp(path.join(os.tmpdir(), 'ka-project-claim-journal-'));
  const root = await realpath(createdRoot);
  context.after(() => rm(root, { recursive: true, force: true }));
  const journalFile = path.join(root, 'cache', `${lane}.claim-journal.v1.json`);
  const writes = { count: 0 };
  const durableWriter = writeJsonFileAtomicOverride ?? writeJsonFileAtomic;
  const writeJsonFileAtomicImpl = countWrites
    ? async (...args) => {
        writes.count += 1;
        return durableWriter(...args);
      }
    : durableWriter;
  const store = createImagegenProjectClaimJournal({
    journalFile,
    projectId,
    projectRootIdentity,
    lane,
    now: clock.now,
    verifyIntegrityResolutionVerdict,
    syncDirectoryImpl,
    writeJsonFileAtomicImpl,
    ...lockDependencies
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

const deriveIntegrityBlockIdForTest = ({ fence, diagnostic, ordinal }) => (
  createHash('sha256').update(JSON.stringify({
    version: 1,
    fence,
    diagnostic,
    ordinal
  })).digest('hex')
);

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
    'integrityBlockId',
    'phaseEvidence',
    'integrityDispositions',
    'replacementOf'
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

test('inspect distinguishes a missing journal from a stale expected fence', async (context) => {
  const fixture = await makeFixture(context);
  assert.equal(await fixture.store.inspect(baseFence()), null);
  await fixture.store.initializeClaim(initialization());
  await assert.rejects(
    fixture.store.inspect(baseFence({ claimId: 'stale-claim-id' })),
    (error) => {
      assert.ok(error instanceof ClaimFenceRetiredError);
      assert.deepEqual(error.mismatchedFields, ['claimId']);
      return true;
    }
  );
  await assert.rejects(
    fixture.store.inspect(baseFence({
      executionId: 'unknown-execution',
      claimId: 'unknown-claim',
      nonce: 'unknown-nonce'
    })),
    expectCode('CLAIM_RETIRED')
  );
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
  await assert.rejects(
    store.retire(fence, retirementDiagnostic),
    expectCode('IMAGEGEN_PROJECT_CLAIM_INTEGRITY_DISPOSITION_REQUIRED')
  );
  const discarded = await store.discardIntegrityBlock(fence, {
    action: 'discard_quarantined_result',
    expectedBlockId: protectedClaim.integrityBlockId,
    requeue: false,
    retirementDiagnostic,
    evidenceSummary: { disposition: 'user-confirmed-no-retry' },
    replacement: null
  });
  assert.equal(discarded.retiredClaim.state.overlay, 'retired');
  assert.equal(discarded.replacementClaim, null);
  assert.equal(discarded.retiredClaim.integrityDispositions.length, 1);
  assert.deepEqual(discarded.retiredClaim.integrityDispositions[0], {
    action: 'discard_quarantined_result',
    blockId: protectedClaim.integrityBlockId,
    blockedDiagnostic: protectedClaim.overlayDiagnostic,
    evidenceFingerprint: null,
    evidenceSummary: { disposition: 'user-confirmed-no-retry' },
    requeue: false,
    replacementFence: null,
    resolvedAt: discarded.retiredClaim.updatedAt
  });
  const writesAfterRetire = writes.count;
  await store.discardIntegrityBlock(fence, {
    action: 'discard_quarantined_result',
    expectedBlockId: protectedClaim.integrityBlockId,
    requeue: false,
    retirementDiagnostic,
    evidenceSummary: { disposition: 'user-confirmed-no-retry' },
    replacement: null
  });
  assert.equal(writes.count, writesAfterRetire, 'stale retire must be zero-write');
  await assert.rejects(
    store.discardIntegrityBlock(fence, {
      action: 'discard_quarantined_result',
      expectedBlockId: protectedClaim.integrityBlockId,
      requeue: false,
      retirementDiagnostic: { ...retirementDiagnostic, message: 'different retirement' },
      evidenceSummary: { disposition: 'user-confirmed-no-retry' },
      replacement: null
    }),
    expectCode('CLAIM_RETIRED')
  );
  assert.equal(writes.count, writesAfterRetire);
});

test('audited evidence recheck resolves integrity blocks without weakening generic clear', async (context) => {
  const { store, clock, writes } = await makeFixture(context);
  const fence = baseFence();
  await store.initializeClaim(initialization({ fence }));
  await advanceTo(store, fence, 'image_recorded');
  const blocked = await store.applyOverlay(fence, 'integrity_blocked', diagnostic(clock, {
    reasonCode: 'ITEM_IDENTITY_UNCERTAIN',
    message: 'the exact App Server item must be re-read'
  }));
  await assert.rejects(
    store.clearRecoverableOverlay(fence),
    expectCode('IMAGEGEN_PROJECT_CLAIM_OVERLAY_CLEAR_FORBIDDEN')
  );

  const resolution = {
    action: 'recheck_quarantined_result',
    expectedBlockId: blocked.integrityBlockId,
    evidenceFingerprint: '9'.repeat(64),
    evidenceSummary: {
      threadId: 'thread-a',
      turnId: 'turn-a',
      itemId: 'item-a',
      pngSha256: '8'.repeat(64)
    }
  };
  const resolved = await store.resolveIntegrityBlock(fence, resolution);
  assert.equal(resolved.state.stableState, 'image_recorded');
  assert.equal(resolved.state.overlay, null);
  assert.equal(resolved.overlayDiagnostic, null);
  assert.deepEqual(resolved.integrityDispositions, [{
    action: 'recheck_quarantined_result',
    blockId: blocked.integrityBlockId,
    blockedDiagnostic: blocked.overlayDiagnostic,
    evidenceFingerprint: resolution.evidenceFingerprint,
    evidenceSummary: resolution.evidenceSummary,
    requeue: false,
    replacementFence: null,
    resolvedAt: resolved.updatedAt
  }]);
  const writesAfterResolution = writes.count;
  await store.resolveIntegrityBlock(fence, resolution);
  assert.equal(writes.count, writesAfterResolution, 'exact recheck replay must be zero-write');
  await assert.rejects(
    store.resolveIntegrityBlock(fence, {
      ...resolution,
      evidenceFingerprint: '7'.repeat(64)
    }),
    expectCode('IMAGEGEN_PROJECT_CLAIM_INTEGRITY_RESOLUTION_INVALID')
  );
  await store.advanceStable(fence, 'staged', { phase: 'staged-after-recheck' });
});

test('integrity recheck requires a trusted server-side verdict provenance', async (context) => {
  const trustedVerdicts = new WeakSet();
  const fixture = await makeFixture(context, {
    verifyIntegrityResolutionVerdict: (value) => {
      if (!trustedVerdicts.has(value)) throw new Error('untrusted verdict');
      return value;
    }
  });
  await fixture.store.initializeClaim(initialization());
  const blocked = await fixture.store.applyOverlay(
    baseFence(),
    'integrity_blocked',
    diagnostic(fixture.clock)
  );
  const verdict = {
    action: 'recheck_quarantined_result',
    expectedBlockId: blocked.integrityBlockId,
    evidenceFingerprint: '2'.repeat(64),
    evidenceSummary: { exactEvidenceReread: true }
  };
  const writesBefore = fixture.writes.count;
  assert.throws(
    () => fixture.store.resolveIntegrityBlock(baseFence(), { ...verdict }),
    expectCode('IMAGEGEN_PROJECT_CLAIM_INTEGRITY_VERDICT_INVALID')
  );
  assert.equal(fixture.writes.count, writesBefore);
  trustedVerdicts.add(verdict);
  const resolved = await fixture.store.resolveIntegrityBlock(baseFence(), verdict);
  assert.equal(resolved.state.overlay, null);

  const unavailable = await makeFixture(context, {
    verifyIntegrityResolutionVerdict: null
  });
  await unavailable.store.initializeClaim(initialization());
  const unavailableBlocked = await unavailable.store.applyOverlay(
    baseFence(),
    'integrity_blocked',
    diagnostic(unavailable.clock)
  );
  assert.throws(
    () => unavailable.store.resolveIntegrityBlock(baseFence(), {
      ...verdict,
      expectedBlockId: unavailableBlocked.integrityBlockId
    }),
    expectCode('IMAGEGEN_PROJECT_CLAIM_INTEGRITY_VERDICT_REQUIRED')
  );
});

test('stale block recheck or discard cannot act on a later integrity block of the same claim', async (context) => {
  const { store, clock, writes, journalFile } = await makeFixture(context);
  const fence = baseFence();
  await store.initializeClaim(initialization({ fence }));
  const firstBlock = await store.applyOverlay(fence, 'integrity_blocked', diagnostic(clock, {
    reasonCode: 'FIRST_BLOCK',
    message: 'first evidence ambiguity'
  }));
  const firstResolution = {
    action: 'recheck_quarantined_result',
    expectedBlockId: firstBlock.integrityBlockId,
    evidenceFingerprint: '1'.repeat(64),
    evidenceSummary: { resolvedBlock: 'first' }
  };
  await store.resolveIntegrityBlock(fence, firstResolution);
  const secondBlock = await store.applyOverlay(fence, 'integrity_blocked', diagnostic(clock, {
    reasonCode: 'SECOND_BLOCK',
    message: 'a different later evidence ambiguity'
  }));
  assert.notEqual(secondBlock.integrityBlockId, firstBlock.integrityBlockId);
  const before = await readFile(journalFile, 'utf8');
  const writesBefore = writes.count;

  await assert.rejects(
    store.resolveIntegrityBlock(fence, firstResolution),
    expectCode('CLAIM_INTEGRITY_BLOCK_RETIRED')
  );
  for (const requeue of [false, true]) {
    await assert.rejects(
      store.discardIntegrityBlock(fence, {
        action: 'discard_quarantined_result',
        expectedBlockId: firstBlock.integrityBlockId,
        requeue,
        retirementDiagnostic: diagnostic(clock, {
          reasonCode: 'STALE_USER_CONFIRMATION',
          message: 'must not apply to the second block'
        }),
        evidenceSummary: { staleBlock: 'first' },
        replacement: requeue
          ? initialization({
              fence: baseFence({
                executionId: 'stale-replacement',
                slot: 2,
                claimId: 'stale-replacement-claim',
                nonce: 'stale-replacement-nonce',
                fenceEpoch: 1,
                runtimeGeneration: '9'.repeat(32)
              })
            })
          : null
      }),
      expectCode('CLAIM_INTEGRITY_BLOCK_RETIRED')
    );
  }
  assert.equal(writes.count, writesBefore);
  assert.equal(await readFile(journalFile, 'utf8'), before);
  const observed = await store.inspect(fence);
  assert.equal(observed.integrityBlockId, secondBlock.integrityBlockId);
  assert.equal(observed.state.overlay, 'integrity_blocked');
  assert.equal((await store.list()).length, 1);
});

test('resolve and discard racing one block permit exactly one disposition', async (context) => {
  const { store, clock, writes } = await makeFixture(context);
  await store.initializeClaim(initialization());
  const blocked = await store.applyOverlay(
    baseFence(),
    'integrity_blocked',
    diagnostic(clock)
  );
  const writesBefore = writes.count;
  const outcomes = await Promise.allSettled([
    store.resolveIntegrityBlock(baseFence(), {
      action: 'recheck_quarantined_result',
      expectedBlockId: blocked.integrityBlockId,
      evidenceFingerprint: '0'.repeat(64),
      evidenceSummary: { race: 'resolve' }
    }),
    store.discardIntegrityBlock(baseFence(), {
      action: 'discard_quarantined_result',
      expectedBlockId: blocked.integrityBlockId,
      requeue: false,
      retirementDiagnostic: diagnostic(clock, {
        reasonCode: 'RACE_DISCARD',
        message: 'only one disposition may win'
      }),
      evidenceSummary: { race: 'discard' },
      replacement: null
    })
  ]);
  assert.equal(outcomes.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.equal(outcomes.filter(({ status }) => status === 'rejected').length, 1);
  assert.equal(writes.count, writesBefore + 1);
  const claim = await store.inspect(baseFence());
  assert.equal(claim.integrityDispositions.length, 1);
});

test('publishing integrity block can resume only through audited recheck and then complete', async (context) => {
  const { store, clock, writes, journalFile } = await makeFixture(context);
  const fence = baseFence();
  await store.initializeClaim(initialization({ fence }));
  await advanceTo(store, fence, 'publishing');
  const blocked = await store.applyOverlay(fence, 'integrity_blocked', diagnostic(clock, {
    reasonCode: 'FORMAL_RECEIPT_RECHECK_REQUIRED',
    message: 'formal receipt must be proven before completing publication'
  }));
  const beforeDiscard = await readFile(journalFile, 'utf8');
  const writesBeforeDiscard = writes.count;
  await assert.rejects(
    store.discardIntegrityBlock(fence, {
      action: 'discard_quarantined_result',
      expectedBlockId: blocked.integrityBlockId,
      requeue: false,
      retirementDiagnostic: diagnostic(clock, {
        reasonCode: 'USER_DISCARD_REQUESTED',
        message: 'must not bypass a publishing conflict'
      }),
      evidenceSummary: { disposition: 'forbidden' },
      replacement: null
    }),
    expectCode('CLAIM_PUBLISHING_RECOVERY_REQUIRED')
  );
  assert.equal(writes.count, writesBeforeDiscard);
  assert.equal(await readFile(journalFile, 'utf8'), beforeDiscard);

  await store.resolveIntegrityBlock(fence, {
    action: 'recheck_quarantined_result',
    expectedBlockId: blocked.integrityBlockId,
    evidenceFingerprint: '6'.repeat(64),
    evidenceSummary: { formalReceiptSha256: '5'.repeat(64), unique: true }
  });
  const completed = await store.advanceStable(fence, 'completed', {
    phase: 'completed-after-formal-recheck'
  });
  assert.equal(completed.state.stableState, 'completed');
  assert.equal(completed.integrityDispositions.length, 1);
});

test('discard with requeue atomically retires old fence and establishes one directed replacement', async (context) => {
  const { store, clock, writes, journalFile } = await makeFixture(context);
  const oldFence = baseFence();
  await store.initializeClaim(initialization({ fence: oldFence }));
  await advanceTo(store, oldFence, 'image_recorded');
  const blocked = await store.applyOverlay(oldFence, 'integrity_blocked', diagnostic(clock, {
    reasonCode: 'PNG_SHA256_MISMATCH',
    message: 'quarantined PNG cannot be committed'
  }));
  const replacementFence = baseFence({
    executionId: 'targeted-repair-a',
    slot: 2,
    claimId: 'claim-replacement-a',
    nonce: 'nonce-replacement-a',
    fenceEpoch: 1,
    runtimeGeneration: 'd'.repeat(32)
  });
  const retirementDiagnostic = diagnostic(clock, {
    reasonCode: 'USER_DISCARDED_AND_REQUEUED',
    message: 'confirmed discard before one directed retry'
  });
  const request = {
    action: 'discard_quarantined_result',
    expectedBlockId: blocked.integrityBlockId,
    requeue: true,
    retirementDiagnostic,
    evidenceSummary: { quarantinedPngSha256: '4'.repeat(64) },
    replacement: initialization({
      fence: replacementFence,
      promptSha256: '3'.repeat(64)
    })
  };
  const writesBefore = writes.count;
  const result = await store.discardIntegrityBlock(oldFence, request);
  assert.equal(writes.count, writesBefore + 1, 'retire and initialize must install one document');
  assert.equal(result.retiredClaim.state.overlay, 'retired');
  assert.deepEqual(result.replacementClaim.fence, replacementFence);
  assert.deepEqual(result.replacementClaim.replacementOf, {
    fence: oldFence,
    blockId: blocked.integrityBlockId
  });
  assert.equal(result.replacementClaim.state.stableState, 'claimed');
  assert.equal(result.retiredClaim.integrityDispositions[0].replacementFence.claimId,
    replacementFence.claimId);
  const persisted = JSON.parse(await readFile(journalFile, 'utf8'));
  assert.equal(persisted.claims.length, 2);
  assert.equal(persisted.claims[0].updatedAt, persisted.claims[1].createdAt);

  const writesAfter = writes.count;
  assert.deepEqual(await store.discardIntegrityBlock(oldFence, request), result);
  assert.equal(writes.count, writesAfter, 'exact atomic replacement replay must be zero-write');
  await assert.rejects(
    store.initializeClaim(initialization({
      fence: baseFence({
        executionId: 'other',
        slot: 3,
        claimId: 'claim-other',
        nonce: 'nonce-other',
        fenceEpoch: 2,
        runtimeGeneration: 'e'.repeat(32)
      })
    })),
    expectCode('IMAGEGEN_PROJECT_CLAIM_QUEUE_ITEM_BUSY')
  );
});

test('strict normalizer rejects ambiguous or one-sided replacement histories', async (context) => {
  const fixture = await makeFixture(context);
  const oldFence = baseFence();
  await fixture.store.initializeClaim(initialization({ fence: oldFence }));
  const blocked = await fixture.store.applyOverlay(
    oldFence,
    'integrity_blocked',
    diagnostic(fixture.clock)
  );
  await fixture.store.discardIntegrityBlock(oldFence, {
    action: 'discard_quarantined_result',
    expectedBlockId: blocked.integrityBlockId,
    requeue: true,
    retirementDiagnostic: diagnostic(fixture.clock, {
      reasonCode: 'USER_DISCARDED_AND_REQUEUED',
      message: 'build one valid bidirectional replacement history'
    }),
    evidenceSummary: { disposition: 'valid-baseline' },
    replacement: initialization({
      fence: baseFence({
        executionId: 'replacement-execution',
        slot: 2,
        claimId: 'replacement-claim',
        nonce: 'replacement-nonce',
        fenceEpoch: 1,
        runtimeGeneration: '8'.repeat(32)
      })
    })
  });
  const original = JSON.parse(await readFile(fixture.journalFile, 'utf8'));
  const [parent, child] = original.claims;
  assert.doesNotThrow(() => normalizeImagegenProjectClaimJournalV1(original, {
    projectId: fixture.projectId,
    projectRootIdentity: fixture.projectRootIdentity,
    lane: fixture.lane
  }));

  const reverseMismatch = structuredClone(original);
  reverseMismatch.claims[1].replacementOf.blockId = '7'.repeat(64);

  const duplicateDiscard = structuredClone(original);
  duplicateDiscard.claims[0].integrityDispositions.push(structuredClone(
    duplicateDiscard.claims[0].integrityDispositions[0]
  ));

  const orphanChild = structuredClone(child);
  orphanChild.fence = {
    ...orphanChild.fence,
    executionId: 'orphan-replacement-execution',
    slot: 3,
    claimId: 'orphan-replacement-claim',
    nonce: 'orphan-replacement-nonce',
    fenceEpoch: 2,
    runtimeGeneration: '7'.repeat(32)
  };
  orphanChild.state = { version: 1, stableState: 'claimed', overlay: 'retired' };
  orphanChild.overlayDiagnostic = parent.overlayDiagnostic;
  orphanChild.updatedAt = orphanChild.createdAt;
  const oneParentTwoChildren = structuredClone(original);
  oneParentTwoChildren.claims.push(orphanChild);

  const secondParent = structuredClone(parent);
  secondParent.fence = {
    ...secondParent.fence,
    executionId: 'second-parent-execution',
    slot: 4,
    claimId: 'second-parent-claim',
    nonce: 'second-parent-nonce',
    runtimeGeneration: '6'.repeat(32)
  };
  secondParent.integrityDispositions[0].blockId = deriveIntegrityBlockIdForTest({
    fence: secondParent.fence,
    diagnostic: secondParent.integrityDispositions[0].blockedDiagnostic,
    ordinal: 0
  });
  const twoParentsOneChild = structuredClone(original);
  twoParentsOneChild.claims = [twoParentsOneChild.claims[0], secondParent,
    twoParentsOneChild.claims[1]];

  for (const candidate of [
    reverseMismatch,
    duplicateDiscard,
    oneParentTwoChildren,
    twoParentsOneChild
  ]) {
    await writeFile(fixture.journalFile, `${JSON.stringify(candidate)}\n`, 'utf8');
    await assert.rejects(
      fixture.store.list(),
      expectCode('IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID')
    );
  }
});

test('atomic discard/requeue write failure leaves the old integrity block authoritative', async (context) => {
  let failWrites = false;
  const fixture = await makeFixture(context, {
    writeJsonFileAtomicOverride: async (...args) => {
      if (failWrites) throw Object.assign(new Error('injected write failure'), { code: 'EIO' });
      return writeJsonFileAtomic(...args);
    }
  });
  await fixture.store.initializeClaim(initialization());
  const blocked = await fixture.store.applyOverlay(
    baseFence(),
    'integrity_blocked',
    diagnostic(fixture.clock)
  );
  const before = await readFile(fixture.journalFile, 'utf8');
  failWrites = true;
  await assert.rejects(
    fixture.store.discardIntegrityBlock(baseFence(), {
      action: 'discard_quarantined_result',
      expectedBlockId: blocked.integrityBlockId,
      requeue: true,
      retirementDiagnostic: diagnostic(fixture.clock, {
        reasonCode: 'USER_DISCARD_REQUEUE',
        message: 'writer failure must not expose a half transaction'
      }),
      evidenceSummary: { disposition: 'directed-retry' },
      replacement: initialization({
        fence: baseFence({
          executionId: 'replacement-execution',
          slot: 2,
          claimId: 'replacement-claim',
          nonce: 'replacement-nonce',
          fenceEpoch: 1,
          runtimeGeneration: 'f'.repeat(32)
        })
      })
    }),
    /injected write failure/u
  );
  assert.equal(await readFile(fixture.journalFile, 'utf8'), before);
  const old = await fixture.store.inspect(baseFence());
  assert.equal(old.state.overlay, 'integrity_blocked');
  assert.equal((await fixture.store.list()).length, 1);
});

test('directory durability failure is explicit and recovery re-reads the installed journal', async (context) => {
  const events = [];
  let failDirectorySync = false;
  const fixture = await makeFixture(context, {
    writeJsonFileAtomicOverride: async (...args) => {
      events.push('atomic-rename');
      return writeJsonFileAtomic(...args);
    },
    syncDirectoryImpl: async () => {
      events.push('directory-sync');
      if (failDirectorySync) {
        throw Object.assign(new Error('directory sync failed'), { code: 'EIO' });
      }
      return true;
    }
  });
  await fixture.store.initializeClaim(initialization());
  assert.deepEqual(events, ['atomic-rename', 'directory-sync']);
  events.length = 0;
  failDirectorySync = true;
  const blockDiagnostic = diagnostic(fixture.clock);
  await assert.rejects(
    fixture.store.applyOverlay(baseFence(), 'integrity_blocked', blockDiagnostic),
    expectCode('IMAGEGEN_PROJECT_CLAIM_JOURNAL_DURABILITY_UNCERTAIN')
  );
  assert.deepEqual(events, ['atomic-rename', 'directory-sync']);

  // The rename may already be durable. Recovery must inspect and replay the
  // exact operation, never create a replacement or send ImageGen again.
  const installed = await fixture.store.inspect(baseFence());
  assert.equal(installed.state.overlay, 'integrity_blocked');
  events.length = 0;
  const replay = await fixture.store.applyOverlay(
    baseFence(),
    'integrity_blocked',
    blockDiagnostic
  );
  assert.equal(replay.integrityBlockId, installed.integrityBlockId);
  assert.deepEqual(events, [], 'exact replay after re-read must be zero-write');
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
    },
    {
      ...original,
      claims: [{ ...original.claims[0], promptSha256: 'NOT-A-SHA256' }]
    },
    {
      ...original,
      claims: [{ ...original.claims[0], referenceFingerprints: 'not-an-array' }]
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
  let getterCalls = 0;
  const accessorArray = [];
  Object.defineProperty(accessorArray, '0', {
    get() {
      getterCalls += 1;
      return 'must-not-run';
    },
    enumerable: true,
    configurable: true
  });
  accessorArray.length = 1;
  await assert.rejects(
    fixture.store.advanceStable(baseFence(), 'invocation_registered', accessorArray),
    expectCode('IMAGEGEN_PROJECT_CLAIM_EVIDENCE_INVALID')
  );
  assert.equal(getterCalls, 0, 'strict plain JSON normalization must not execute array getters');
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

test('atomic stable sequences accept only plain enumerable data entries without invoking accessors', async (context) => {
  const fixture = await makeFixture(context);
  await fixture.store.initializeClaim(initialization());
  const writesBefore = fixture.writes.count;
  let getterCalls = 0;
  const accessorEntry = {};
  for (const property of ['state', 'evidenceSummary']) {
    Object.defineProperty(accessorEntry, property, {
      get() {
        getterCalls += 1;
        return property === 'state' ? 'invocation_registered' : {};
      },
      enumerable: true
    });
  }
  const nonEnumerableEntry = { state: 'invocation_registered' };
  Object.defineProperty(nonEnumerableEntry, 'evidenceSummary', {
    value: {},
    enumerable: false
  });
  const symbolEntry = {
    state: 'invocation_registered',
    evidenceSummary: {},
    [Symbol('hidden')]: true
  };
  class SequenceEntry {
    constructor() {
      this.state = 'invocation_registered';
      this.evidenceSummary = {};
    }
  }

  for (const entry of [
    accessorEntry,
    nonEnumerableEntry,
    symbolEntry,
    new SequenceEntry()
  ]) {
    assert.throws(
      () => fixture.store.advanceStableSequence(baseFence(), [entry]),
      /stable phase sequence entry 0 is invalid/u
    );
  }
  assert.equal(getterCalls, 0);
  assert.equal(fixture.writes.count, writesBefore);
  assert.equal((await fixture.store.inspect(baseFence())).state.stableState, 'claimed');

  const advanced = await fixture.store.advanceStableSequence(baseFence(), [{
    state: 'invocation_registered',
    evidenceSummary: { threadId: 'thread-a' }
  }]);
  assert.equal(advanced.state.stableState, 'invocation_registered');
  assert.equal(fixture.writes.count, writesBefore + 1);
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
      lane: 'generation',
      now: () => new Date('${new Date(BASE_TIME + 60_000).toISOString()}')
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

const runChildDiscardReplacement = async ({
  journalFile,
  expectedBlockId,
  replacementExecutionId,
  replacementSlot,
  replacementClaimId,
  replacementNonce,
  replacementRuntimeGeneration
}) => {
  const moduleUrl = new URL(
    '../src/server/imagegen-project-claim-journal.mjs',
    import.meta.url
  ).href;
  const script = `
    import { createImagegenProjectClaimJournal } from ${JSON.stringify(moduleUrl)};
    const [journalFile, executionId, slotText, claimId, nonce, runtimeGeneration] = process.argv.slice(1);
    const oldFence = {
      projectId: 'project-a',
      lane: 'generation',
      executionId: 'execution-a',
      slot: 1,
      claimId: 'claim-a',
      nonce: 'nonce-a',
      fenceEpoch: 0,
      runtimeGeneration: '${'a'.repeat(32)}'
    };
    const replacementFence = {
      projectId: 'project-a',
      lane: 'generation',
      executionId,
      slot: Number(slotText),
      claimId,
      nonce,
      fenceEpoch: 1,
      runtimeGeneration
    };
    const store = createImagegenProjectClaimJournal({
      journalFile,
      projectId: 'project-a',
      projectRootIdentity: '7:42:child-process-root',
      lane: 'generation',
      now: () => new Date('${new Date(BASE_TIME + 60_000).toISOString()}')
    });
    try {
      const result = await store.discardIntegrityBlock(oldFence, {
        action: 'discard_quarantined_result',
        expectedBlockId: ${JSON.stringify(expectedBlockId)},
        requeue: true,
        retirementDiagnostic: {
          reasonCode: 'USER_DISCARDED_AND_REQUEUED',
          message: 'cross-process directed replacement',
          observedAt: '${new Date(BASE_TIME).toISOString()}'
        },
        evidenceSummary: { disposition: 'cross-process-replacement-race' },
        replacement: {
          queueItemKey: 'asset:character:alice',
          fence: replacementFence,
          promptSha256: '${'b'.repeat(64)}',
          sourceImageFingerprint: null,
          referenceFingerprints: [{ sha256: '${'c'.repeat(64)}', byteLength: 123 }]
        }
      });
      process.stdout.write(JSON.stringify({
        ok: true,
        claimId: result.replacementClaim.fence.claimId
      }));
    } catch (error) {
      process.stdout.write(JSON.stringify({ ok: false, code: error?.code ?? null }));
    }
  `;
  const { stdout } = await execFileAsync(process.execPath, [
    '--input-type=module',
    '--eval',
    script,
    journalFile,
    replacementExecutionId,
    String(replacementSlot),
    replacementClaimId,
    replacementNonce,
    replacementRuntimeGeneration
  ], {
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true
  });
  return JSON.parse(stdout);
};

test('two real child processes racing directed replacement produce one atomic successor', async (context) => {
  const fixture = await makeFixture(context, {
    countWrites: false,
    projectRootIdentity: '7:42:child-process-root'
  });
  await fixture.store.initializeClaim(initialization());
  const blocked = await fixture.store.applyOverlay(
    baseFence(),
    'integrity_blocked',
    diagnostic(fixture.clock, {
      reasonCode: 'PNG_SHA256_MISMATCH',
      message: 'one directed retry may replace this quarantined claim'
    })
  );
  const outcomes = await Promise.all([
    runChildDiscardReplacement({
      journalFile: fixture.journalFile,
      expectedBlockId: blocked.integrityBlockId,
      replacementExecutionId: 'replacement-execution-a',
      replacementSlot: 2,
      replacementClaimId: 'replacement-claim-a',
      replacementNonce: 'replacement-nonce-a',
      replacementRuntimeGeneration: 'd'.repeat(32)
    }),
    runChildDiscardReplacement({
      journalFile: fixture.journalFile,
      expectedBlockId: blocked.integrityBlockId,
      replacementExecutionId: 'replacement-execution-b',
      replacementSlot: 3,
      replacementClaimId: 'replacement-claim-b',
      replacementNonce: 'replacement-nonce-b',
      replacementRuntimeGeneration: 'e'.repeat(32)
    })
  ]);
  assert.equal(
    outcomes.filter(({ ok }) => ok).length,
    1,
    JSON.stringify(outcomes)
  );
  assert.deepEqual(
    outcomes.filter(({ ok }) => !ok).map(({ code }) => code),
    ['CLAIM_RETIRED']
  );
  const claims = await fixture.store.list();
  assert.equal(claims.length, 2);
  assert.equal(claims[0].state.overlay, 'retired');
  assert.equal(claims[1].fence.claimId, outcomes.find(({ ok }) => ok).claimId);
  assert.deepEqual(claims[0].integrityDispositions[0].replacementFence, claims[1].fence);
});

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

test('committed journal retries one short mutation-guard release conflict with the same token', async (context) => {
  let mutationGuardPath = null;
  let acquiredToken = null;
  let releaseClock = 10_000;
  const releaseExpectedValues = [];
  const releaseDelays = [];
  const busy = Object.assign(new Error('injected journal mutation guard contention'), {
    code: 'PIPELINE_LOCKED'
  });
  const fixture = await makeFixture(context, {
    writeJsonFileAtomicOverride: async (...args) => {
      await writeJsonFileAtomic(...args);
      const targetLockPath = `${args[0]}.lock`;
      acquiredToken = JSON.parse(await readFile(targetLockPath, 'utf8')).token;
      mutationGuardPath = path.join(path.dirname(targetLockPath), '.pipeline.mutation.lock');
      await writeFile(
        mutationGuardPath,
        `${JSON.stringify(mutationGuardFor(targetLockPath, 'journal-contender-token'))}\n`,
        'utf8'
      );
    },
    lockDependencies: {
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

  const result = await fixture.store.initializeClaim(initialization());
  const persisted = JSON.parse(await readFile(fixture.journalFile, 'utf8'));
  const targetLockPath = `${fixture.journalFile}.lock`;

  assert.equal(result.fence.claimId, baseFence().claimId);
  assert.equal(persisted.claims[0].fence.claimId, baseFence().claimId);
  assert.equal(releaseExpectedValues.length, 2);
  assert.strictEqual(releaseExpectedValues[1], releaseExpectedValues[0]);
  assert.deepEqual(releaseExpectedValues.map(({ token }) => token), [acquiredToken, acquiredToken]);
  assert.deepEqual(releaseDelays, [20]);
  await Promise.all([
    assertPathMissing(targetLockPath),
    assertPathMissing(mutationGuardPath)
  ]);
});

test('journal busy release exhaustion is explicit, bounded, and preserves the last cause', async (context) => {
  let acquiredToken = null;
  let releaseClock = 20_000;
  let releaseCalls = 0;
  const releaseDelays = [];
  const busyErrors = Array.from({ length: 3 }, (_, index) => Object.assign(
    new Error(`injected journal release busy ${index + 1}`),
    { code: 'PIPELINE_LOCKED' }
  ));
  const fixture = await makeFixture(context, {
    writeJsonFileAtomicOverride: async (...args) => {
      await writeJsonFileAtomic(...args);
      acquiredToken = JSON.parse(await readFile(`${args[0]}.lock`, 'utf8')).token;
    },
    lockDependencies: {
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
  const targetLockPath = `${fixture.journalFile}.lock`;

  try {
    await assert.rejects(
      fixture.store.initializeClaim(initialization()),
      (error) => {
        assert.ok(error instanceof ImagegenProjectClaimJournalError);
        assert.equal(error.code, 'IMAGEGEN_PROJECT_CLAIM_JOURNAL_RELEASE_UNCERTAIN');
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
  assert.deepEqual(releaseDelays, [20, 40]);
  assert.equal(
    JSON.parse(await readFile(fixture.journalFile, 'utf8')).claims[0].fence.claimId,
    baseFence().claimId
  );
});

test('journal release does not retry or wrap a non-busy error', async (context) => {
  let acquiredToken = null;
  let releaseCalls = 0;
  let releaseWaits = 0;
  const nonBusy = Object.assign(new Error('injected journal release I/O failure'), { code: 'EIO' });
  const fixture = await makeFixture(context, {
    writeJsonFileAtomicOverride: async (...args) => {
      await writeJsonFileAtomic(...args);
      acquiredToken = JSON.parse(await readFile(`${args[0]}.lock`, 'utf8')).token;
    },
    lockDependencies: {
      lockReleaseWaitImpl: async () => { releaseWaits += 1; },
      releasePipelineLockImpl: async () => {
        releaseCalls += 1;
        throw nonBusy;
      }
    }
  });
  const targetLockPath = `${fixture.journalFile}.lock`;

  try {
    await assert.rejects(
      fixture.store.initializeClaim(initialization()),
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
  assert.equal(
    JSON.parse(await readFile(fixture.journalFile, 'utf8')).claims[0].fence.claimId,
    baseFence().claimId
  );
});
