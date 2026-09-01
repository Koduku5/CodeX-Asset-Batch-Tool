import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  getImageRevisionPaths,
  resolveRevisionSourcePath
} from '../engine/scripts/lib/image-revision/paths.mjs';
import {
  PROJECT_STORAGE_LAYOUT_MARKER_OWNER,
  PROJECT_STORAGE_LAYOUT_VERSION,
  screenplayStoragePaths
} from '../engine/scripts/lib/project-storage-layout.mjs';
import {
  readProjectRootIdentity,
  readRevisionSourceSnapshot
} from '../engine/scripts/lib/image-revision/file-contracts.mjs';
import {
  enqueueImageRevisionBatch
} from '../engine/scripts/lib/image-revision/queue-store.mjs';
import {
  makeImageRevisionWorkerReceipt,
  writeImageRevisionWorkerReceipt
} from '../engine/scripts/lib/image-revision/receipt-contracts.mjs';
import { readImageRevisionProgress } from '../engine/scripts/lib/image-revision/progress-contracts.mjs';
import {
  makeImagegenPromptEvidence,
  writeImagegenPromptEvidence
} from '../engine/scripts/lib/imagegen-prompt-evidence.mjs';
import { sha256 } from '../engine/scripts/lib/pipeline_runtime.mjs';

const execFileAsync = promisify(execFile);
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const getScript = path.join(repositoryRoot, 'engine', 'scripts', 'pipeline', 'get_next_image_revision_job.mjs');
const updateScript = path.join(repositoryRoot, 'engine', 'scripts', 'pipeline', 'update_image_revision_progress.mjs');
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

async function makeProject(suffix = '') {
  const root = await mkdtemp(path.join(os.tmpdir(), `ka-image-revision-worker-${suffix}`));
  const sourcePath = '输出/资产图/道具/PROP-001-EP1_钥匙.png';
  const sourceAbsolute = path.join(root, ...sourcePath.split('/'));
  await mkdir(path.dirname(sourceAbsolute), { recursive: true });
  await writeFile(sourceAbsolute, PNG);
  const paths = getImageRevisionPaths(root);
  const source = resolveRevisionSourcePath(paths, sourcePath);
  const [sourceSnapshot, projectRootIdentity] = await Promise.all([
    readRevisionSourceSnapshot(paths, source),
    readProjectRootIdentity(paths)
  ]);
  const batchId = `rev-batch-${suffix.padEnd(32, 'a').slice(0, 32)}`;
  const enqueued = await enqueueImageRevisionBatch({
    skillRoot: root,
    batchId,
    requests: [{
      assetKey: 'props:PROP-001-EP1',
      assetId: 'PROP-001-EP1',
      assetName: '钥匙',
      assetType: 'props',
      parentImageId: `img-${'1'.repeat(64)}`,
      sourcePath,
      sourceSha256: sourceSnapshot.sha256,
      sourceSize: sourceSnapshot.size,
      projectRootIdentity,
      basePrompt: '一把旧钥匙，居中产品图',
      revisionInstruction: '只把钥匙材质改为黄铜'
    }]
  });
  return { root, sourceAbsolute, batchId, imageId: enqueued.items[0].imageId };
}

async function runJson(script, args, env = {}) {
  const { stdout } = await execFileAsync(process.execPath, [script, ...args], {
    cwd: repositoryRoot,
    env: { ...process.env, ...env },
    encoding: 'utf8'
  });
  return JSON.parse(stdout);
}

async function writeActualPromptEvidence(paths, job, prompt, bytes = PNG) {
  await writeImagegenPromptEvidence({
    evidenceRoot: paths.revisionCacheDir,
    evidencePath: paths.promptEvidencePath,
    evidence: makeImagegenPromptEvidence({
      claimType: 'revision',
      claimId: job.imageId,
      nonce: job.workerReceipt.nonce,
      sessionId: '019f7d28-1b8c-7de1-a6ed-a317330fe8b9',
      callId: 'exec-0d65b63d-8925-47b4-b695-fbf755f502d8',
      eventTimestamp: '2026-08-09T01:04:00.000Z',
      savedImageSha256: sha256(bytes),
      revisedPrompt: prompt
    })
  });
}

