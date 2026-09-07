import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  readProjectRootIdentity,
  readRevisionSourceSnapshot
} from '../engine/scripts/lib/image-revision/file-contracts.mjs';
import {
  getImageRevisionPaths,
  resolveRevisionSourcePath
} from '../engine/scripts/lib/image-revision/paths.mjs';
import {
  readImageRevisionProgress,
  writeImageRevisionProgress
} from '../engine/scripts/lib/image-revision/progress-contracts.mjs';
import {
  discardPreparedGalleryReceipt,
  prepareGalleryReceiptImmutable,
  writeGalleryReceiptImmutable
} from '../engine/scripts/lib/image-revision/receipt-contracts.mjs';
import {
  completePooledImageRevisionWorker,
  createPooledImageRevisionCoordinatorCapability,
  failPooledImageRevisionWorker,
  getPooledImageRevisionWorkerStatus,
  recoverPooledImageRevisionBatch,
  recoverPooledImageRevisionClaim,
  startPooledImageRevisionWorker
} from '../engine/scripts/lib/image-revision/pooled-worker.mjs';
import { enqueueImageRevisionBatch } from '../engine/scripts/lib/image-revision/queue-store.mjs';
import { writeImagegenPoolConfig } from '../engine/scripts/lib/imagegen-pool-config.mjs';
import { CLAIM_FENCE_FIELDS } from '../engine/scripts/lib/imagegen-claim-contract.mjs';
import {
  CHARACTER_TURNAROUND_PRESET_ID,
  getImageDerivationPreset,
  makeImageDerivationPresetSnapshot
} from '../engine/scripts/lib/image-revision/derivation-presets.mjs';
import {
  createImagegenProductionProjectIntegrityGate
} from '../src/server/imagegen-production-project-integrity-gate.mjs';
import {
  createGalleryImagegenLanePort
} from '../src/server/imagegen-production-lane-ports.mjs';
const execFileAsync = promisify(execFile);
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workerScript = path.join(repositoryRoot, 'engine', 'scripts', 'pipeline', 'imagegen_worker.mjs');
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const TEST_RUNTIME_GENERATION = 'b'.repeat(32);
const withOpenProjectIntegrity = (operation) => operation(Object.freeze({ test: true }));
const rawGalleryCoordinatorCapability = createPooledImageRevisionCoordinatorCapability();
const galleryCoordinatorCapability = Object.freeze({
  claimNext: (options) => rawGalleryCoordinatorCapability.claimNext(options),
  rehydrateClaim: (options) => rawGalleryCoordinatorCapability.rehydrateClaim(options),
  recover: (options) => rawGalleryCoordinatorCapability.recover({
    ...options,
    withProjectIntegrityClear: options.withProjectIntegrityClear ?? withOpenProjectIntegrity
  }),
  settleCompleted: (options) => rawGalleryCoordinatorCapability.settleCompleted({
    ...options,
    withProjectIntegrityClear: options.withProjectIntegrityClear ?? withOpenProjectIntegrity
  }),
  settleFailed: (options) => rawGalleryCoordinatorCapability.settleFailed({
    ...options,
    withProjectIntegrityClear: options.withProjectIntegrityClear ?? withOpenProjectIntegrity
  }),
  settleIsolated: (options) => rawGalleryCoordinatorCapability.settleIsolated(options)
});

const makeClaimFence = ({
  executionId,
  slot,
  lane,
  projectId = 'project-gallery-test',
  fenceEpoch = 0,
  claimId = crypto.randomUUID(),
  nonce = crypto.randomUUID()
}) => ({
  projectId,
  lane,
  executionId,
  slot,
  claimId,
  nonce,
  fenceEpoch,
  runtimeGeneration: TEST_RUNTIME_GENERATION
});

const claimFenceCliArgs = (fence) => [
  '--project-id', fence.projectId,
  '--lane', fence.lane,
  '--claim-id', fence.claimId,
  '--nonce', fence.nonce,
  '--fence-epoch', String(fence.fenceEpoch),
  '--runtime-generation', fence.runtimeGeneration
];

const runWorker = async (root, command, common, additional = [], env = {}) => {
  const { stdout } = await execFileAsync(process.execPath, [
    workerScript,
    root,
    'gallery',
    command,
    ...common,
    ...additional
  ], { cwd: repositoryRoot, encoding: 'utf8', env: { ...process.env, ...env } });
  return JSON.parse(stdout);
};

const deferred = () => {
  let resolve;
  const promise = new Promise((settle) => { resolve = settle; });
  return { promise, resolve };
};

const makeGalleryPublicationFixture = async (suffix, {
  lane = 'gallery-revision',
  confirmedStyle = false
} = {}) => {
  const root = await mkdtemp(path.join(os.tmpdir(), `ka-gallery-gated-${suffix}-`));
  const paths = getImageRevisionPaths(root);
  const derivation = lane === 'gallery-derivation';
  const assetType = derivation ? 'characters' : 'props';
  const assetId = `${derivation ? 'CHAR' : 'PROP'}-${suffix.toUpperCase()}01-EP1`;
  const sourcePath = `输出/资产图/${derivation ? '角色' : '道具'}/${assetId}_${derivation ? '角色' : '道具'}.png`;
  const sourceAbsolute = path.join(root, ...sourcePath.split('/'));
  await mkdir(path.dirname(sourceAbsolute), { recursive: true });
  await writeFile(sourceAbsolute, PNG);
  const source = resolveRevisionSourcePath(paths, sourcePath);
  const snapshot = await readRevisionSourceSnapshot(paths, source);
  const projectRootIdentity = await readProjectRootIdentity(paths);
  if (confirmedStyle) {
    await mkdir(path.join(root, 'cache/screenplay'), { recursive: true });
    await writeFile(path.join(root, 'cache/screenplay/asset-identity-usage.json'), JSON.stringify({
      version: 1, assets: [{ assetId, category: assetType, internalEntityId: 'subject-a', internalAssetId: 'style-a',
        entityName: '主体', assetName: '主体（造型）', isDefault: true, decision: 'new', reason: '已确认' }]
    }));
  }
  const batchId = `rev-batch-${suffix.repeat(32)}`;
  await enqueueImageRevisionBatch({
    skillRoot: root,
    batchId,
    requests: [{
      assetKey: `${assetType}:${assetId}`,
      assetId,
      assetName: confirmedStyle ? '主体（造型）' : `项目阻断道具 ${suffix}`,
      assetType,
      parentImageId: `img-${suffix.repeat(64)}`,
      sourcePath,
      sourceSha256: snapshot.sha256,
      sourceSize: snapshot.size,
      projectRootIdentity,
      basePrompt: `项目阻断道具 ${suffix} 原始提示词`,
      revisionInstruction: lane === 'gallery-derivation'
        ? '内置衍生预设：角色三视图 v1'
        : '保持构图，只调整材质',
      ...(lane === 'gallery-derivation' ? {
        presetSnapshot: makeImageDerivationPresetSnapshot(
          getImageDerivationPreset(CHARACTER_TURNAROUND_PRESET_ID)
        )
      } : {})
    }]
  });
  const executionId = `execution-${suffix.repeat(32)}`;
  const claimFence = makeClaimFence({
    executionId,
    slot: 1,
    lane
  });
  const claim = await galleryCoordinatorCapability.claimNext({
    root,
    executionId,
    batchId,
    slot: 1,
    concurrency: 3,
    claimFence
  });
  const codexRoot = path.join(root, 'codex-home');
  const sessionId = `019f7d28-1b8c-7de1-a6ed-a317330fe8b${suffix}`;
  const callId = `exec-0d65b63d-8925-47b4-b695-fbf755f502d${suffix}`;
  const generatedImageRoot = path.join(codexRoot, 'generated_images');
  const generatedPath = path.join(generatedImageRoot, sessionId, `${callId}.png`);
  await mkdir(path.dirname(generatedPath), { recursive: true });
  await writeFile(generatedPath, PNG);
  const sessionRoot = path.join(codexRoot, 'sessions');
  await mkdir(sessionRoot, { recursive: true });
  await writeFile(path.join(sessionRoot, `${sessionId}.jsonl`), `${JSON.stringify({
    timestamp: '2026-08-29T01:02:03.000Z',
    type: 'event_msg',
    payload: {
      type: 'image_generation_end',
      status: 'completed',
      call_id: callId,
      saved_path: generatedPath,
      revised_prompt: `项目阻断 Gallery ${suffix} 最终提示词`
    }
  })}\n`, 'utf8');
  const claimedProgress = await readImageRevisionProgress(paths);
  const [imageId, state] = Object.entries(claimedProgress.items)[0];
  return {
    root,
    paths,
    batchId,
    executionId,
    claim,
    claimFence,
    projectRootIdentity,
    imageId,
    outputAbsolute: path.join(root, ...state.outputPath.split('/')),
    generatedPath,
    generatedImageRoot,
    sessionRoots: [sessionRoot]
  };
};

