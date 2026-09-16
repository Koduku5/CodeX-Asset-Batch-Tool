import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { CLAIM_STABLE_STATES } from '../engine/scripts/lib/imagegen-claim-contract.mjs';
import {
  VERIFIED_CODEX_APP_SERVER_V0150_IMAGE_GENERATION_PROTOCOL,
  collectCodexAppServerV0150ImageGenerationEvidence
} from '../src/server/codex-app-server/image-generation-evidence.mjs';
import { createTurnWithoutImageEvidence } from '../src/server/imagegen-global-scheduler-contract.mjs';
import { createImagegenInvocationReceiptStore } from '../src/server/imagegen-invocation-receipt-store.mjs';
import { createImagegenProjectClaimJournal } from '../src/server/imagegen-project-claim-journal.mjs';
import { createImagegenPersistenceRecoveryKernel } from '../src/server/imagegen-recovery/persistence-recovery-kernel.mjs';
import { writeJsonFileAtomic } from '../src/server/storage/atomic-json-file.mjs';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const PNG_SHA256 = createHash('sha256').update(PNG).digest('hex');
const PROMPT_SHA256 = 'b'.repeat(64);
const SOURCE_FINGERPRINT = Object.freeze({ byteLength: 17, sha256: 'c'.repeat(64) });
const REFERENCE_FINGERPRINTS = Object.freeze([
  Object.freeze({ byteLength: 23, sha256: 'd'.repeat(64) })
]);
const LOCATOR = Object.freeze({
  threadId: 'thread-recovery-a',
  turnId: 'turn-recovery-a',
  itemId: 'item-recovery-a'
});
const FULL_FENCE = Object.freeze({
  accountIdentityHash: 'a'.repeat(64),
  projectRootIdentity: 'root-proof-recovery-a',
  projectId: 'project-recovery-a',
  lane: 'generation',
  executionId: 'execution-recovery-a',
  slot: 1,
  claimId: 'claim-recovery-a',
  nonce: 'nonce-recovery-a',
  fenceEpoch: 3,
  runtimeGeneration: 'e'.repeat(32)
});
const CLAIM_FENCE = Object.freeze(Object.fromEntries(
  Object.entries(FULL_FENCE).filter(([key]) => ![
    'accountIdentityHash',
    'projectRootIdentity'
  ].includes(key))
));
const RECEIPT_IDENTITY = Object.freeze(Object.fromEntries(
  Object.entries(FULL_FENCE).filter(([key]) => key !== 'accountIdentityHash')
));

const makeClock = () => {
  let milliseconds = Date.parse('2026-08-29T01:00:00.000Z');
  return () => new Date(milliseconds++);
};

const collectorEvidence = (savedPath) => {
  const result = `data:image/png;base64,${PNG.toString('base64')}`;
  const completedItem = {
    type: 'imageGeneration',
    id: LOCATOR.itemId,
    status: 'completed',
    result,
    revisedPrompt: 'revised recovery prompt',
    savedPath,
    failure: null,
    transparentBackground: false
  };
  const terminalTurn = {
    id: LOCATOR.turnId,
    status: 'completed',
    itemsView: 'full',
    items: [completedItem]
  };
  return collectCodexAppServerV0150ImageGenerationEvidence({
    expectedIdentity: LOCATOR,
    protocolToken: VERIFIED_CODEX_APP_SERVER_V0150_IMAGE_GENERATION_PROTOCOL,
    startedNotification: {
      method: 'item/started',
      params: {
        threadId: LOCATOR.threadId,
        turnId: LOCATOR.turnId,
        startedAtMs: 1_000,
        item: {
          ...completedItem,
          status: 'inProgress',
          result: '',
          revisedPrompt: null,
          savedPath: null
        }
      }
    },
    completedNotification: {
      method: 'item/completed',
      params: {
        threadId: LOCATOR.threadId,
        turnId: LOCATOR.turnId,
        completedAtMs: 2_000,
        item: completedItem
      }
    },
    turnCompletedNotification: {
      method: 'turn/completed',
      params: { threadId: LOCATOR.threadId, turn: terminalTurn }
    },
    threadReadResponse: {
      thread: { id: LOCATOR.threadId, turns: [terminalTurn] }
    }
  });
};

const advanceReceipt = async (receipt, targetState, evidence) => {
  await receipt.initializeClaim({
    identity: RECEIPT_IDENTITY,
    promptSha256: PROMPT_SHA256,
    sourceImageFingerprint: SOURCE_FINGERPRINT,
    referenceFingerprints: REFERENCE_FINGERPRINTS
  });
  if (targetState === 'claimed') return;
  await receipt.registerInvocation({
    identity: RECEIPT_IDENTITY,
    threadId: LOCATOR.threadId
  });
  await receipt.authorizeTurnStart({
    identity: RECEIPT_IDENTITY,
    threadId: LOCATOR.threadId,
    dispatchId: 'dispatch-recovery-a'
  });
  if (targetState === 'invocation_registered') return;
  await receipt.bindTurn({
    identity: RECEIPT_IDENTITY,
    threadId: LOCATOR.threadId,
    turnId: LOCATOR.turnId,
    dispatchId: 'dispatch-recovery-a'
  });
  if (targetState === 'turn_started') return;
  await receipt.bindImageStarted({
    identity: RECEIPT_IDENTITY,
    ...LOCATOR
  });
  if (targetState === 'image_started') return;
  await receipt.recordImageCompleted({
    identity: RECEIPT_IDENTITY,
    evidence
  });
};