test('grouped revision queues remap pre-envelope and pre-v3 gallery blob paths', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-image-revision-legacy-blob-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const digest = sha256(PNG);
  const currentRelative = `.ka/state/gallery/blobs/${digest.slice(0, 2)}/${digest}.png`;
  await Promise.all([
    mkdir(path.join(root, '.ka', 'state', 'gallery', 'blobs', digest.slice(0, 2)), { recursive: true }),
    mkdir(path.join(root, 'cache', 'screenplay'), { recursive: true })
  ]);
  await Promise.all([
    writeFile(path.join(root, ...currentRelative.split('/')), PNG),
    writeFile(path.join(root, 'cache', '.layout.json'), `${JSON.stringify({
      version: PROJECT_STORAGE_LAYOUT_VERSION,
      owner: PROJECT_STORAGE_LAYOUT_MARKER_OWNER
    })}\n`, 'utf8')
  ]);
  const paths = getImageRevisionPaths(root);

  for (const legacyRelative of [
    `state/gallery/blobs/${digest.slice(0, 2)}/${digest}.png`,
    `cache/图库/blobs/${digest.slice(0, 2)}/${digest}.png`
  ]) {
    const resolved = resolveRevisionSourcePath(paths, legacyRelative);
    assert.equal(resolved.relative, currentRelative);
    assert.equal(resolved.absolute, path.join(root, ...currentRelative.split('/')));
  }
});

test('revision worker claim completes via fixed receipt and writes pending gallery receipt', async (t) => {
  const project = await makeProject('2');
  t.after(() => rm(project.root, { recursive: true, force: true }));
  const claimed = await runJson(getScript, [project.root, '--batch-id', project.batchId]);
  assert.equal(claimed.done, false);
  assert.equal(claimed.job.sourceImage, project.sourceAbsolute);
  assert.deepEqual(claimed.job.referenced_image_paths, [project.sourceAbsolute]);
  assert.match(claimed.job.effectivePrompt, /未点名.*保持不变/u);
  assert.equal(claimed.job.workerReceipt.path.startsWith(project.root), true);
  assert.equal(claimed.job.promptEvidence.version, 1);
  const generationStarted = JSON.parse(await readFile(
    screenplayStoragePaths(path.join(project.root, 'cache')).imageGenerationStarted,
    'utf8'
  ));
  assert.equal(generationStarted.lane, 'gallery-revision');
  assert.equal(generationStarted.backend, 'builtin');

  await copyFile(project.sourceAbsolute, claimed.job.outputPath);
  const paths = getImageRevisionPaths(project.root);
  const actualPrompt = 'ImageGen 修订后的返修实际提示词';
  await writeActualPromptEvidence(paths, claimed.job, actualPrompt);
  await writeImageRevisionWorkerReceipt(paths, makeImageRevisionWorkerReceipt({
    nonce: claimed.job.workerReceipt.nonce,
    imageId: claimed.job.imageId,
    status: 'completed',
    outputPath: claimed.job.outputRelativePath,
    usedPrompt: `${claimed.job.effectivePrompt}\n未获授权的改写`
  }));
  await assert.rejects(
    execFileAsync(process.execPath, [updateScript, project.root, project.imageId, 'completed'], {
      cwd: repositoryRoot,
      encoding: 'utf8'
    }),
    (error) => /usedPrompt/u.test(error.stderr)
  );
  await writeImageRevisionWorkerReceipt(paths, makeImageRevisionWorkerReceipt({
    nonce: claimed.job.workerReceipt.nonce,
    imageId: claimed.job.imageId,
    status: 'completed',
    outputPath: claimed.job.outputRelativePath,
    usedPrompt: claimed.job.effectivePrompt
  }));
  const { stdout: completedStdout } = await execFileAsync(process.execPath, [
    updateScript, project.root, project.imageId, 'completed'
  ], {
    cwd: repositoryRoot,
    encoding: 'utf8'
  });
  const completed = JSON.parse(completedStdout);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.usedPrompt, undefined);
  assert.equal(completedStdout.includes(claimed.job.effectivePrompt), false);
  assert.deepEqual(
    { width: completed.file.width, height: completed.file.height },
    { width: 1, height: 1 }
  );
  const progressText = await readFile(paths.progressPath, 'utf8');
  assert.equal(progressText.includes(claimed.job.effectivePrompt), false);
  await assert.rejects(stat(paths.workerReceiptPath), /ENOENT/u);
  await assert.rejects(stat(paths.pipelineLockPath), /ENOENT/u);
  const gallery = JSON.parse(await readFile(
    path.join(paths.galleryReceiptRoot, `${project.imageId}.json`),
    'utf8'
  ));
  assert.equal(gallery.kind, 'gallery-image-receipt');
  assert.equal(gallery.status, 'pending_review');
  assert.equal(gallery.parentImageId, `img-${'1'.repeat(64)}`);
  assert.equal(gallery.usedPrompt, actualPrompt);
  const done = await runJson(getScript, [project.root, '--batch-id', project.batchId]);
  assert.equal(done.done, true);
  assert.equal(done.completed, 1);
  await assert.rejects(stat(path.join(project.root, 'cache', '出图进度.json')), /ENOENT/u);
});

