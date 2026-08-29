import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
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

const execFileAsync = promisify(execFile);
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workerScript = path.join(repositoryRoot, 'engine', 'scripts', 'pipeline', 'imagegen_worker.mjs');
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const TEST_RUNTIME_GENERATION = 'b'.repeat(32);
const galleryCoordinatorCapability = createPooledImageRevisionCoordinatorCapability();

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
  const completed = await runWorker(root, 'complete-and-next', commonFor(1), [
    '--generated-path', generatedPath
  ], { CODEX_HOME: codexRoot });
  assert.equal(completed.recovered.claimId, claims[0].claimId);
  assert.equal(completed.code, 'GLOBAL_SCHEDULER_REQUIRED');
  assert.equal(completed.next, null);
  assert.equal(Object.hasOwn(completed, 'imagegenRequest'), false);
  assert.equal(JSON.stringify(completed).includes('execScript'), false);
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
      maybeFault: (phase) => {
        if (phase === 'before_final_commit') throw new Error('simulated gallery persistence boundary');
      }
    }),
    /simulated gallery persistence boundary/u
  );
  const recoveredThird = await runWorker(root, 'fail-and-next', commonFor(3), [
    '--error-code', 'PERSISTENCE_FAILURE'
  ], { CODEX_HOME: codexRoot });
  assert.equal(recoveredThird.recovered.claimId, claims[2].claimId);
  assert.equal(recoveredThird.failed, undefined);
  assert.equal(recoveredThird.code, 'GLOBAL_SCHEDULER_REQUIRED');
  assert.equal(recoveredThird.next, null);
  assert.equal(Object.hasOwn(recoveredThird, 'imagegenRequest'), false);

  await writeImagegenPoolConfig(paths.poolConfigPath, 2);
  const retried = await runWorker(root, 'fail-and-next', commonFor(2), [
    '--error-code', 'SERVICE_BUSY'
  ]);
  assert.equal(retried.failed.claimId, claims[1].claimId);
  assert.equal(retried.code, 'GLOBAL_SCHEDULER_REQUIRED');
  assert.equal(retried.next, null);

  const progress = await readImageRevisionProgress(paths);
  const states = Object.values(progress.items);
  assert.equal(states.filter((state) => state.status === 'generating').length, 1);
  assert.equal(states.filter((state) => state.status === 'completed').length, 2);
  assert.equal(states.filter((state) => state.status === 'failed').length, 1);
  assert.equal(states.some((state) => state.status === 'failed' && state.retryable === true), true);
  const poolState = JSON.parse(await readFile(paths.poolStatePath, 'utf8'));
  assert.equal(poolState.configuredConcurrency, 2);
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
    /CLAIM_RETIRED/u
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
      maybeFault: async (phase) => {
        if (phase !== 'before_final_commit') return;
        recoveryDuringCommit = await recoverPooledImageRevisionBatch({ root, batchId });
      }
    }),
    /完成提交时槽位 claim 已变化/u
  );
  assert.deepEqual(recoveryDuringCommit?.revoked, []);
  assert.deepEqual(recoveryDuringCommit?.completed, [replacementImageId]);
  const finalOutput = path.resolve(root, ...replacementState.outputPath.split('/'));
  assert.equal((await stat(finalOutput)).isFile(), true);
  assert.equal((await stat(path.join(paths.galleryReceiptRoot, `${replacementImageId}.json`))).isFile(), true);
  assert.equal((await readImageRevisionProgress(paths)).items[replacementImageId].status, 'completed');
  assert.deepEqual(
    await getPooledImageRevisionWorkerStatus({ root, batchId }),
    { done: true }
  );
});