const makeFixture = async (context, {
  claimState = 'image_recorded',
  receiptState = claimState,
  journalOptions = {}
} = {}) => {
  const createdRoot = await mkdtemp(path.join(os.tmpdir(), 'imagegen-recovery-kernel-'));
  const root = await realpath(createdRoot);
  context.after(() => rm(root, { recursive: true, force: true }));
  const journalFile = path.join(root, 'project-cache', 'generation.claim-journal.v1.json');
  const receiptFile = path.join(root, 'project-cache', 'receipts', 'claim.invocation.v1.json');
  const publicationFile = path.join(root, 'project-cache', 'publication-authority.json');
  const generatedImagesRoot = path.join(root, 'codex-home', 'generated_images');
  const savedPath = path.join(generatedImagesRoot, 'generated-recovery-a.png');
  const stagedPath = path.join(root, 'staging', 'asset-a.png');
  await Promise.all([
    mkdir(path.dirname(journalFile), { recursive: true }),
    mkdir(path.dirname(receiptFile), { recursive: true }),
    mkdir(generatedImagesRoot, { recursive: true })
  ]);
  await writeFile(savedPath, PNG);
  const now = makeClock();
  const trustedVerdicts = new WeakSet();
  const createJournal = () => createImagegenProjectClaimJournal({
    journalFile,
    projectId: FULL_FENCE.projectId,
    projectRootIdentity: FULL_FENCE.projectRootIdentity,
    lane: FULL_FENCE.lane,
    now,
    ...journalOptions,
    verifyIntegrityResolutionVerdict(value) {
      if (!trustedVerdicts.has(value)) throw new Error('untrusted recovery verdict');
      return value;
    }
  });
  const createReceipt = () => createImagegenInvocationReceiptStore({
    receiptFile,
    generatedImagesRoot,
    now
  });
  const journal = createJournal();
  const receipt = createReceipt();
  await journal.initializeClaim({
    queueItemKey: 'asset:character:alice',
    fence: CLAIM_FENCE,
    promptSha256: PROMPT_SHA256,
    sourceImageFingerprint: SOURCE_FINGERPRINT,
    referenceFingerprints: REFERENCE_FINGERPRINTS
  });
  const targetRank = CLAIM_STABLE_STATES.indexOf(claimState);
  for (const stableState of CLAIM_STABLE_STATES.slice(1, targetRank + 1)) {
    const evidenceSummary = stableState === 'staged'
      ? { stagedPath, pngSha256: PNG_SHA256 }
      : stableState === 'image_recorded'
        ? { ...LOCATOR, savedPath, pngSha256: PNG_SHA256 }
        : stableState === 'evidence_verified'
          ? {
              ...LOCATOR,
              promptSha256: PROMPT_SHA256,
              sourceImageFingerprint: SOURCE_FINGERPRINT,
              referenceFingerprints: REFERENCE_FINGERPRINTS,
              stagedPath,
              pngSha256: PNG_SHA256
            }
          : stableState === 'publishing'
            ? {
                assetKey: 'asset:character:alice',
                stagedPath,
                pngSha256: PNG_SHA256
              }
            : { phase: stableState };
    await journal.advanceStable(CLAIM_FENCE, stableState, evidenceSummary);
  }
  const invocationEvidence = collectorEvidence(savedPath);
  await advanceReceipt(receipt, receiptState, invocationEvidence);
  return {
    root,
    journalFile,
    receiptFile,
    publicationFile,
    generatedImagesRoot,
    savedPath,
    stagedPath,
    now,
    trustedVerdicts,
    createJournal,
    createReceipt,
    journal,
    receipt,
    invocationEvidence
  };
};

test('live publication phases persist as one atomic sequence with exact recovery evidence', async (context) => {
  let atomicWrites = 0;
  let rejectNextWrite = false;
  const fixture = await makeFixture(context, {
    journalOptions: {
      writeJsonFileAtomicImpl: async (...args) => {
        atomicWrites += 1;
        if (rejectNextWrite) {
          rejectNextWrite = false;
          const error = new Error('simulated atomic publication journal failure');
          error.code = 'EIO';
          throw error;
        }
        return writeJsonFileAtomic(...args);
      }
    }
  });
  const sequence = Object.freeze([
    Object.freeze({
      state: 'staged',
      evidenceSummary: Object.freeze({
        stagedPath: fixture.stagedPath,
        pngSha256: PNG_SHA256
      })
    }),
    Object.freeze({
      state: 'evidence_verified',
      evidenceSummary: Object.freeze({
        ...LOCATOR,
        promptSha256: PROMPT_SHA256,
        sourceImageFingerprint: SOURCE_FINGERPRINT,
        referenceFingerprints: REFERENCE_FINGERPRINTS,
        stagedPath: fixture.stagedPath,
        pngSha256: PNG_SHA256
      })
    }),
    Object.freeze({
      state: 'publishing',
      evidenceSummary: Object.freeze({
        assetKey: 'asset:character:alice',
        stagedPath: fixture.stagedPath,
        pngSha256: PNG_SHA256
      })
    }),
    Object.freeze({
      state: 'completed',
      evidenceSummary: Object.freeze({
        assetKey: 'asset:character:alice',
        pngSha256: PNG_SHA256,
        publicationEvidence: Object.freeze({ lane: 'generation' })
      })
    })
  ]);

  atomicWrites = 0;
  rejectNextWrite = true;
  await assert.rejects(
    fixture.journal.advanceStableSequence(CLAIM_FENCE, sequence),
    { code: 'EIO' }
  );
  assert.equal(atomicWrites, 1);
  assert.equal(
    (await fixture.createJournal().inspect(CLAIM_FENCE)).state.stableState,
    'image_recorded',
    'a failed atomic install exposes none of the four publication phases'
  );

  const completed = await fixture.createJournal().advanceStableSequence(CLAIM_FENCE, sequence);
  assert.equal(atomicWrites, 2);
  assert.equal(completed.state.stableState, 'completed');
  assert.deepEqual(
    completed.phaseEvidence.slice(-4).map(({ stableState, evidenceSummary }) => ({
      stableState,
      evidenceSummary
    })),
    sequence.map(({ state, evidenceSummary }) => ({ stableState: state, evidenceSummary }))
  );

  const replayed = await fixture.createJournal().advanceStableSequence(CLAIM_FENCE, sequence);
  assert.equal(replayed.state.stableState, 'completed');
  assert.equal(atomicWrites, 2, 'an exact sequence replay performs no additional persist');
});

const reopenFixture = (fixture) => ({
  ...fixture,
  journal: fixture.createJournal(),
  receipt: fixture.createReceipt(),
  invocationEvidence: collectorEvidence(fixture.savedPath)
});

const candidateFor = (fixture, changes = {}) => ({
  ...LOCATOR,
  savedPath: fixture.savedPath,
  pngSha256: PNG_SHA256,
  promptSha256: PROMPT_SHA256,
  sourceImageFingerprint: SOURCE_FINGERPRINT,
  referenceFingerprints: REFERENCE_FINGERPRINTS,
  invocationEvidence: fixture.invocationEvidence,
  ...changes
});

