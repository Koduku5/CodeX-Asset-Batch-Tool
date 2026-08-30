import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  getImageRevisionPaths
} from '../engine/scripts/lib/image-revision/paths.mjs';
import {
  buildEffectiveRevisionPrompt
} from '../engine/scripts/lib/image-revision/queue-contracts.mjs';
import {
  readImageRevisionQueue
} from '../engine/scripts/lib/image-revision/queue-store.mjs';
import {
  makeImageRevisionWorkerReceipt,
  writeImageRevisionWorkerReceipt
} from '../engine/scripts/lib/image-revision/receipt-contracts.mjs';
import {
  createGalleryRevisionService
} from '../src/server/gallery-revision-service.mjs';
import { createGalleryService } from '../src/server/gallery-service.mjs';
import { migrateProjectStorageLayout } from '../src/server/project-storage/project-layout-migration.mjs';
import {
  makeImagegenPromptEvidence,
  writeImagegenPromptEvidence
} from '../engine/scripts/lib/imagegen-prompt-evidence.mjs';

const execFileAsync = promisify(execFile);
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const claimScript = path.join(
  repositoryRoot,
  'engine',
  'scripts',
  'pipeline',
  'get_next_image_revision_job.mjs'
);
const completeScript = path.join(
  repositoryRoot,
  'engine',
  'scripts',
  'pipeline',
  'update_image_revision_progress.mjs'
);

const ORIGINAL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const REVISED_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64'
);
const PROJECT_ID = 'external-gallery-revision-e2e';
const ASSET_ID = 'CHR-001-S07';
const ASSET_NAME = '赵婉';
const ASSET_KEY = `characters:${ASSET_ID}`;
const ORIGINAL_PROMPT = '电影感角色设定图，赵婉站在中性背景前，神情严肃。';
const REVISION_INSTRUCTION = '仅把人物表情改成自然微笑，其他内容保持不变。';
const ORIGINAL_PATH = `输出/资产图/角色/${ASSET_ID}_${ASSET_NAME}.png`;

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

const writeJson = async (target, value) => {
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
};

const runJson = async (script, args) => {
  const { stdout } = await execFileAsync(process.execPath, [script, ...args], {
    cwd: repositoryRoot,
    encoding: 'utf8'
  });
  return JSON.parse(stdout);
};

const makeProject = async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-gallery-revision-e2e-'));
  const originalAbsolute = path.join(root, ...ORIGINAL_PATH.split('/'));
  await mkdir(path.dirname(originalAbsolute), { recursive: true });
  await writeFile(originalAbsolute, ORIGINAL_PNG);
  await Promise.all([
    writeJson(path.join(root, 'cache', '出图队列.json'), {
      version: 4,
      eligibilityFingerprint: `external:${'a'.repeat(64)}`,
      assetRegistration: {
        version: 1,
        source: 'external-workbook',
        filename: '最终制作资产表.xlsx',
        sha256: 'a'.repeat(64),
        registeredAt: '2026-08-09T00:00:00.000Z',
        assetCount: 1
      },
      items: [{
        key: `角色:${ASSET_ID}`,
        sheetName: '角色',
        assetId: ASSET_ID,
        assetName: ASSET_NAME,
        prompt: ORIGINAL_PROMPT,
        outputPath: ORIGINAL_PATH,
        inputFingerprint: 'original-input'
      }]
    }),
    writeJson(path.join(root, 'cache', '出图进度.json'), {
      version: 3,
      items: {
        [`角色:${ASSET_ID}`]: {
          status: 'completed',
          backend: 'builtin',
          outputPath: ORIGINAL_PATH,
          inputFingerprint: 'original-input',
          updatedAt: '2026-08-09T01:00:00.000Z'
        }
      }
    })
  ]);
  return { root, originalAbsolute };
};