test('revision worker limits failures to two attempts', async (t) => {
  const project = await makeProject('3');
  t.after(() => rm(project.root, { recursive: true, force: true }));
  const paths = getImageRevisionPaths(project.root);
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const claimed = await runJson(getScript, [project.root, '--batch-id', project.batchId]);
    assert.equal(claimed.job.attempts, attempt);
    await writeImageRevisionWorkerReceipt(paths, makeImageRevisionWorkerReceipt({
      nonce: claimed.job.workerReceipt.nonce,
      imageId: claimed.job.imageId,
      status: 'failed',
      outputPath: claimed.job.outputRelativePath,
      error: `生成失败 ${attempt}`
    }));
    const failed = await runJson(updateScript, [project.root, project.imageId, 'failed']);
    assert.equal(failed.attempts, attempt);
    assert.equal(failed.terminal, attempt === 2);
  }
  const done = await runJson(getScript, [project.root, '--batch-id', project.batchId]);
  assert.equal(done.done, true);
  assert.equal(done.failedAfterRetry, 1);
});

test('claim and terminal crash windows recover without a second generation', async (t) => {
  const project = await makeProject('4');
  t.after(() => rm(project.root, { recursive: true, force: true }));
  await assert.rejects(
    execFileAsync(process.execPath, [getScript, project.root, '--batch-id', project.batchId], {
      cwd: repositoryRoot,
      env: { ...process.env, NODE_ENV: 'test', KA_IMAGE_REVISION_TEST_FAULT: 'after_claim_marker' },
      encoding: 'utf8'
    }),
    (error) => error.code === 86
  );
  const resumed = await runJson(getScript, [
    project.root, '--batch-id', project.batchId, '--resume'
  ]);
  assert.equal(resumed.job.resumed, true);
  assert.equal(resumed.job.resumePhase, 'generate');
  assert.equal(resumed.job.attempts, 1);
  await copyFile(project.sourceAbsolute, resumed.job.outputPath);
  const paths = getImageRevisionPaths(project.root);
  await writeActualPromptEvidence(paths, resumed.job, '崩溃恢复后的返修实际提示词');
  await writeImageRevisionWorkerReceipt(paths, makeImageRevisionWorkerReceipt({
    nonce: resumed.job.workerReceipt.nonce,
    imageId: resumed.job.imageId,
    status: 'completed',
    outputPath: resumed.job.outputRelativePath,
    usedPrompt: resumed.job.effectivePrompt
  }));
  await assert.rejects(
    execFileAsync(process.execPath, [updateScript, project.root, project.imageId, 'completed'], {
      cwd: repositoryRoot,
      env: { ...process.env, NODE_ENV: 'test', KA_IMAGE_REVISION_TEST_FAULT: 'after_terminal_progress' },
      encoding: 'utf8'
    }),
    (error) => error.code === 86
  );
  const recovered = await runJson(getScript, [
    project.root, '--batch-id', project.batchId, '--resume'
  ]);
  assert.equal(recovered.done, true);
  assert.equal(recovered.recovered, 'released_terminal_lock');
  const progress = await readImageRevisionProgress(paths);
  assert.equal(progress.items[project.imageId].status, 'completed');
  assert.equal(progress.items[project.imageId].attempts, 1);
});