const readyEvidence = (fixture, changes = {}) => ({
  state: 'ready',
  ...LOCATOR,
  turnWithoutImageEvidence: null,
  candidates: [candidateFor(fixture)],
  ...changes
});

const makeHarness = (fixture, overrides = {}) => {
  const calls = {
    accountReads: [],
    evidenceReads: [],
    stages: [],
    stageVerifications: [],
    commits: 0,
    publicationReads: 0,
    transactionVerifications: [],
    capacityReleases: [],
    projectBlocks: []
  };
  const publication = overrides.publication ?? { current: null, versions: [] };
  const accountContextPort = {
    async readCurrent(input) {
      calls.accountReads.push(input);
      if (overrides.readAccount) return overrides.readAccount(input);
      return {
        accountIdentityHash: FULL_FENCE.accountIdentityHash,
        runtimeGeneration: FULL_FENCE.runtimeGeneration
      };
    }
  };
  const evidencePort = {
    async readExact(input) {
      calls.evidenceReads.push(input);
      return overrides.readEvidence
        ? overrides.readEvidence(input)
        : readyEvidence(fixture);
    }
  };
  const stagingPort = {
    async stageExactPng(input) {
      calls.stages.push(input);
      if (overrides.stage) return overrides.stage(input);
      assert.equal(input.savedPath, fixture.savedPath);
      assert.equal(input.expectedPngSha256, PNG_SHA256);
      return {
        stagedPath: fixture.stagedPath,
        pngSha256: PNG_SHA256
      };
    },
    async verifyExactStagedPng(input) {
      calls.stageVerifications.push(input);
      if (overrides.verifyStage) return overrides.verifyStage(input);
      assert.equal(input.stagedPath, fixture.stagedPath);
      assert.equal(input.expectedPngSha256, PNG_SHA256);
      return {
        stagedPath: input.stagedPath,
        pngSha256: PNG_SHA256
      };
    }
  };
  const capacityPort = {
    async releaseClaim(input) {
      calls.capacityReleases.push(input);
      return true;
    }
  };
  const projectGatePort = {
    async blockProject(input) {
      calls.projectBlocks.push(input);
      return true;
    }
  };
  const submitter = {
    async commitRecovered(input) {
      calls.commits += 1;
      const wrappedInput = {
        ...input,
        async verifyFenceInTransaction(observedFence) {
          calls.transactionVerifications.push(observedFence);
          return input.verifyFenceInTransaction(observedFence);
        }
      };
      if (overrides.commit) return overrides.commit(wrappedInput, publication);
      const transactionFenceToken = await wrappedInput.verifyFenceInTransaction(
        wrappedInput.fullFence
      );
      if (publication.current === null) {
        const versionId = `version-${publication.versions.length + 1}`;
        publication.versions.push(versionId);
        publication.current = {
          state: 'completed',
          pngSha256: PNG_SHA256,
          fullFence: FULL_FENCE,
          versionId
        };
      }
      await writeFile(fixture.publicationFile, `${JSON.stringify(publication)}\n`, 'utf8');
      return {
        transactionFenceToken,
        pngSha256: PNG_SHA256,
        publicationEvidence: { versionId: publication.current.versionId }
      };
    },
    async inspectPublication(input) {
      calls.publicationReads += 1;
      if (overrides.inspectPublication) {
        return overrides.inspectPublication(input, publication);
      }
      return publication.current ?? { state: 'missing' };
    },
    ...(overrides.recheckQuarantined
      ? { recheckQuarantined: overrides.recheckQuarantined }
      : {})
  };
  const recoveryContext = {
    fullFence: FULL_FENCE,
    assetKey: 'asset:character:alice',
    journal: fixture.journal,
    receipt: overrides.receipt ?? fixture.receipt,
    submitter,
    integrityVerdictPort: {
      issue(input) {
        const verdict = { ...input };
        fixture.trustedVerdicts.add(verdict);
        return verdict;
      }
    }
  };
  const createKernel = () => createImagegenPersistenceRecoveryKernel({
    accountContextPort,
    evidencePort,
    stagingPort,
    capacityPort,
    projectGatePort,
    now: fixture.now
  });
  return { calls, publication, recoveryContext, createKernel };
};

test('recovers image_recorded through completed and restart replay creates no duplicate publication', async (context) => {
  const fixture = await makeFixture(context);
  const harness = makeHarness(fixture);
  const first = await harness.createKernel().recoverClaim(harness.recoveryContext);

  assert.equal(first.state, 'recovered');
  assert.equal(first.recovered, 1);
  assert.equal(harness.calls.commits, 1);
  assert.equal(harness.calls.transactionVerifications.length, 1);
  assert.deepEqual(harness.calls.transactionVerifications[0], FULL_FENCE);
  assert.deepEqual(harness.publication.versions, ['version-1']);
  const completed = await fixture.journal.inspect(CLAIM_FENCE);
  assert.equal(completed.state.stableState, 'completed');
  assert.deepEqual(
    completed.phaseEvidence.slice(-4).map(({ stableState }) => stableState),
    ['staged', 'evidence_verified', 'publishing', 'completed']
  );
  const receiptBeforeRestart = await readFile(fixture.receiptFile, 'utf8');

  const restartedFixture = reopenFixture(fixture);
  const restartedHarness = makeHarness(restartedFixture, {
    publication: JSON.parse(await readFile(fixture.publicationFile, 'utf8'))
  });
  const replay = await restartedHarness.createKernel().recoverClaim(
    restartedHarness.recoveryContext
  );

  assert.equal(replay.state, 'recovered');
  assert.equal(harness.calls.commits, 1);
  assert.equal(restartedHarness.calls.commits, 0, 'completed replay must not commit again');
  assert.equal(restartedHarness.calls.publicationReads, 1);
  assert.deepEqual(harness.publication.versions, ['version-1']);
  assert.equal(await readFile(fixture.receiptFile, 'utf8'), receiptBeforeRestart);
  assert.equal((await restartedFixture.journal.list()).length, 1);
});