test('seasonal external asset completes from registered queue through gallery revision and current switch', async (t) => {
  const project = await makeProject();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  const resolveProjectRoot = async () => ({ rootPath: project.root });
  const galleryService = createGalleryService({
    resolveProjectRoot,
    clock: () => new Date('2026-08-09T08:00:00.000Z'),
    migrateProjectLayout: migrateProjectStorageLayout
  });

  const initial = await galleryService.list({
    projectId: PROJECT_ID,
    types: ['characters']
  });
  assert.equal(initial.assets.length, 1);
  assert.equal(initial.assets[0].versions.length, 1);
  const parentImageId = initial.assets[0].currentImageId;
  const parentReceiptPath = path.join(
    project.root,
    '.ka',
    'state',
    'gallery',
    'receipts',
    `${parentImageId}.json`
  );
  const parentReceipt = JSON.parse(await readFile(parentReceiptPath, 'utf8'));
  assert.equal(parentReceipt.assetKey, ASSET_KEY);
  assert.equal(parentReceipt.prompt, ORIGINAL_PROMPT);
  assert.equal(parentReceipt.source.path, ORIGINAL_PATH);
  const originalBeforeRevision = await readFile(project.originalAbsolute);

  let materializeCalls = 0;
  const revisionService = createGalleryRevisionService({
    galleryService,
    resolveProjectRoot,
    materializeProjectRuntime: async ({ projectId }) => {
      assert.equal(projectId, PROJECT_ID);
      materializeCalls += 1;
    }
  });
  const batch = await revisionService.createBatch({
    projectId: PROJECT_ID,
    imageIds: [parentImageId],
    instruction: REVISION_INSTRUCTION
  });
  assert.equal(materializeCalls, 1);
  assert.equal(batch.status, 'queued');
  assert.equal(batch.imageIds.length, 1);
  const childImageId = batch.imageIds[0];
  const parentBlobRelative = `.ka/state/gallery/blobs/${sha256(ORIGINAL_PNG).slice(0, 2)}/${sha256(ORIGINAL_PNG)}.png`;
  const parentBlobAbsolute = path.join(project.root, ...parentBlobRelative.split('/'));

  const revisionPaths = getImageRevisionPaths(project.root);
  const queue = await readImageRevisionQueue(revisionPaths);
  const queued = queue.items.find((item) => item.imageId === childImageId);
  assert.equal(queued?.batchId, batch.batchId);
  assert.equal(queued?.parentImageId, parentImageId);
  assert.equal(queued?.assetKey, ASSET_KEY);
  assert.equal(queued?.sourcePath, parentBlobRelative);

  const claimed = await runJson(claimScript, [
    project.root,
    '--batch-id',
    batch.batchId
  ]);
  const expectedEffectivePrompt = buildEffectiveRevisionPrompt({
    basePrompt: ORIGINAL_PROMPT,
    revisionInstruction: REVISION_INSTRUCTION
  });
  assert.equal(claimed.done, false);
  assert.equal(claimed.job.imageId, childImageId);
  assert.equal(claimed.job.parentImageId, parentImageId);
  assert.equal(claimed.job.sourceImage, parentBlobAbsolute);
  assert.deepEqual(claimed.job.referenced_image_paths, [parentBlobAbsolute]);
  assert.equal(claimed.job.effectivePrompt, expectedEffectivePrompt);

  await writeFile(claimed.job.outputPath, REVISED_PNG);
  const actualRevisionPrompt = 'ImageGen 最终用于生成返修图片的实际提示词';
  await writeImagegenPromptEvidence({
    evidenceRoot: revisionPaths.revisionCacheDir,
    evidencePath: revisionPaths.promptEvidencePath,
    evidence: makeImagegenPromptEvidence({
      claimType: 'revision',
      claimId: childImageId,
      nonce: claimed.job.workerReceipt.nonce,
      sessionId: '019f7d28-1b8c-7de1-a6ed-a317330fe8b9',
      callId: 'exec-0d65b63d-8925-47b4-b695-fbf755f502d8',
      eventTimestamp: '2026-08-09T08:01:00.000Z',
      savedImageSha256: sha256(REVISED_PNG),
      revisedPrompt: actualRevisionPrompt
    })
  });
  await writeImageRevisionWorkerReceipt(
    revisionPaths,
    makeImageRevisionWorkerReceipt({
      nonce: claimed.job.workerReceipt.nonce,
      imageId: childImageId,
      status: 'completed',
      outputPath: claimed.job.outputRelativePath,
      usedPrompt: claimed.job.effectivePrompt
    })
  );
  const completed = await runJson(completeScript, [
    project.root,
    childImageId,
    'completed'
  ]);
  assert.equal(completed.status, 'completed');
  const exhausted = await runJson(claimScript, [
    project.root,
    '--batch-id',
    batch.batchId
  ]);
  assert.equal(exhausted.done, true);
  assert.equal(exhausted.completed, 1);
  await assert.rejects(stat(revisionPaths.workerReceiptPath), /ENOENT/u);
  await assert.rejects(stat(revisionPaths.pipelineLockPath), /ENOENT/u);
  assert.equal((await revisionService.getBatchStatus({
    projectId: PROJECT_ID,
    batchId: batch.batchId
  })).status, 'complete');

  const pending = await galleryService.list({
    projectId: PROJECT_ID,
    types: ['characters']
  });
  const pendingAsset = pending.assets[0];
  assert.equal(pendingAsset.currentImageId, parentImageId);
  assert.equal(pendingAsset.pendingReviewCount, 1);
  assert.equal(pendingAsset.versions.length, 2);
  assert.equal(
    pendingAsset.versions.find((version) => version.imageId === childImageId)?.reviewStatus,
    'pending'
  );
  assert.equal((await galleryService.getImage({
    projectId: PROJECT_ID,
    imageId: childImageId
  })).prompt, actualRevisionPrompt);
  const childReceipt = JSON.parse(await readFile(
    path.join(revisionPaths.galleryReceiptRoot, `${childImageId}.json`),
    'utf8'
  ));
  assert.equal(childReceipt.usedPrompt, actualRevisionPrompt);
  assert.equal(childReceipt.parentImageId, parentImageId);
  assert.equal(childReceipt.status, 'pending_review');
  assert.deepEqual(await readFile(project.originalAbsolute), originalBeforeRevision);

  await galleryService.setCurrent({
    projectId: PROJECT_ID,
    imageId: childImageId,
    operationId: '0123456789abcdef0123456789abcdef'
  });
  const approved = await galleryService.list({
    projectId: PROJECT_ID,
    types: ['characters']
  });
  const approvedAsset = approved.assets[0];
  assert.equal(approvedAsset.currentImageId, childImageId);
  assert.equal(approvedAsset.pendingReviewCount, 0);
  assert.equal(approvedAsset.versions.length, 2);
  assert.equal(
    approvedAsset.versions.find((version) => version.imageId === childImageId)?.reviewStatus,
    'current'
  );
  assert.equal(
    approvedAsset.versions.find((version) => version.imageId === parentImageId)?.reviewStatus,
    'history'
  );

  assert.deepEqual(await readFile(project.originalAbsolute), REVISED_PNG);
  assert.equal(sha256(originalBeforeRevision), sha256(ORIGINAL_PNG));
  assert.deepEqual(await readFile(claimed.job.outputPath), REVISED_PNG);
  assert.deepEqual((await galleryService.readImage({
    projectId: PROJECT_ID,
    imageId: parentImageId
  })).bytes, ORIGINAL_PNG);
  assert.deepEqual((await galleryService.readImage({
    projectId: PROJECT_ID,
    imageId: childImageId
  })).bytes, REVISED_PNG);
  await Promise.all([stat(parentReceiptPath), stat(claimed.job.outputPath)]);
});