const blockGalleryProject = (gate, fixture) => gate.blockProject({
  fullFence: {
    accountIdentityHash: 'e'.repeat(64),
    projectRootIdentity: fixture.projectRootIdentity,
    ...fixture.claimFence
  },
  reasonCode: 'GALLERY_RECEIPT_CONFLICT',
  quarantinedResult: {
    version: 1,
    claimId: fixture.claimFence.claimId,
    executionId: fixture.claimFence.executionId,
    lane: fixture.claimFence.lane,
    assetKey: fixture.claim.queueItemKey,
    reasonCode: 'GALLERY_RECEIPT_CONFLICT',
    message: 'gallery receipt conflict injected before final publication',
    generatedImagePath: null,
    pngSha256: null,
    threadId: null,
    turnId: null,
    itemId: null,
    createdAt: '2026-08-29T00:00:00.000Z',
    availableActions: ['recheck_quarantined_result', 'discard_quarantined_result']
  }
});

for (const [index, lane] of ['gallery-revision', 'gallery-derivation'].entries()) test(`confirmed style ${lane} enqueues, claims and publishes in its identity delivery folder`, async (t) => {
  const fixture = await makeGalleryPublicationFixture(index ? '7' : '8', { lane, confirmedStyle: true });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  assert.match(fixture.outputAbsolute.replaceAll('\\', '/'), /主体--[a-f0-9]{16}\/造型--[a-f0-9]{16}\/.*_img-/u);
  await galleryCoordinatorCapability.settleCompleted({
    root: fixture.root, executionId: fixture.executionId, batchId: fixture.batchId, slot: 1,
    concurrency: 3, claimFence: fixture.claimFence, generatedPath: fixture.generatedPath,
    generatedImageRoot: fixture.generatedImageRoot, sessionRoots: fixture.sessionRoots
  });
  const state = (await readImageRevisionProgress(fixture.paths)).items[fixture.imageId];
  assert.equal(state.status, 'completed');
  assert.deepEqual(await readFile(fixture.outputAbsolute), PNG);
  const receipt = JSON.parse(await readFile(path.join(fixture.root, state.galleryReceiptPath), 'utf8'));
  assert.equal(receipt.outputPath, state.outputPath);
  assert.equal(receipt.imageId, fixture.imageId);
});

const galleryFormalPublicationPaths = (fixture) => {
  const pngSha256 = crypto.createHash('sha256').update(PNG).digest('hex');
  return Object.freeze({
    output: fixture.outputAbsolute,
    galleryReceipt: path.join(fixture.paths.galleryReceiptRoot, `${fixture.imageId}.json`),
    galleryBlob: path.join(
      fixture.paths.galleryBlobRoot,
      pngSha256.slice(0, 2),
      `${pngSha256}.png`
    )
  });
};

const assertGalleryFormalPublicationAbsent = async (fixture) => {
  await Promise.all(Object.values(galleryFormalPublicationPaths(fixture)).map(
    (target) => assert.rejects(stat(target), { code: 'ENOENT' })
  ));
  const progress = await readImageRevisionProgress(fixture.paths);
  assert.notEqual(progress.items[fixture.imageId].status, 'completed');
  assert.equal(progress.items[fixture.imageId].galleryReceiptPath, undefined);
};