test('recovery anchors receipt PNG to immutable image_recorded journal evidence', async (context) => {
  const fixture = await makeFixture(context, {
    claimState: 'image_recorded',
    receiptState: 'image_recorded'
  });
  const authority = fixture.receipt;
  const receipt = Object.freeze({
    ...authority,
    async readSnapshot() {
      return { ...(await authority.readSnapshot()), pngSha256: 'f'.repeat(64) };
    }
  });
  const harness = makeHarness(fixture, { receipt });
  harness.recoveryContext.receipt = receipt;

  const result = await harness.createKernel().recoverClaim(harness.recoveryContext);

  assert.equal(result.state, 'integrity_blocked');
  assert.equal(result.quarantinedResults[0].reasonCode, 'PNG_SHA256_MISMATCH');
  assert.equal(harness.calls.commits, 0);
  assert.deepEqual(
    harness.calls.capacityReleases.map(({ state }) => state),
    ['integrity_blocked']
  );
});

test('disk-reopened authorities recover every persisted crash phase without duplicate claims or versions', async (context) => {
  for (const stableState of [
    'invocation_registered',
    'turn_started',
    'image_started',
    'staged',
    'evidence_verified',
    'publishing'
  ]) {
    const persistedFixture = await makeFixture(context, {
      claimState: stableState,
      receiptState: CLAIM_STABLE_STATES.indexOf(stableState)
        <= CLAIM_STABLE_STATES.indexOf('image_recorded')
        ? stableState
        : 'image_recorded'
    });
    const fixture = reopenFixture(persistedFixture);
    let durablePublication = null;
    if (stableState === 'publishing') {
      durablePublication = {
        versions: ['version-1'],
        current: {
          state: 'completed',
          pngSha256: PNG_SHA256,
          fullFence: FULL_FENCE,
          versionId: 'version-1'
        }
      };
      await writeFile(
        fixture.publicationFile,
        `${JSON.stringify(durablePublication)}\n`,
        'utf8'
      );
      durablePublication = JSON.parse(await readFile(fixture.publicationFile, 'utf8'));
    }
    const harness = makeHarness(fixture, {
      ...(durablePublication === null ? {} : { publication: durablePublication })
    });

    const result = await harness.createKernel().recoverClaim(harness.recoveryContext);

    assert.equal(result.state, 'recovered', stableState);
    assert.equal((await fixture.journal.inspect(CLAIM_FENCE)).state.stableState, 'completed');
    assert.equal((await fixture.journal.list()).length, 1, stableState);
    assert.equal((await fixture.receipt.readSnapshot()).stableState, 'image_recorded');
    assert.deepEqual(harness.publication.versions, ['version-1'], stableState);
    assert.equal(harness.calls.commits, 1, stableState);
    const phases = (await fixture.journal.inspect(CLAIM_FENCE)).phaseEvidence
      .map(({ stableState: phase }) => phase);
    assert.equal(new Set(phases).size, phases.length, stableState);
  }
});

test('savedPath discovery records only exact item evidence before the full-fence transaction', async (context) => {
  const fixture = await makeFixture(context, {
    claimState: 'image_started',
    receiptState: 'image_started'
  });
  const exactReceipt = await fixture.receipt.readSnapshot();
  const harness = makeHarness(fixture);
  const result = await harness.createKernel().recoverClaim(harness.recoveryContext);

  assert.equal(result.state, 'recovered');
  assert.deepEqual(harness.calls.evidenceReads[0], {
    fullFence: FULL_FENCE,
    ...LOCATOR,
    promptSha256: PROMPT_SHA256,
    savedPath: null,
    sourceImageFingerprint: SOURCE_FINGERPRINT,
    referenceFingerprints: REFERENCE_FINGERPRINTS,
    receiptState: exactReceipt.stableState,
    turnStartedAt: exactReceipt.turnStartedAt,
    imageStartedAt: exactReceipt.imageStartedAt
  });
  assert.equal(harness.calls.stages[0].savedPath, fixture.savedPath);
  assert.equal(harness.calls.stages[0].expectedPngSha256, PNG_SHA256);
  assert.deepEqual(harness.calls.transactionVerifications, [FULL_FENCE]);
  const receipt = await fixture.receipt.readSnapshot();
  assert.equal(receipt.stableState, 'image_recorded');
  assert.deepEqual(
    Object.fromEntries(['threadId', 'turnId', 'itemId'].map((field) => [field, receipt[field]])),
    LOCATOR
  );
  assert.equal(receipt.promptSha256, PROMPT_SHA256);
  assert.equal(receipt.pngSha256, PNG_SHA256);
});