test('revision resume removes a partial post-claim output and keeps the shared lock usable', async (t) => {
  const project = await makeProject('5');
  t.after(() => rm(project.root, { recursive: true, force: true }));
  const claimed = await runJson(getScript, [project.root, '--batch-id', project.batchId]);
  const partial = Buffer.from('partial revision png', 'utf8');
  await writeFile(claimed.job.outputPath, partial);

  const resumed = await runJson(getScript, [
    project.root, '--batch-id', project.batchId, '--resume'
  ]);
  assert.equal(resumed.job.resumed, true);
  assert.equal(resumed.job.resumePhase, 'generate');
  assert.equal(resumed.job.attempts, claimed.job.attempts);
  assert.equal(resumed.job.workerReceipt.nonce, claimed.job.workerReceipt.nonce);
  await assert.rejects(stat(claimed.job.outputPath), /ENOENT/u);

  const paths = getImageRevisionPaths(project.root);
  await stat(paths.pipelineLockPath);
  await copyFile(project.sourceAbsolute, resumed.job.outputPath);
  await writeActualPromptEvidence(paths, resumed.job, '恢复后的返修实际提示词');
  await writeImageRevisionWorkerReceipt(paths, makeImageRevisionWorkerReceipt({
    nonce: resumed.job.workerReceipt.nonce,
    imageId: resumed.job.imageId,
    status: 'completed',
    outputPath: resumed.job.outputRelativePath,
    usedPrompt: resumed.job.effectivePrompt
  }));
  const completed = await runJson(updateScript, [project.root, project.imageId, 'completed']);
  assert.equal(completed.status, 'completed');
  await assert.rejects(stat(paths.pipelineLockPath), /ENOENT/u);
  assert.equal((await runJson(getScript, [
    project.root, '--batch-id', project.batchId
  ])).done, true);
});

test('revision resume fails closed and preserves a partial output when a completed receipt exists', async (t) => {
  const project = await makeProject('6');
  t.after(() => rm(project.root, { recursive: true, force: true }));
  const claimed = await runJson(getScript, [project.root, '--batch-id', project.batchId]);
  const partial = Buffer.from('partial revision png with receipt', 'utf8');
  await writeFile(claimed.job.outputPath, partial);
  const paths = getImageRevisionPaths(project.root);
  await writeImageRevisionWorkerReceipt(paths, makeImageRevisionWorkerReceipt({
    nonce: claimed.job.workerReceipt.nonce,
    imageId: claimed.job.imageId,
    status: 'completed',
    outputPath: claimed.job.outputRelativePath,
    usedPrompt: claimed.job.effectivePrompt
  }));

  await assert.rejects(
    execFileAsync(process.execPath, [
      getScript, project.root, '--batch-id', project.batchId, '--resume'
    ], {
      cwd: repositoryRoot,
      encoding: 'utf8'
    }),
    (error) => /worker receipt 状态与返修输出文件不一致/u.test(error.stderr)
  );
  assert.deepEqual(await readFile(claimed.job.outputPath), partial);
  await stat(paths.pipelineLockPath);
});

test('revision resume requires the exact absent pre-claim output baseline', async (t) => {
  const project = await makeProject('7');
  t.after(() => rm(project.root, { recursive: true, force: true }));
  const claimed = await runJson(getScript, [project.root, '--batch-id', project.batchId]);
  const partial = Buffer.from('partial revision png with bad baseline', 'utf8');
  await writeFile(claimed.job.outputPath, partial);
  const paths = getImageRevisionPaths(project.root);
  const progress = JSON.parse(await readFile(paths.progressPath, 'utf8'));
  progress.items[project.imageId].outputBaseline = { exists: true };
  await writeFile(paths.progressPath, `${JSON.stringify(progress, null, 2)}\n`, 'utf8');

  await assert.rejects(
    execFileAsync(process.execPath, [
      getScript, project.root, '--batch-id', project.batchId, '--resume'
    ], {
      cwd: repositoryRoot,
      encoding: 'utf8'
    }),
    (error) => /generating 状态无效/u.test(error.stderr)
  );
  assert.deepEqual(await readFile(claimed.job.outputPath), partial);
  await stat(paths.pipelineLockPath);
});