test('server recovery uses the frozen Gallery prompt when App Server omits revisedPrompt', async (t) => {
  const fixture = await makeGalleryPublicationFixture('6', {
    lane: 'gallery-derivation'
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const queue = JSON.parse(await readFile(fixture.paths.queuePath, 'utf8'));
  const item = queue.items.find((candidate) => candidate.imageId === fixture.imageId);
  assert.ok(item?.effectivePrompt);
  const sessionId = path.basename(path.dirname(fixture.generatedPath));
  const callId = path.basename(fixture.generatedPath, path.extname(fixture.generatedPath));
  const pngSha256 = crypto.createHash('sha256').update(PNG).digest('hex');

  await galleryCoordinatorCapability.settleCompleted({
    root: fixture.root,
    executionId: fixture.executionId,
    batchId: fixture.batchId,
    slot: 1,
    concurrency: 3,
    claimFence: fixture.claimFence,
    generatedPath: fixture.generatedPath,
    generatedImageRoot: fixture.generatedImageRoot,
    sessionRoots: fixture.sessionRoots,
    recoveryPromptEvidence: {
      version: 1,
      kind: 'imagegen-revised-prompt-evidence',
      claimType: 'revision',
      claimId: fixture.imageId,
      nonce: fixture.claimFence.nonce,
      sessionId,
      callId,
      eventTimestamp: '2026-08-30T01:02:03.000Z',
      savedImageSha256: pngSha256,
      revisedPrompt: null
    },
    recoveryExpectedPromptSha256: crypto
      .createHash('sha256')
      .update(item.effectivePrompt, 'utf8')
      .digest('hex')
  });

  const progress = await readImageRevisionProgress(fixture.paths);
  const completed = progress.items[fixture.imageId];
  const receipt = JSON.parse(await readFile(
    path.resolve(fixture.root, ...completed.galleryReceiptPath.split('/')),
    'utf8'
  ));
  assert.equal(receipt.usedPrompt, item.effectivePrompt);
});

test('project integrity blocks Gallery normal and recovery publication at the final boundary', async (t) => {
  await t.test('normal completion', async (context) => {
    const fixture = await makeGalleryPublicationFixture('7', {
      lane: 'gallery-derivation'
    });
    context.after(() => rm(fixture.root, { recursive: true, force: true }));
    const gateFile = path.join(fixture.root, 'project-integrity-gate.normal.json');
    const gate = createImagegenProductionProjectIntegrityGate({ storeFile: gateFile });
    const beforeFinalCommit = deferred();
    const releaseFinalCommit = deferred();
    const completing = galleryCoordinatorCapability.settleCompleted({
      root: fixture.root,
      executionId: fixture.executionId,
      batchId: fixture.batchId,
      slot: 1,
      concurrency: 3,
      claimFence: fixture.claimFence,
      generatedPath: fixture.generatedPath,
      generatedImageRoot: fixture.generatedImageRoot,
      sessionRoots: fixture.sessionRoots,
      withProjectIntegrityClear: (operation) => gate.withProjectIntegrityClear({
        projectId: fixture.claimFence.projectId
      }, operation),
      maybeFault: async (phase) => {
        if (phase !== 'before_final_commit') return;
        beforeFinalCommit.resolve();
        await releaseFinalCommit.promise;
      }
    });
    await beforeFinalCommit.promise;
    await assertGalleryFormalPublicationAbsent(fixture);
    await blockGalleryProject(gate, fixture);
    releaseFinalCommit.resolve();

    await assert.rejects(completing, { code: 'PROJECT_INTEGRITY_GATE_ACTIVE' });
    await assertGalleryFormalPublicationAbsent(fixture);
    assert.equal(await gate.readProjectGate({ projectId: fixture.claimFence.projectId }), true);
    assert.equal(await createImagegenProductionProjectIntegrityGate({
      storeFile: gateFile
    }).readProjectGate({ projectId: fixture.claimFence.projectId }), true);
  });

  await t.test('staged recovery', async (context) => {
    const fixture = await makeGalleryPublicationFixture('8', {
      lane: 'gallery-derivation'
    });
    context.after(() => rm(fixture.root, { recursive: true, force: true }));
    await assert.rejects(
      galleryCoordinatorCapability.settleCompleted({
        root: fixture.root,
        executionId: fixture.executionId,
        batchId: fixture.batchId,
        slot: 1,
        concurrency: 3,
        claimFence: fixture.claimFence,
        generatedPath: fixture.generatedPath,
        generatedImageRoot: fixture.generatedImageRoot,
        sessionRoots: fixture.sessionRoots,
        maybeFault: (phase) => {
          if (phase === 'before_final_commit') {
            throw new Error('leave Gallery artifacts staged for recovery');
          }
        }
      }),
      /leave Gallery artifacts staged for recovery/u
    );
    const recoveryPort = createGalleryImagegenLanePort({
      lane: 'gallery-derivation',
      galleryRevisionSupervisor: {
        listPendingActions: async () => [],
        beginManagedDispatch: async () => { throw new Error('not called'); }
      },
      resolveProjectRecord: async () => ({
        rootPath: fixture.root,
        identity: fixture.projectRootIdentity,
        metadata: { projectId: fixture.claimFence.projectId }
      })
    });
    const execution = {
      projectId: fixture.claimFence.projectId,
      projectRoot: fixture.root,
      projectRootIdentity: fixture.projectRootIdentity,
      executionId: fixture.executionId,
      batchId: fixture.batchId,
      concurrency: 3,
      workerCount: 1
    };
    const gateFile = path.join(fixture.root, 'project-integrity-gate.recovery.json');
    const gate = createImagegenProductionProjectIntegrityGate({ storeFile: gateFile });
    const queue = JSON.parse(await readFile(fixture.paths.queuePath, 'utf8'));
    const item = queue.items.find((candidate) => candidate.imageId === fixture.imageId);
    const promptSha256 = crypto.createHash('sha256')
      .update(item.effectivePrompt, 'utf8')
      .digest('hex');
    const pngSha256 = crypto.createHash('sha256').update(PNG).digest('hex');
    const verifiedEvidence = {
      threadId: 'thread-gallery-recovery',
      turnId: 'turn-gallery-recovery',
      itemId: 'item-gallery-recovery',
      promptSha256,
      sourceImageFingerprint: null,
      referenceFingerprints: [],
      stagedPath: fixture.generatedPath,
      pngSha256
    };
    let recoveryCommitAttempted = false;
    const recovering = recoveryPort.commitRecovered({
      execution,
      fullFence: {
        accountIdentityHash: 'e'.repeat(64),
        projectRootIdentity: fixture.projectRootIdentity,
        ...fixture.claimFence
      },
      assetKey: fixture.claim.queueItemKey,
      receipt: {
        threadId: verifiedEvidence.threadId,
        turnId: verifiedEvidence.turnId,
        itemId: verifiedEvidence.itemId,
        promptSha256,
        sourceImageFingerprint: null,
        referenceFingerprints: [],
        savedPath: fixture.generatedPath,
        pngSha256,
        imageCompletedAt: '2026-08-19T03:04:05.000Z',
        revisedPrompt: '项目阻断前已验证的 Gallery Prompt'
      },
      staged: {
        stagedPath: fixture.generatedPath,
        pngSha256
      },
      evidenceSummary: verifiedEvidence,
      generatedImageRoot: fixture.generatedImageRoot,
      sessionRoots: fixture.sessionRoots,
      withProjectIntegrityClear: async (operation) => {
        await blockGalleryProject(gate, fixture);
        return gate.withProjectIntegrityClear({
          projectId: fixture.claimFence.projectId
        }, operation);
      },
      verifyFenceInTransaction: async () => {
        recoveryCommitAttempted = true;
        return Object.freeze({ committed: true });
      }
    });

    await assert.rejects(recovering, { code: 'PROJECT_INTEGRITY_GATE_ACTIVE' });
    assert.equal(recoveryCommitAttempted, false);
    await assertGalleryFormalPublicationAbsent(fixture);
    assert.equal(await gate.readProjectGate({ projectId: fixture.claimFence.projectId }), true);
    assert.equal(await createImagegenProductionProjectIntegrityGate({
      storeFile: gateFile
    }).readProjectGate({ projectId: fixture.claimFence.projectId }), true);
  });

  await t.test('clear gate publishes one immutable receipt across exact replay', async (context) => {
    const fixture = await makeGalleryPublicationFixture('9');
    context.after(() => rm(fixture.root, { recursive: true, force: true }));
    const gate = createImagegenProductionProjectIntegrityGate({
      storeFile: path.join(fixture.root, 'project-integrity-gate.clear.json')
    });
    let gateEntries = 0;
    let fenceChecks = 0;
    const withProjectIntegrityClear = (operation) => {
      gateEntries += 1;
      return gate.withProjectIntegrityClear({
        projectId: fixture.claimFence.projectId
      }, operation);
    };
    const verifyFenceInTransaction = async () => {
      fenceChecks += 1;
    };
    await galleryCoordinatorCapability.settleCompleted({
      root: fixture.root,
      executionId: fixture.executionId,
      batchId: fixture.batchId,
      slot: 1,
      concurrency: 3,
      claimFence: fixture.claimFence,
      generatedPath: fixture.generatedPath,
      generatedImageRoot: fixture.generatedImageRoot,
      sessionRoots: fixture.sessionRoots,
      withProjectIntegrityClear,
      verifyFenceInTransaction
    });
    const publication = galleryFormalPublicationPaths(fixture);
    const originalReceipt = await readFile(publication.galleryReceipt, 'utf8');
    const replay = await galleryCoordinatorCapability.settleCompleted({
      root: fixture.root,
      executionId: fixture.executionId,
      batchId: fixture.batchId,
      slot: 1,
      concurrency: 3,
      claimFence: fixture.claimFence,
      generatedPath: fixture.generatedPath,
      generatedImageRoot: fixture.generatedImageRoot,
      sessionRoots: fixture.sessionRoots,
      withProjectIntegrityClear,
      verifyFenceInTransaction
    });
    assert.equal(replay.claimId, fixture.claimFence.claimId);
    assert.equal(gateEntries, 2, 'normal completion and exact replay both enter the gate');
    assert.equal(fenceChecks, 2, 'exact replay re-proves the fence inside the lane transaction');
    assert.equal(await readFile(publication.galleryReceipt, 'utf8'), originalReceipt);
    assert.deepEqual(
      (await readdir(path.dirname(publication.galleryReceipt)))
        .filter((name) => name.endsWith('.json')),
      [path.basename(publication.galleryReceipt)]
    );

    const expectedReceipt = JSON.parse(originalReceipt);
    const alternateBlobPathReceipt = {
      ...expectedReceipt,
      blobPath: path.posix.join(
        'state',
        'gallery',
        'blobs',
        expectedReceipt.file.sha256.slice(0, 2),
        `${expectedReceipt.file.sha256}.png`
      )
    };
    assert.notEqual(alternateBlobPathReceipt.blobPath, expectedReceipt.blobPath);
    await writeFile(
      publication.galleryReceipt,
      `${JSON.stringify(alternateBlobPathReceipt, null, 2)}\n`,
      'utf8'
    );
    const historicalReplay = await writeGalleryReceiptImmutable(
      fixture.paths,
      expectedReceipt
    );
    assert.equal(historicalReplay.reused, true);
    assert.equal(historicalReplay.receipt.blobPath, alternateBlobPathReceipt.blobPath);
    const preparedHistoricalReplay = await prepareGalleryReceiptImmutable(
      fixture.paths,
      expectedReceipt,
      { sourcePath: fixture.outputAbsolute }
    );
    try {
      const replay = await writeGalleryReceiptImmutable(
        fixture.paths,
        expectedReceipt,
        { preparedPublication: preparedHistoricalReplay }
      );
      assert.equal(replay.reused, true);
      assert.equal(replay.receipt.blobPath, alternateBlobPathReceipt.blobPath);
    } finally {
      await discardPreparedGalleryReceipt(preparedHistoricalReplay);
    }
    const tamperedHistoricalReceipt = {
      ...alternateBlobPathReceipt,
      revisionInstruction: `${alternateBlobPathReceipt.revisionInstruction} tampered`
    };
    await writeFile(
      publication.galleryReceipt,
      `${JSON.stringify(tamperedHistoricalReceipt, null, 2)}\n`,
      'utf8'
    );
    await assert.rejects(
      writeGalleryReceiptImmutable(fixture.paths, expectedReceipt),
      (error) => error?.reasonCode === 'GALLERY_RECEIPT_CONFLICT'
    );
    await writeFile(publication.galleryReceipt, originalReceipt, 'utf8');

    const { blobPath: _blobPath, ...legacyFields } = expectedReceipt;
    const legacyReceipt = { ...legacyFields, version: 1 };
    await writeFile(
      publication.galleryReceipt,
      `${JSON.stringify(legacyReceipt, null, 2)}\n`,
      'utf8'
    );
    const preparedLegacyReplay = await prepareGalleryReceiptImmutable(
      fixture.paths,
      expectedReceipt,
      { sourcePath: fixture.outputAbsolute }
    );
    try {
      const legacyReplay = await writeGalleryReceiptImmutable(
        fixture.paths,
        expectedReceipt,
        { preparedPublication: preparedLegacyReplay }
      );
      assert.equal(legacyReplay.reused, true);
      assert.equal(legacyReplay.receipt.version, 1);
    } finally {
      await discardPreparedGalleryReceipt(preparedLegacyReplay);
    }
    await writeFile(publication.galleryReceipt, originalReceipt, 'utf8');

    await writeFile(publication.output, Buffer.from('tampered formal Gallery PNG', 'utf8'));
    await assert.rejects(
      galleryCoordinatorCapability.settleCompleted({
        root: fixture.root,
        executionId: fixture.executionId,
        batchId: fixture.batchId,
        slot: 1,
        concurrency: 3,
        claimFence: fixture.claimFence,
        generatedPath: fixture.generatedPath,
        generatedImageRoot: fixture.generatedImageRoot,
        sessionRoots: fixture.sessionRoots,
        withProjectIntegrityClear,
        verifyFenceInTransaction
      }),
      { code: 'FORMAL_OUTPUT_HASH_CONFLICT' }
    );
    assert.equal(gateEntries, 3, 'tampered replay still enters the project gate');
    assert.equal(
      fenceChecks,
      2,
      'tampered formal Gallery PNG is rejected before scheduler authority can be confirmed'
    );

  });

  await t.test('an invalid immutable receipt is project-blocking and never overwritten', async (context) => {
    const fixture = await makeGalleryPublicationFixture('0');
    context.after(() => rm(fixture.root, { recursive: true, force: true }));
    const publication = galleryFormalPublicationPaths(fixture);
    const conflictingReceipt = '{"version":999,"kind":"foreign-receipt"}\n';
    await mkdir(path.dirname(publication.galleryReceipt), { recursive: true });
    await writeFile(publication.galleryReceipt, conflictingReceipt, 'utf8');
    const gate = createImagegenProductionProjectIntegrityGate({
      storeFile: path.join(fixture.root, 'project-integrity-gate.receipt-conflict.json')
    });

    await assert.rejects(
      galleryCoordinatorCapability.settleCompleted({
        root: fixture.root,
        executionId: fixture.executionId,
        batchId: fixture.batchId,
        slot: 1,
        concurrency: 3,
        claimFence: fixture.claimFence,
        generatedPath: fixture.generatedPath,
        generatedImageRoot: fixture.generatedImageRoot,
        sessionRoots: fixture.sessionRoots,
        withProjectIntegrityClear: (operation) => gate.withProjectIntegrityClear({
          projectId: fixture.claimFence.projectId
        }, operation)
      }),
      (error) => error?.reasonCode === 'GALLERY_RECEIPT_CONFLICT'
    );

    assert.equal(await readFile(publication.galleryReceipt, 'utf8'), conflictingReceipt);
    await Promise.all([
      publication.output,
      publication.galleryBlob
    ].map((target) => assert.rejects(stat(target), { code: 'ENOENT' })));
    const progress = await readImageRevisionProgress(fixture.paths);
    assert.notEqual(progress.items[fixture.imageId].status, 'completed');
    assert.equal(progress.items[fixture.imageId].galleryReceiptPath, undefined);
  });
});

test('derivation owns an independent four-slot pool while revision slots are full', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-gallery-lanes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = getImageRevisionPaths(root);
  const assetId = 'CHAR-001-EP1';
  const sourcePath = `输出/资产图/角色/${assetId}_角色.png`;
  const absolute = path.join(root, ...sourcePath.split('/'));
  await mkdir(path.dirname(absolute), { recursive: true });
  await writeFile(absolute, PNG);
  const source = resolveRevisionSourcePath(paths, sourcePath);
  const snapshot = await readRevisionSourceSnapshot(paths, source);
  const projectRootIdentity = await readProjectRootIdentity(paths);
  const commonRequest = {
    assetKey: `characters:${assetId}`,
    assetId,
    assetName: '并发通道测试角色',
    assetType: 'characters',
    parentImageId: `img-${'a'.repeat(64)}`,
    sourcePath,
    sourceSha256: snapshot.sha256,
    sourceSize: snapshot.size,
    projectRootIdentity,
    basePrompt: '角色原始提示词'
  };
  const revisionBatchId = `rev-batch-${'1'.repeat(32)}`;
  const derivationBatchId = `rev-batch-${'2'.repeat(32)}`;
  await enqueueImageRevisionBatch({
    skillRoot: root,
    batchId: revisionBatchId,
    requests: Array.from({ length: 4 }, (_, index) => ({
      ...commonRequest,
      revisionInstruction: `普通返修 ${index + 1}`
    }))
  });
  const presetSnapshot = makeImageDerivationPresetSnapshot(
    getImageDerivationPreset(CHARACTER_TURNAROUND_PRESET_ID)
  );
  await enqueueImageRevisionBatch({
    skillRoot: root,
    batchId: derivationBatchId,
    requests: Array.from({ length: 4 }, () => ({
      ...commonRequest,
      revisionInstruction: '内置衍生预设：角色三视图 v1',
      presetSnapshot
    }))
  });

  const start = (batchId, executionId, slot) => {
    const lane = batchId === derivationBatchId
      ? 'gallery-derivation'
      : 'gallery-revision';
    return galleryCoordinatorCapability.claimNext({
      root,
      executionId,
      batchId,
      slot,
      concurrency: 4,
      claimFence: makeClaimFence({ executionId, slot, lane })
    });
  };
  const revisionExecution = `execution-${'3'.repeat(32)}`;
  await assert.rejects(
    startPooledImageRevisionWorker({
      root,
      executionId: revisionExecution,
      batchId: revisionBatchId,
      slot: 1,
      concurrency: 4
    }),
    (error) => error?.code === 'GLOBAL_SCHEDULER_REQUIRED'
  );
  const revisionClaims = [];
  for (let slot = 1; slot <= 4; slot += 1) {
    revisionClaims.push(await start(revisionBatchId, revisionExecution, slot));
  }
  assert.equal(revisionClaims.every((claim) => claim.done === false), true);

  const derivationExecution = `execution-${'4'.repeat(32)}`;
  const first = await start(derivationBatchId, derivationExecution, 1);
  const second = await start(derivationBatchId, derivationExecution, 2);
  const third = await start(derivationBatchId, derivationExecution, 3);
  const fourth = await start(derivationBatchId, derivationExecution, 4);
  assert.equal(first.done, false);
  assert.equal(second.done, false);
  assert.equal(third.done, false);
  assert.equal(fourth.done, false);

  await assert.rejects(stat(paths.poolStatePath), /ENOENT/u);
  await assert.rejects(stat(paths.derivationPoolStatePath), /ENOENT/u);
  await galleryCoordinatorCapability.settleFailed({
    root,
    executionId: derivationExecution,
    slot: 1,
    concurrency: 4,
    claimFence: first.claimFence,
    errorCode: 'SERVICE_BUSY'
  });
  const derivationProgressBeforeRehydrate = await readFile(paths.progressPath, 'utf8');
  const terminalDerivation = await galleryCoordinatorCapability.rehydrateClaim({
    root,
    executionId: derivationExecution,
    batchId: derivationBatchId,
    slot: 1,
    concurrency: 4,
    claimFence: first.claimFence
  });
  assert.equal(terminalDerivation.done, true);
  assert.equal(terminalDerivation.recoveryState, 'terminal');
  assert.equal(await readFile(paths.progressPath, 'utf8'), derivationProgressBeforeRehydrate);
  await assert.rejects(stat(paths.poolStatePath), /ENOENT/u);
  await assert.rejects(stat(paths.derivationPoolStatePath), /ENOENT/u);

  const mixedBatchId = `rev-batch-${'5'.repeat(32)}`;
  await enqueueImageRevisionBatch({
    skillRoot: root,
    batchId: mixedBatchId,
    requests: [{
      ...commonRequest,
      revisionInstruction: '普通返修'
    }, {
      ...commonRequest,
      revisionInstruction: '内置衍生预设：角色三视图 v1',
      presetSnapshot
    }]
  });
  await assert.rejects(
    start(mixedBatchId, `execution-${'6'.repeat(32)}`, 1),
    /批次混用了返修与衍生任务/u
  );
});

test('gallery pool claims without duplicates and lowers only its effective concurrency on throttling', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-gallery-pool-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = getImageRevisionPaths(root);
  const sourceRecords = [];
  for (let index = 1; index <= 4; index += 1) {
    const assetId = `PROP-00${index}-EP1`;
    const sourcePath = `输出/资产图/道具/${assetId}_道具.png`;
    const absolute = path.join(root, ...sourcePath.split('/'));
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, PNG);
    const source = resolveRevisionSourcePath(paths, sourcePath);
    const snapshot = await readRevisionSourceSnapshot(paths, source);
    sourceRecords.push({ assetId, sourcePath, snapshot });
  }
  const projectRootIdentity = await readProjectRootIdentity(paths);
  const batchId = `rev-batch-${'b'.repeat(32)}`;
  await enqueueImageRevisionBatch({
    skillRoot: root,
    batchId,
    requests: sourceRecords.map(({ assetId, sourcePath, snapshot }, index) => ({
      assetKey: `props:${assetId}`,
      assetId,
      assetName: `道具 ${index + 1}`,
      assetType: 'props',
      parentImageId: `img-${String(index + 1).repeat(64)}`,
      sourcePath,
      sourceSha256: snapshot.sha256,
      sourceSize: snapshot.size,
      projectRootIdentity,
      basePrompt: `道具 ${index + 1} 的原始提示词`,
      revisionInstruction: '只调整材质，不改变构图'
    }))
  });

  const executionId = `execution-${'c'.repeat(32)}`;
  const fences = new Map();
  const fenceFor = (slot, id = executionId, explicitFence = null) => {
    const key = `${id}:${slot}`;
    const fence = explicitFence ?? fences.get(key) ?? makeClaimFence({
      executionId: id,
      slot,
      lane: 'gallery-revision'
    });
    fences.set(key, fence);
    return fence;
  };
  const commonFor = (slot, id = executionId, explicitFence = null) => {
    const fence = fenceFor(slot, id, explicitFence);
    return [
      '--execution-id', id,
      '--batch-id', batchId,
      '--slot', String(slot),
      '--concurrency', '3',
      ...claimFenceCliArgs(fence)
    ];
  };
  const claimFor = (slot, id = executionId, explicitFence = null) => (
    galleryCoordinatorCapability.claimNext({
      root,
      executionId: id,
      batchId,
      slot,
      concurrency: 3,
      claimFence: fenceFor(slot, id, explicitFence)
    })
  );
  const legacyProgress = await readImageRevisionProgress(paths);
  legacyProgress.paused = true;
  legacyProgress.pausedAt = '2026-08-19T00:00:00.000Z';
  await writeFile(paths.progressPath, `${JSON.stringify(legacyProgress, null, 2)}\n`, 'utf8');
  const waiting = await runWorker(root, 'status', commonFor(1));
  assert.deepEqual(waiting, { done: false });
  await assert.rejects(
    runWorker(root, 'start', [
      '--execution-id', executionId,
      '--batch-id', batchId,
      '--slot', '1',
      '--concurrency', '3'
    ]),
    /WORKER_RUNTIME_FAILED/u
  );
  const progressBeforeDeniedStart = await readFile(paths.progressPath, 'utf8');
  await assert.rejects(
    runWorker(root, 'start', commonFor(1)),
    /GLOBAL_SCHEDULER_REQUIRED/u
  );
  assert.equal(await readFile(paths.progressPath, 'utf8'), progressBeforeDeniedStart);
  const claims = await Promise.all([1, 2, 3].map((slot) => (
    claimFor(slot)
  )));
  assert.equal(new Set(claims.map((claim) => claim.claimId)).size, 3);
  assert.equal(claims.every((claim) => claim.claimId !== claim.claimFence.nonce), true);
  assert.equal(claims.every((claim) => (
    JSON.stringify(Object.keys(claim.claimFence)) === JSON.stringify(CLAIM_FENCE_FIELDS)
  )), true);
  assert.equal(new Set(claims.map((claim) => claim.assetName)).size, 3);
  assert.equal(new Set(claims.map((claim) => claim.queueItemKey)).size, 3);
  assert.equal(claims.every((claim) => claim.inputs.referencedImagePaths.length >= 1), true);
  assert.equal(claims.every((claim) => claim.done === false), true);
  assert.equal(claims.every((claim) => claim.imagegenRequest.prompt.includes('只调整材质')), true);
  assert.equal(claims.every((claim) => /generatedImage\(result\);/u.test(
    claim.imagegenRequest.execScript
  )), true);
  assert.equal(claims.every((claim) => !/text\(|JSON\.stringify\(result\)/u.test(
    claim.imagegenRequest.execScript
  )), true);
  await assert.rejects(
    runWorker(root, 'fail-and-next', [
      '--execution-id', executionId,
      '--batch-id', batchId,
      '--slot', '2',
      '--concurrency', '3'
    ], ['--error-code', 'SERVICE_BUSY']),
    /WORKER_RUNTIME_FAILED/u
  );

  const resumed = await claimFor(1);
  assert.equal(resumed.claimId, claims[0].claimId);
  const blocked = await claimFor(1, `execution-${'d'.repeat(32)}`);
  assert.deepEqual(blocked, { done: true, busy: true });

  const codexRoot = path.join(root, 'codex-home');
  const sessionId = '019f7d28-1b8c-7de1-a6ed-a317330fe8b9';
  const callId = 'exec-0d65b63d-8925-47b4-b695-fbf755f502d8';
  const generatedPath = path.join(codexRoot, 'generated_images', sessionId, `${callId}.png`);
  await mkdir(path.dirname(generatedPath), { recursive: true });
  await writeFile(generatedPath, PNG);
  const sessionPath = path.join(codexRoot, 'sessions', '2026', `${sessionId}.jsonl`);
  await mkdir(path.dirname(sessionPath), { recursive: true });
  await writeFile(sessionPath, `${JSON.stringify({
    timestamp: '2026-08-19T01:02:03.000Z',
    type: 'event_msg',
    payload: {
      type: 'image_generation_end',
      status: 'completed',
      call_id: callId,
      saved_path: generatedPath,
      revised_prompt: 'ImageGen 实际使用的返修提示词'
    }
  })}\n`, 'utf8');
  await mkdir(path.dirname(paths.poolStatePath), { recursive: true });
  await writeFile(paths.poolStatePath, `${JSON.stringify({
    version: 1,
    configuredConcurrency: 3,
    effectiveConcurrency: 1,
    successStreak: 0,
    throttledAt: '2026-08-19T00:00:00.000Z',
    updatedAt: '2026-08-19T00:00:00.000Z'
  }, null, 2)}\n`, 'utf8');
  const poolFeedbackBeforeManagedCompletion = await readFile(paths.poolStatePath, 'utf8');
  const managedCompletion = await galleryCoordinatorCapability.settleCompleted({
    root,
    executionId,
    batchId,
    slot: 1,
    concurrency: 3,
    claimFence: claims[0].claimFence,
    generatedPath,
    generatedImageRoot: path.join(codexRoot, 'generated_images'),
    sessionRoots: [path.join(codexRoot, 'sessions')]
  });
  assert.equal(managedCompletion.claimId, claims[0].claimId);
  assert.equal(
    await readFile(paths.poolStatePath, 'utf8'),
    poolFeedbackBeforeManagedCompletion
  );
  const beforeDeniedCompletion = await readFile(paths.progressPath, 'utf8');
  await assert.rejects(
    runWorker(root, 'complete-and-next', commonFor(1), [
      '--generated-path', generatedPath
    ], { CODEX_HOME: codexRoot }),
    /GLOBAL_SCHEDULER_REQUIRED/u
  );
  assert.equal(await readFile(paths.progressPath, 'utf8'), beforeDeniedCompletion);
  const revisionProgressBeforeRehydrate = await readFile(paths.progressPath, 'utf8');
  const terminalRevision = await galleryCoordinatorCapability.rehydrateClaim({
    root,
    executionId,
    batchId,
    slot: 1,
    concurrency: 3,
    claimFence: claims[0].claimFence
  });
  assert.equal(terminalRevision.done, true);
  assert.equal(terminalRevision.recoveryState, 'terminal');
  assert.equal(terminalRevision.queueItemKey, claims[0].queueItemKey);
  assert.equal(await readFile(paths.progressPath, 'utf8'), revisionProgressBeforeRehydrate);
  const fourthFence = makeClaimFence({
    executionId,
    slot: 1,
    lane: 'gallery-revision',
    fenceEpoch: 1
  });
  const fourth = await claimFor(1, executionId, fourthFence);
  assert.equal(fourth.done, false);
  const completedState = Object.values((await readImageRevisionProgress(paths)).items)
    .find((state) => state.status === 'completed');
  assert.ok(completedState);
  const galleryReceipt = JSON.parse(await readFile(
    path.resolve(root, ...completedState.galleryReceiptPath.split('/')),
    'utf8'
  ));
  assert.equal(galleryReceipt.usedPrompt, 'ImageGen 实际使用的返修提示词');

  await assert.rejects(
    completePooledImageRevisionWorker({
      root,
      executionId,
      batchId,
      slot: 3,
      concurrency: 3,
      claimFence: claims[2].claimFence,
      generatedPath,
      generatedImageRoot: path.join(codexRoot, 'generated_images'),
      sessionRoots: [path.join(codexRoot, 'sessions')],
      withProjectIntegrityClear: withOpenProjectIntegrity,
      maybeFault: (phase) => {
        if (phase === 'before_final_commit') throw new Error('simulated gallery persistence boundary');
      }
    }),
    /simulated gallery persistence boundary/u
  );
  await assert.rejects(
    runWorker(root, 'fail-and-next', commonFor(3), [
      '--error-code', 'PERSISTENCE_FAILURE'
    ], { CODEX_HOME: codexRoot }),
    /GLOBAL_SCHEDULER_REQUIRED/u
  );
  const recoveredThird = await galleryCoordinatorCapability.recover({
    root,
    executionId,
    batchId,
    slot: 3,
    concurrency: 3,
    claimFence: claims[2].claimFence
  });
  assert.equal(recoveredThird.recovered.claimId, claims[2].claimId);
  assert.equal(Object.hasOwn(recoveredThird, 'imagegenRequest'), false);

  await writeImagegenPoolConfig(paths.poolConfigPath, 2);
  await assert.rejects(
    runWorker(root, 'fail-and-next', commonFor(2), [
      '--error-code', 'SERVICE_BUSY'
    ]),
    /GLOBAL_SCHEDULER_REQUIRED/u
  );
  const retried = await galleryCoordinatorCapability.settleFailed({
    root,
    executionId,
    batchId,
    slot: 2,
    concurrency: 2,
    claimFence: claims[1].claimFence,
    errorCode: 'SERVICE_BUSY'
  });
  assert.equal(retried.claimId, claims[1].claimId);

  const progress = await readImageRevisionProgress(paths);
  const states = Object.values(progress.items);
  assert.equal(states.filter((state) => state.status === 'generating').length, 1);
  assert.equal(states.filter((state) => state.status === 'completed').length, 2);
  assert.equal(states.filter((state) => state.status === 'failed').length, 1);
  assert.equal(states.some((state) => state.status === 'failed' && state.retryable === true), true);
  const poolState = JSON.parse(await readFile(paths.poolStatePath, 'utf8'));
  assert.equal(poolState.configuredConcurrency, 3,
    'account-scheduled settlement must not rewrite the legacy project-local pool');
  assert.equal(poolState.effectiveConcurrency, 1);

  const activeEntry = Object.entries(progress.items)
    .find(([, state]) => state.status === 'generating');
  assert.ok(activeEntry);
  const [activeImageId, activeState] = activeEntry;
  assert.equal(activeState.workerReceiptNonce, fourth.claimFence.nonce);
  assert.deepEqual(activeState.workerClaimFence, fourth.claimFence);
  await assert.rejects(
    completePooledImageRevisionWorker({}),
    /ClaimFenceV1/u
  );
  await assert.rejects(
    failPooledImageRevisionWorker({}),
    /ClaimFenceV1/u
  );

  const raceSessionId = '019f7d28-1b8c-7de1-a6ed-a317330fe8ba';
  const raceCallId = 'exec-1d65b63d-8925-47b4-b695-fbf755f502d8';
  const raceGeneratedPath = path.join(
    codexRoot,
    'generated_images',
    raceSessionId,
    `${raceCallId}.png`
  );
  await mkdir(path.dirname(raceGeneratedPath), { recursive: true });
  await writeFile(raceGeneratedPath, PNG);
  const raceSessionPath = path.join(codexRoot, 'sessions', '2026', `${raceSessionId}.jsonl`);
  await writeFile(raceSessionPath, `${JSON.stringify({
    timestamp: '2026-08-19T03:04:05.000Z',
    type: 'event_msg',
    payload: {
      type: 'image_generation_end',
      status: 'completed',
      call_id: raceCallId,
      saved_path: raceGeneratedPath,
      revised_prompt: '迟到完成结果不得污染 replacement claim'
    }
  })}\n`, 'utf8');
  const replacementFence = makeClaimFence({
    executionId,
    slot: 1,
    lane: 'gallery-revision',
    fenceEpoch: 2
  });
  const poolBeforeLateComplete = await readFile(paths.poolStatePath, 'utf8');
  let replacementSnapshot = null;
  await assert.rejects(
    completePooledImageRevisionWorker({
      root,
      executionId,
      slot: 1,
      concurrency: 2,
      claimFence: fourth.claimFence,
      generatedPath: raceGeneratedPath,
      generatedImageRoot: path.join(codexRoot, 'generated_images'),
      sessionRoots: [path.join(codexRoot, 'sessions')],
      withProjectIntegrityClear: withOpenProjectIntegrity,
      maybeFault: async (phase) => {
        if (phase !== 'before_final_commit') return;
        const racedProgress = await readImageRevisionProgress(paths);
        const current = racedProgress.items[activeImageId];
        assert.equal(current.workerReceiptNonce, activeState.workerReceiptNonce);
        const replacementState = {
          ...current,
          attempts: current.attempts + 1,
          claimedAt: '2026-08-19T03:04:06.000Z',
          updatedAt: '2026-08-19T03:04:06.000Z',
          workerReceiptNonce: replacementFence.nonce,
          workerClaimId: replacementFence.claimId,
          workerClaimFence: replacementFence,
          completionPhase: 'claimed'
        };
        delete replacementState.generatedImagePath;
        racedProgress.items[activeImageId] = replacementState;
        await writeImageRevisionProgress(paths, racedProgress);
        replacementSnapshot = JSON.parse(JSON.stringify(replacementState));
      }
    }),
    /claim fence.*不一致|完成提交时槽位 claim 已变化/u
  );
  const afterLateComplete = await readImageRevisionProgress(paths);
  assert.deepEqual(afterLateComplete.items[activeImageId], replacementSnapshot);
  assert.equal(Object.hasOwn(afterLateComplete.items[activeImageId], 'generatedImagePath'), false);
  assert.equal(await readFile(paths.poolStatePath, 'utf8'), poolBeforeLateComplete);
  const activeOutput = path.resolve(root, ...activeState.outputPath.split('/'));
  await assert.rejects(stat(activeOutput), (error) => error?.code === 'ENOENT');
  await assert.rejects(
    stat(path.join(paths.galleryReceiptRoot, `${activeImageId}.json`)),
    (error) => error?.code === 'ENOENT'
  );

  const preFailRecovery = await recoverPooledImageRevisionClaim({
    root,
    executionId,
    batchId,
    slot: 1,
    concurrency: 2,
    claimFence: replacementFence
  });
  assert.equal(preFailRecovery.recovered, null);
  const secondReplacementFence = makeClaimFence({
    executionId,
    slot: 1,
    lane: 'gallery-revision',
    fenceEpoch: 3
  });
  const beforeLateFail = await readImageRevisionProgress(paths);
  const secondReplacementState = {
    ...beforeLateFail.items[activeImageId],
    claimedAt: '2026-08-19T03:04:07.000Z',
    updatedAt: '2026-08-19T03:04:07.000Z',
    workerReceiptNonce: secondReplacementFence.nonce,
    workerClaimId: secondReplacementFence.claimId,
    workerClaimFence: secondReplacementFence
  };
  beforeLateFail.items[activeImageId] = secondReplacementState;
  await writeImageRevisionProgress(paths, beforeLateFail);
  const secondReplacementSnapshot = JSON.parse(JSON.stringify(secondReplacementState));
  const itemCountBeforeLateFail = Object.keys(beforeLateFail.items).length;
  const poolBeforeLateFail = await readFile(paths.poolStatePath, 'utf8');
  await assert.rejects(
    failPooledImageRevisionWorker({
      root,
      executionId,
      slot: 1,
      concurrency: 2,
      claimFence: replacementFence,
      errorCode: 'SERVICE_BUSY'
    }),
    /claim fence.*不一致|失败提交 claim 已变化/u
  );
  const afterLateFail = await readImageRevisionProgress(paths);
  assert.deepEqual(afterLateFail.items[activeImageId], secondReplacementSnapshot);
  assert.equal(Object.keys(afterLateFail.items).length, itemCountBeforeLateFail);
  assert.equal(await readFile(paths.poolStatePath, 'utf8'), poolBeforeLateFail);
});