test('all ten fence fields quarantine locally while project-root/formal conflicts gate the project', async (context) => {
  const cases = [
    {
      name: 'account identity',
      reasonCode: 'ACCOUNT_IDENTITY_HASH_MISMATCH',
      projectBlocked: false,
      transactionAuthorityReread: true,
      overrides: () => {
        let reads = 0;
        return {
          readAccount: async () => ({
            accountIdentityHash: reads++ === 0
              ? FULL_FENCE.accountIdentityHash
              : 'f'.repeat(64),
            runtimeGeneration: FULL_FENCE.runtimeGeneration
          })
        };
      }
    },
    {
      name: 'runtime generation',
      reasonCode: 'RUNTIME_GENERATION_MISMATCH',
      projectBlocked: false,
      transactionAuthorityReread: true,
      overrides: () => {
        let reads = 0;
        return {
          readAccount: async () => ({
            accountIdentityHash: FULL_FENCE.accountIdentityHash,
            runtimeGeneration: reads++ === 0
              ? FULL_FENCE.runtimeGeneration
              : '1'.repeat(32)
          })
        };
      }
    },
    ...[
      ['project id', 'projectId', 'project-recovery-other', 'PROJECT_ID_MISMATCH'],
      ['lane', 'lane', 'gallery-revision', 'LANE_MISMATCH'],
      ['execution id', 'executionId', 'execution-recovery-other', 'EXECUTION_ID_MISMATCH'],
      ['slot', 'slot', 2, 'SLOT_MISMATCH'],
      ['nonce', 'nonce', 'nonce-recovery-other', 'NONCE_MISMATCH'],
      ['fence epoch', 'fenceEpoch', 4, 'FENCE_EPOCH_MISMATCH']
    ].map(([name, field, value, reasonCode]) => ({
      name: `${name} inside final transaction`,
      reasonCode,
      projectBlocked: false,
      overrides: () => ({
        commit: async (input) => input.verifyFenceInTransaction({
          ...input.fullFence,
          [field]: value
        })
      })
    })),
    {
      name: 'claim identity inside final transaction',
      reasonCode: 'CLAIM_ID_MISMATCH',
      projectBlocked: false,
      overrides: () => ({
        commit: async (input) => input.verifyFenceInTransaction({
          ...input.fullFence,
          claimId: 'claim-recovery-other'
        })
      })
    },
    {
      name: 'project root identity',
      reasonCode: 'PROJECT_ROOT_IDENTITY_CONFLICT',
      projectBlocked: true,
      overrides: () => ({
        commit: async (input) => input.verifyFenceInTransaction({
          ...input.fullFence,
          projectRootIdentity: 'root-proof-recovery-other'
        })
      })
    },
    {
      name: 'formal output hash',
      reasonCode: 'FORMAL_OUTPUT_HASH_CONFLICT',
      projectBlocked: true,
      overrides: () => ({
        commit: async (input) => ({
          transactionFenceToken: await input.verifyFenceInTransaction(input.fullFence),
          pngSha256: 'f'.repeat(64)
        })
      })
    }
  ];

  for (const scenario of cases) {
    const fixture = await makeFixture(context);
    const harness = makeHarness(fixture, scenario.overrides(fixture));
    const result = await harness.createKernel().recoverClaim(harness.recoveryContext);
    assert.equal(
      result.state,
      scenario.projectBlocked ? 'project_integrity_blocked' : 'integrity_blocked',
      scenario.name
    );
    assert.equal(result.quarantinedResults[0].reasonCode, scenario.reasonCode, scenario.name);
    assert.equal(result.projectIntegrityBlocked, scenario.projectBlocked, scenario.name);
    assert.equal(harness.calls.projectBlocks.length, scenario.projectBlocked ? 1 : 0, scenario.name);
    assert.equal(harness.calls.capacityReleases.length, 1, scenario.name);
    assert.equal(
      harness.calls.capacityReleases[0].state,
      scenario.projectBlocked ? 'project_integrity_blocked' : 'integrity_blocked',
      scenario.name
    );
    assert.equal((await fixture.journal.inspect(CLAIM_FENCE)).state.overlay, 'integrity_blocked');
    assert.equal(harness.publication.versions.length, 0, scenario.name);
    if (scenario.transactionAuthorityReread === true) {
      assert.ok(harness.calls.accountReads.length >= 2, scenario.name);
      assert.equal(harness.calls.commits, 1, scenario.name);
    }
  }
});

test('final transaction rereads the invocation receipt and rejects changed PNG evidence', async (context) => {
  const fixture = await makeFixture(context);
  const authority = fixture.receipt;
  let reads = 0;
  const receipt = Object.freeze({
    ...authority,
    async readSnapshot() {
      const snapshot = await authority.readSnapshot();
      reads += 1;
      return reads === 1 ? snapshot : { ...snapshot, pngSha256: 'f'.repeat(64) };
    }
  });
  const harness = makeHarness(fixture, { receipt });
  const result = await harness.createKernel().recoverClaim(harness.recoveryContext);

  assert.equal(result.state, 'integrity_blocked');
  assert.equal(result.quarantinedResults[0].reasonCode, 'PNG_SHA256_MISMATCH');
  assert.ok(reads >= 2);
  assert.equal(harness.calls.commits, 1);
  assert.equal(harness.calls.projectBlocks.length, 0);
  assert.equal((await fixture.journal.inspect(CLAIM_FENCE)).state.overlay, 'integrity_blocked');
});

test('final transaction rejects changed revised Prompt or image completion time', async (context) => {
  for (const scenario of [
    {
      label: 'revised Prompt',
      reasonCode: 'PROMPT_EVIDENCE_MISMATCH',
      mutate: (snapshot) => ({ ...snapshot, revisedPrompt: `${snapshot.revisedPrompt} changed` })
    },
    {
      label: 'image completion time',
      reasonCode: 'INVOCATION_RECEIPT_CONFLICT',
      mutate: (snapshot) => ({
        ...snapshot,
        imageCompletedAt: new Date(Date.parse(snapshot.imageCompletedAt) + 1_000).toISOString()
      })
    }
  ]) {
    const fixture = await makeFixture(context);
    const authority = fixture.receipt;
    let reads = 0;
    const receipt = Object.freeze({
      ...authority,
      async readSnapshot() {
        const snapshot = await authority.readSnapshot();
        reads += 1;
        return reads === 1 ? snapshot : scenario.mutate(snapshot);
      }
    });
    const harness = makeHarness(fixture, { receipt });
    const result = await harness.createKernel().recoverClaim(harness.recoveryContext);

    assert.equal(result.state, 'integrity_blocked', scenario.label);
    assert.equal(
      result.quarantinedResults[0].reasonCode,
      scenario.reasonCode,
      scenario.label
    );
    assert.equal(harness.publication.versions.length, 0, scenario.label);
  }
});

test('locator, multiple-candidate, Prompt, PNG, source, and reference conflicts fail closed locally', async (context) => {
  const cases = [
    ['threadId', 'THREAD_ID_MISMATCH', { threadId: 'thread-recovery-other' }],
    ['turnId', 'TURN_ID_MISMATCH', { turnId: 'turn-recovery-other' }],
    ['itemId', 'ITEM_ID_MISMATCH', { itemId: 'item-recovery-other' }],
    ['Prompt', 'PROMPT_EVIDENCE_MISMATCH', { promptSha256: '1'.repeat(64) }],
    ['PNG', 'PNG_SHA256_MISMATCH', { pngSha256: '2'.repeat(64) }],
    ['source', 'SOURCE_FINGERPRINT_CHANGED', {
      sourceImageFingerprint: { byteLength: 77, sha256: '3'.repeat(64) }
    }],
    ['reference', 'REFERENCE_FINGERPRINT_CHANGED', {
      referenceFingerprints: [{ byteLength: 99, sha256: '4'.repeat(64) }]
    }]
  ];

  for (const [name, reasonCode, candidateChanges] of cases) {
    const fixture = await makeFixture(context);
    const harness = makeHarness(fixture, {
      readEvidence: async () => readyEvidence(fixture, {
        candidates: [candidateFor(fixture, candidateChanges)]
      })
    });
    const result = await harness.createKernel().recoverClaim(harness.recoveryContext);
    assert.equal(result.state, 'integrity_blocked', name);
    assert.equal(result.quarantinedResults[0].reasonCode, reasonCode, name);
    assert.equal(harness.calls.projectBlocks.length, 0, name);
    assert.equal(harness.calls.commits, 0, name);
    assert.deepEqual(
      harness.calls.capacityReleases.map(({ state }) => state),
      ['integrity_blocked'],
      name
    );
    const claim = await fixture.journal.inspect(CLAIM_FENCE);
    assert.equal(claim.state.stableState, 'image_recorded', name);
    assert.equal(claim.state.overlay, 'integrity_blocked', name);
    assert.equal(harness.publication.versions.length, 0, name);
  }

  const changedFileFixture = await makeFixture(context);
  const changedPng = Buffer.concat([PNG, Buffer.from([0])]);
  await writeFile(changedFileFixture.savedPath, changedPng);
  const changedFileHarness = makeHarness(changedFileFixture, {
    stage: async () => ({
      stagedPath: path.join(changedFileFixture.root, 'staging', 'changed.png'),
      pngSha256: createHash('sha256').update(
        await readFile(changedFileFixture.savedPath)
      ).digest('hex')
    })
  });
  const changedFile = await changedFileHarness.createKernel().recoverClaim(
    changedFileHarness.recoveryContext
  );
  assert.equal(changedFile.state, 'integrity_blocked');
  assert.equal(changedFile.quarantinedResults[0].reasonCode, 'PNG_SHA256_MISMATCH');
  assert.deepEqual(
    changedFileHarness.calls.capacityReleases.map(({ state }) => state),
    ['integrity_blocked']
  );
  assert.equal(changedFileHarness.calls.projectBlocks.length, 0);
  assert.equal(changedFileHarness.calls.commits, 0);
  assert.equal(
    (await changedFileFixture.journal.inspect(CLAIM_FENCE)).state.overlay,
    'integrity_blocked'
  );

  const fixture = await makeFixture(context);
  const harness = makeHarness(fixture, {
    readEvidence: async () => readyEvidence(fixture, {
      candidates: [candidateFor(fixture), candidateFor(fixture)]
    })
  });
  const result = await harness.createKernel().recoverClaim(harness.recoveryContext);
  assert.equal(result.state, 'integrity_blocked');
  assert.equal(result.quarantinedResults[0].reasonCode, 'MULTIPLE_IMAGE_CANDIDATES');
  assert.equal(harness.calls.projectBlocks.length, 0);
  assert.equal(harness.calls.commits, 0);
  assert.deepEqual(
    harness.calls.capacityReleases.map(({ state }) => state),
    ['integrity_blocked']
  );
  assert.equal((await fixture.journal.inspect(CLAIM_FENCE)).state.overlay, 'integrity_blocked');
});

test('filesystem failures at staging and commit stay retry_wait across a fresh kernel', async (context) => {
  for (const code of ['EPERM', 'EACCES', 'EROFS', 'ENOSPC']) {
    for (const persistencePoint of ['staging', 'commit']) {
      const fixture = await makeFixture(context);
      const failure = Object.assign(
        new Error(`${persistencePoint} persistence unavailable`),
        { code }
      );
      const overrides = persistencePoint === 'staging'
        ? { stage: async () => { throw failure; } }
        : {
            commit: async (input) => {
              await input.verifyFenceInTransaction(input.fullFence);
              throw failure;
            }
          };
      const harness = makeHarness(fixture, overrides);
      const first = await harness.createKernel().recoverClaim(
        harness.recoveryContext,
        { attempt: 0 }
      );
      const reopenedFixture = reopenFixture(fixture);
      const restartedHarness = makeHarness(reopenedFixture, {
        ...overrides
      });
      const restarted = await restartedHarness.createKernel().recoverClaim(
        restartedHarness.recoveryContext,
        { attempt: 1 }
      );

      for (const decision of [first, restarted]) {
        assert.equal(decision.state, 'retry_wait', `${code} at ${persistencePoint}`);
        assert.equal(decision.recovered, 0, `${code} at ${persistencePoint}`);
        assert.ok(decision.nextRetryAt, `${code} at ${persistencePoint}`);
      }
      const claim = await reopenedFixture.journal.inspect(CLAIM_FENCE);
      assert.equal(claim.state.overlay, 'environment_blocked', `${code} at ${persistencePoint}`);
      assert.equal(
        claim.state.stableState,
        persistencePoint === 'staging' ? 'image_recorded' : 'publishing',
        `${code} at ${persistencePoint}`
      );
      assert.equal((await reopenedFixture.journal.list()).length, 1, `${code} at ${persistencePoint}`);
      assert.equal((await reopenedFixture.receipt.readSnapshot()).stableState, 'image_recorded');
      assert.equal(harness.calls.capacityReleases.length, 0, `${code} at ${persistencePoint}`);
      assert.equal(restartedHarness.calls.capacityReleases.length, 0, `${code} at ${persistencePoint}`);
      assert.equal(harness.calls.projectBlocks.length, 0, `${code} at ${persistencePoint}`);
      assert.equal(restartedHarness.calls.projectBlocks.length, 0, `${code} at ${persistencePoint}`);
      assert.equal(harness.publication.versions.length, 0, `${code} at ${persistencePoint}`);
    }
  }
});