test('server recovery revokes unstaged claims and atomically adopts a fully staged completion', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-gallery-orphan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = getImageRevisionPaths(root);
  const assetId = 'PROP-099-EP1';
  const sourcePath = `输出/资产图/道具/${assetId}_道具.png`;
  const absolute = path.join(root, ...sourcePath.split('/'));
  await mkdir(path.dirname(absolute), { recursive: true });
  await writeFile(absolute, PNG);
  const source = resolveRevisionSourcePath(paths, sourcePath);
  const snapshot = await readRevisionSourceSnapshot(paths, source);
  const projectRootIdentity = await readProjectRootIdentity(paths);
  const batchId = `rev-batch-${'e'.repeat(32)}`;
  await enqueueImageRevisionBatch({
    skillRoot: root,
    batchId,
    requests: [{
      assetKey: `props:${assetId}`,
      assetId,
      assetName: '失联会话测试道具',
      assetType: 'props',
      parentImageId: `img-${'f'.repeat(64)}`,
      sourcePath,
      sourceSha256: snapshot.sha256,
      sourceSize: snapshot.size,
      projectRootIdentity,
      basePrompt: '不会展示给用户的最终提示词',
      revisionInstruction: '修复边缘'
    }]
  });
  const executionId = `execution-${'a'.repeat(32)}`;
  const firstFence = makeClaimFence({
    executionId,
    slot: 1,
    lane: 'gallery-revision'
  });
  const common = [
    '--execution-id', executionId,
    '--batch-id', batchId,
    '--slot', '1',
    '--concurrency', '1',
    ...claimFenceCliArgs(firstFence)
  ];
  const claimed = await galleryCoordinatorCapability.claimNext({
    root,
    executionId,
    batchId,
    slot: 1,
    concurrency: 1,
    claimFence: firstFence
  });
  assert.equal(claimed.done, false);
  const claimedProgress = await readImageRevisionProgress(paths);
  const claimedState = Object.values(claimedProgress.items)[0];
  claimedState.generatedImagePath = path.join(root, 'generated-images', 'not-flushed-yet.png');
  await writeImageRevisionProgress(paths, claimedProgress);
  const waiting = await recoverPooledImageRevisionBatch({ root, batchId });
  assert.deepEqual(waiting.revoked, []);
  assert.deepEqual(waiting.pending.length, 1);
  const recovered = await recoverPooledImageRevisionBatch({
    root,
    batchId,
    expireTransient: true
  });
  assert.deepEqual(recovered.revoked.length, 1);
  const progress = await readImageRevisionProgress(paths);
  const state = Object.values(progress.items)[0];
  assert.ok(state);
  assert.equal(state.status, 'failed');
  assert.equal(state.error, 'IMAGEGEN_PERSISTENCE_RECOVERY_EXPIRED');
  assert.equal(state.attempts, 1);
  assert.equal(state.retryable, true);
  await assert.rejects(
    runWorker(root, 'fail-and-next', common, ['--error-code', 'SERVICE_BUSY']),
    /GLOBAL_SCHEDULER_REQUIRED/u
  );
  const replacementExecutionId = `execution-${'b'.repeat(32)}`;
  const replacementFence = makeClaimFence({
    executionId: replacementExecutionId,
    slot: 1,
    lane: 'gallery-revision',
    fenceEpoch: 1
  });
  const replacement = await galleryCoordinatorCapability.claimNext({
    root,
    executionId: replacementExecutionId,
    batchId,
    slot: 1,
    concurrency: 1,
    claimFence: replacementFence
  });
  assert.equal(replacement.done, false);
  assert.equal(replacement.attempts, 2);

  const replacementProgress = await readImageRevisionProgress(paths);
  const replacementEntry = Object.entries(replacementProgress.items)
    .find(([, current]) => current.workerReceiptNonce === replacement.claimFence.nonce);
  assert.ok(replacementEntry);
  const [replacementImageId, replacementState] = replacementEntry;
  const codexRoot = path.join(root, 'late-codex-home');
  const sessionId = '019f7d28-1b8c-7de1-a6ed-a317330fe8b9';
  const callId = 'exec-0d65b63d-8925-47b4-b695-fbf755f502d8';
  const generatedPath = path.join(codexRoot, 'generated_images', sessionId, `${callId}.png`);
  await mkdir(path.dirname(generatedPath), { recursive: true });
  await writeFile(generatedPath, PNG);
  const sessionRoot = path.join(codexRoot, 'sessions');
  await mkdir(sessionRoot, { recursive: true });
  await writeFile(path.join(sessionRoot, `${sessionId}.jsonl`), `${JSON.stringify({
    timestamp: '2026-08-19T02:03:04.000Z',
    type: 'event_msg',
    payload: {
      type: 'image_generation_end',
      status: 'completed',
      call_id: callId,
      saved_path: generatedPath,
      revised_prompt: '这份迟到结果不得进入图库'
    }
  })}\n`, 'utf8');
  let recoveryDuringCommit = null;
  await assert.rejects(
    completePooledImageRevisionWorker({
      root,
      executionId: replacementExecutionId,
      batchId,
      slot: 1,
      concurrency: 1,
      claimFence: replacement.claimFence,
      generatedPath,
      generatedImageRoot: path.join(codexRoot, 'generated_images'),
      sessionRoots: [sessionRoot],
      withProjectIntegrityClear: withOpenProjectIntegrity,
      maybeFault: async (phase) => {
        if (phase !== 'before_final_commit') return;
        recoveryDuringCommit = await galleryCoordinatorCapability.recover({
          root,
          executionId: replacementExecutionId,
          batchId,
          slot: 1,
          concurrency: 1,
          claimFence: replacement.claimFence
        });
      }
    }),
    /完成提交时槽位 claim 已变化/u
  );
  assert.equal(recoveryDuringCommit?.recovered?.claimId, replacement.claimId);
  const finalOutput = path.resolve(root, ...replacementState.outputPath.split('/'));
  assert.equal((await stat(finalOutput)).isFile(), true);
  assert.equal((await stat(path.join(paths.galleryReceiptRoot, `${replacementImageId}.json`))).isFile(), true);
  assert.equal((await readImageRevisionProgress(paths)).items[replacementImageId].status, 'completed');
  assert.deepEqual(
    await getPooledImageRevisionWorkerStatus({ root, batchId }),
    { done: true }
  );
});