test('kernel retries only explicit environment failures and fails closed on other thrown errors', async (context) => {
  const userFixture = await makeFixture(context);
  const userHarness = makeHarness(userFixture, {
    readEvidence: async () => {
      const error = new Error('managed thread received a user message');
      error.code = 'MANAGED_THREAD_STEERED';
      throw error;
    }
  });
  const userResult = await userHarness.createKernel().recoverClaim(
    userHarness.recoveryContext
  );
  assert.equal(userResult.state, 'integrity_blocked');
  assert.equal(userResult.quarantinedResults[0].reasonCode, 'MANAGED_THREAD_STEERED');
  assert.equal(userResult.nextRetryAt, null);

  for (const scenario of ['unknown', 'provider_terminal']) {
    const fixture = await makeFixture(context);
    const harness = makeHarness(fixture, {
      readEvidence: async () => {
        if (scenario === 'unknown') throw new TypeError('invalid evidence contract');
        const error = new Error('official provider terminal state leaked into recovery');
        error.code = 'IMAGEGEN_PROVIDER_TERMINAL';
        error.providerTerminal = true;
        throw error;
      }
    });
    await assert.rejects(
      harness.createKernel().recoverClaim(harness.recoveryContext),
      scenario === 'unknown' ? /invalid evidence contract/u : /provider terminal/u
    );
    const claim = await fixture.journal.inspect(CLAIM_FENCE);
    assert.equal(claim.state.overlay, null, scenario);
    assert.equal(harness.calls.capacityReleases.length, 0, scenario);
  }
});

test('staged, evidence_verified, and publishing restarts use the verified staged PNG after the original disappears', async (context) => {
  for (const boundary of ['staged', 'evidence_verified', 'publishing']) {
    const fixture = await makeFixture(context);
    const originalJournal = fixture.journal;
    const failBefore = boundary === 'staged'
      ? 'evidence_verified'
      : boundary === 'evidence_verified'
        ? 'publishing'
        : null;
    let injected = false;
    const crashJournal = failBefore === null ? originalJournal : Object.freeze({
      ...originalJournal,
      async advanceStable(fence, stableState, evidenceSummary) {
        if (!injected && stableState === failBefore) {
          injected = true;
          const error = new Error(`crash before ${failBefore}`);
          error.code = 'EACCES';
          throw error;
        }
        return originalJournal.advanceStable(fence, stableState, evidenceSummary);
      }
    });
    const realStage = async (input) => {
      const bytes = await readFile(input.savedPath);
      const pngSha256 = createHash('sha256').update(bytes).digest('hex');
      assert.equal(pngSha256, input.expectedPngSha256);
      await mkdir(path.dirname(fixture.stagedPath), { recursive: true });
      await writeFile(fixture.stagedPath, bytes);
      return { stagedPath: fixture.stagedPath, pngSha256 };
    };
    const firstHarness = makeHarness(fixture, {
      stage: realStage,
      ...(boundary === 'publishing'
        ? {
            commit: async (input) => {
              await input.verifyFenceInTransaction(input.fullFence);
              const error = new Error('crash after publishing intent');
              error.code = 'EACCES';
              throw error;
            }
          }
        : {})
    });
    firstHarness.recoveryContext.journal = crashJournal;
    const first = await firstHarness.createKernel().recoverClaim(
      firstHarness.recoveryContext
    );
    assert.equal(first.state, 'retry_wait', boundary);
    assert.equal(
      (await originalJournal.inspect(CLAIM_FENCE)).state.stableState,
      boundary,
      boundary
    );
    assert.equal(firstHarness.calls.stages.length, 1, boundary);
    assert.equal(
      createHash('sha256').update(await readFile(fixture.stagedPath)).digest('hex'),
      PNG_SHA256,
      boundary
    );
    const receiptBeforeRestart = await readFile(fixture.receiptFile, 'utf8');
    await rm(fixture.savedPath);
    await assert.rejects(readFile(fixture.savedPath), { code: 'ENOENT' });

    const reopened = reopenFixture(fixture);
    const restartedHarness = makeHarness(reopened, {
      stage: async () => {
        throw new Error('restart must not restage from the original savedPath');
      },
      readEvidence: async () => {
        if (boundary !== 'staged') {
          throw new Error('verified Prompt evidence must not be recollected');
        }
        return readyEvidence(reopened);
      },
      verifyStage: async (input) => {
        const bytes = await readFile(input.stagedPath);
        return {
          stagedPath: input.stagedPath,
          pngSha256: createHash('sha256').update(bytes).digest('hex')
        };
      }
    });
    const recovered = await restartedHarness.createKernel().recoverClaim(
      restartedHarness.recoveryContext
    );

    assert.equal(recovered.state, 'recovered', boundary);
    assert.equal(restartedHarness.calls.stages.length, 0, boundary);
    assert.equal(restartedHarness.calls.stageVerifications.length, 1, boundary);
    assert.equal(
      restartedHarness.calls.evidenceReads.length,
      boundary === 'staged' ? 1 : 0,
      boundary
    );
    assert.equal(restartedHarness.calls.commits, 1, boundary);
    assert.deepEqual(restartedHarness.publication.versions, ['version-1'], boundary);
    assert.equal((await reopened.journal.list()).length, 1, boundary);
    assert.equal(await readFile(fixture.receiptFile, 'utf8'), receiptBeforeRestart, boundary);
  }
});

test('only a proven terminated turn returns no_trusted_image; uncertainty preserves the claim', async (context) => {
  const terminatedFixture = await makeFixture(context, {
    claimState: 'turn_started',
    receiptState: 'turn_started'
  });
  const terminatedHarness = makeHarness(terminatedFixture, {
    readEvidence: async () => ({
      state: 'terminated_without_image',
      threadId: LOCATOR.threadId,
      turnId: LOCATOR.turnId,
      itemId: null,
      turnWithoutImageEvidence: createTurnWithoutImageEvidence({
        evidenceId: 'recovery-no-image-claim-recovery-a',
        source: 'app_server_turn_read',
        runtimeGeneration: FULL_FENCE.runtimeGeneration,
        threadId: LOCATOR.threadId,
        turnId: LOCATOR.turnId,
        terminalStatus: 'completed',
        verifiedAt: '2026-08-29T01:00:00.000Z'
      }),
      candidates: []
    })
  });
  const terminated = await terminatedHarness.createKernel().recoverClaim(
    terminatedHarness.recoveryContext
  );
  assert.equal(terminated.state, 'no_trusted_image');
  assert.deepEqual(
    terminatedHarness.calls.capacityReleases.map(({ state }) => state),
    ['no_trusted_image']
  );
  assert.equal((await terminatedFixture.journal.list()).length, 1);

  const uncertainFixture = await makeFixture(context, {
    claimState: 'turn_started',
    receiptState: 'turn_started'
  });
  const uncertainHarness = makeHarness(uncertainFixture, {
    readEvidence: async () => ({
      state: 'uncertain',
      threadId: LOCATOR.threadId,
      turnId: LOCATOR.turnId,
      itemId: null,
      turnWithoutImageEvidence: null,
      candidates: []
    })
  });
  const uncertain = await uncertainHarness.createKernel().recoverClaim(
    uncertainHarness.recoveryContext
  );
  assert.equal(uncertain.state, 'retry_wait');
  assert.equal((await uncertainFixture.journal.inspect(CLAIM_FENCE)).state.overlay, 'environment_blocked');
  assert.equal(uncertainHarness.calls.capacityReleases.length, 0);
  assert.equal((await uncertainFixture.journal.list()).length, 1);
});

test('recheck retains ambiguous evidence, then rereads the exact original locator before completion', async (context) => {
  const fixture = await makeFixture(context);
  let conflictingPrompt = true;
  const harness = makeHarness(fixture, {
    readEvidence: async () => readyEvidence(fixture, {
      candidates: [candidateFor(fixture, conflictingPrompt
        ? { promptSha256: '4'.repeat(64) }
        : {})]
    })
  });
  const firstKernel = harness.createKernel();
  const blocked = await firstKernel.recoverClaim(harness.recoveryContext);
  assert.equal(blocked.state, 'integrity_blocked');
  assert.equal(blocked.quarantinedResults[0].reasonCode, 'PROMPT_EVIDENCE_MISMATCH');

  const reopenedFixture = reopenFixture(fixture);
  const exactReceipt = await reopenedFixture.receipt.readSnapshot();
  const recheckHarness = makeHarness(reopenedFixture, {
    readEvidence: async () => readyEvidence(reopenedFixture, {
      candidates: [candidateFor(reopenedFixture, conflictingPrompt
        ? { promptSha256: '4'.repeat(64) }
        : {})]
    })
  });
  const recheckKernel = recheckHarness.createKernel();
  const retained = await recheckKernel.recheckClaim(
    recheckHarness.recoveryContext,
    blocked.quarantinedResults[0]
  );
  assert.equal(retained.state, 'integrity_blocked');
  assert.equal((await reopenedFixture.journal.inspect(CLAIM_FENCE)).state.overlay, 'integrity_blocked');

  conflictingPrompt = false;
  const recovered = await recheckKernel.recheckClaim(
    recheckHarness.recoveryContext,
    blocked.quarantinedResults[0]
  );

  assert.equal(recovered.state, 'recovered');
  assert.equal(harness.calls.commits, 0);
  assert.equal(recheckHarness.calls.commits, 1);
  const recheckReads = recheckHarness.calls.evidenceReads.filter(({ recheck }) => recheck === true);
  assert.equal(recheckReads.length, 2);
  for (const input of recheckReads) {
    assert.deepEqual(input, {
      fullFence: FULL_FENCE,
      ...LOCATOR,
      promptSha256: PROMPT_SHA256,
      savedPath: fixture.savedPath,
      sourceImageFingerprint: SOURCE_FINGERPRINT,
      referenceFingerprints: REFERENCE_FINGERPRINTS,
      receiptState: exactReceipt.stableState,
      turnStartedAt: exactReceipt.turnStartedAt,
      imageStartedAt: exactReceipt.imageStartedAt,
      recheck: true
    });
  }
  assert.equal(recheckHarness.calls.stages.filter(({ recheck }) => recheck === true).length, 1);
  const claim = await reopenedFixture.journal.inspect(CLAIM_FENCE);
  assert.equal(claim.state.stableState, 'completed');
  assert.equal(claim.state.overlay, null);
  assert.equal(claim.integrityDispositions.length, 1);
  assert.equal(claim.integrityDispositions[0].action, 'recheck_quarantined_result');
  assert.equal(recheckHarness.calls.projectBlocks.length, 0);
});

test('recheck propagates a newly discovered formal output conflict to the project gate', async (context) => {
  const fixture = await makeFixture(context);
  const firstHarness = makeHarness(fixture, {
    readEvidence: async () => readyEvidence(fixture, {
      candidates: [candidateFor(fixture, { promptSha256: '4'.repeat(64) })]
    })
  });
  const localBlock = await firstHarness.createKernel().recoverClaim(
    firstHarness.recoveryContext
  );
  assert.equal(localBlock.state, 'integrity_blocked');
  assert.equal(localBlock.quarantinedResults[0].reasonCode, 'PROMPT_EVIDENCE_MISMATCH');

  const reopened = reopenFixture(fixture);
  const recheckHarness = makeHarness(reopened, {
    commit: async (input) => ({
      transactionFenceToken: await input.verifyFenceInTransaction(input.fullFence),
      pngSha256: 'f'.repeat(64)
    })
  });
  const recheckKernel = recheckHarness.createKernel();
  const escalated = await recheckKernel.recheckClaim(
    recheckHarness.recoveryContext,
    localBlock.quarantinedResults[0]
  );

  assert.equal(escalated.state, 'project_integrity_blocked');
  assert.equal(escalated.projectIntegrityBlocked, true);
  assert.equal(escalated.quarantinedResults[0].reasonCode, 'FORMAL_OUTPUT_HASH_CONFLICT');
  assert.equal(recheckHarness.calls.projectBlocks.length, 1);
  assert.equal(
    (await reopened.journal.inspect(CLAIM_FENCE)).overlayDiagnostic.reasonCode,
    'FORMAL_OUTPUT_HASH_CONFLICT'
  );

  const afterEscalation = await reopened.journal.inspect(CLAIM_FENCE);
  const second = await recheckKernel.recheckClaim(
    recheckHarness.recoveryContext,
    localBlock.quarantinedResults[0]
  );
  const afterSecond = await reopened.journal.inspect(CLAIM_FENCE);
  assert.equal(second.state, 'project_integrity_blocked');
  assert.equal(second.quarantinedResults[0].reasonCode, 'FORMAL_OUTPUT_HASH_CONFLICT');
  assert.equal(afterSecond.integrityBlockId, afterEscalation.integrityBlockId);
  assert.equal(
    afterSecond.integrityDispositions.length,
    afterEscalation.integrityDispositions.length,
    'stale local quarantine must not resolve the newer formal block'
  );
});