test('legacy Gallery batch pre-scans staged claims and leaves their publication to RecoveryPort', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-gallery-legacy-protected-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = getImageRevisionPaths(root);
  const projectRootIdentity = await readProjectRootIdentity(paths);
  const sourceInputs = [];
  for (const [assetId, name] of [
    ['PROP-101-EP1', '无图片孤儿项'],
    ['PROP-102-EP1', '已暂存待 RecoveryPort 项']
  ]) {
    const sourcePath = `输出/资产图/道具/${assetId}_道具.png`;
    const absolute = path.join(root, ...sourcePath.split('/'));
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, PNG);
    const snapshot = await readRevisionSourceSnapshot(
      paths,
      resolveRevisionSourcePath(paths, sourcePath)
    );
    sourceInputs.push({ assetId, name, sourcePath, snapshot });
  }
  const batchId = `rev-batch-${'c'.repeat(32)}`;
  await enqueueImageRevisionBatch({
    skillRoot: root,
    batchId,
    requests: sourceInputs.map(({ assetId, name, sourcePath, snapshot }, index) => ({
      assetKey: `props:${assetId}`,
      assetId,
      assetName: name,
      assetType: 'props',
      parentImageId: `img-${String(index + 1).repeat(64)}`,
      sourcePath,
      sourceSha256: snapshot.sha256,
      sourceSize: snapshot.size,
      projectRootIdentity,
      basePrompt: `${name} 的唯一 legacy recovery prompt`,
      revisionInstruction: '保持构图，只调整材质'
    }))
  });
  const executionId = `execution-${'c'.repeat(32)}`;
  const firstFence = makeClaimFence({
    executionId,
    slot: 1,
    lane: 'gallery-revision',
    fenceEpoch: 0
  });
  const secondFence = makeClaimFence({
    executionId,
    slot: 2,
    lane: 'gallery-revision',
    fenceEpoch: 0
  });
  await galleryCoordinatorCapability.claimNext({
    root,
    executionId,
    batchId,
    slot: 1,
    concurrency: 2,
    claimFence: firstFence
  });
  await galleryCoordinatorCapability.claimNext({
    root,
    executionId,
    batchId,
    slot: 2,
    concurrency: 2,
    claimFence: secondFence
  });
  let progress = await readImageRevisionProgress(paths);
  const firstEntry = Object.entries(progress.items)
    .find(([, state]) => state.workerSlot === 1);
  const secondEntry = Object.entries(progress.items)
    .find(([, state]) => state.workerSlot === 2);
  assert.ok(firstEntry);
  assert.ok(secondEntry);
  const [firstImageId] = firstEntry;
  const [secondImageId, secondState] = secondEntry;
  const stagedPath = path.join(
    paths.revisionCacheDir,
    'claims',
    secondState.workerReceiptNonce,
    'generated-output.png'
  );
  await mkdir(path.dirname(stagedPath), { recursive: true });
  await writeFile(stagedPath, PNG);
  progress = await readImageRevisionProgress(paths);
  const protectedBefore = structuredClone(progress.items[secondImageId]);
  assert.equal((await stat(stagedPath)).isFile(), true);

  const recovery = await recoverPooledImageRevisionBatch({
    root,
    batchId,
    expireTransient: true
  });
  assert.deepEqual(recovery.publicationRequired, [secondImageId]);
  assert.deepEqual(recovery.pending, [secondImageId]);
  assert.deepEqual(recovery.completed, []);
  assert.deepEqual(recovery.revoked, [firstImageId]);
  const after = await readImageRevisionProgress(paths);
  assert.deepEqual(after.items[secondImageId], protectedBefore);
  assert.equal(after.items[firstImageId].status, 'failed');
  assert.equal((await stat(stagedPath)).isFile(), true);
  const protectedOutput = path.resolve(root, ...secondState.outputPath.split('/'));
  await assert.rejects(stat(protectedOutput), { code: 'ENOENT' });
  await assert.rejects(
    stat(path.join(paths.galleryReceiptRoot, `${secondImageId}.json`)),
    { code: 'ENOENT' }
  );
});
