import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { makeImageRevisionWorkerJob } from '../engine/scripts/lib/image-revision/claim-runtime.mjs';
import { createRevisionBatchId } from '../engine/scripts/lib/image-revision/constants.mjs';
import { selectImageRevisionJob } from '../engine/scripts/lib/image-revision/job-selection.mjs';
import { getImageRevisionPaths } from '../engine/scripts/lib/image-revision/paths.mjs';
import { makeGalleryReceipt } from '../engine/scripts/lib/image-revision/receipt-contracts.mjs';
import {
  enqueueImageRevisionBatch,
  readImageRevisionQueue,
  retryFailedPromptRedrawPreparations,
  settlePromptRedrawPreparation
} from '../engine/scripts/lib/image-revision/queue-store.mjs';
import { normalizeReceipt } from '../src/server/gallery/receipt-contracts.mjs';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const sourcePath = '输出/资产图/角色/CHAR-001-EP1_Source.png';
const referencePath = '输出/资产图/角色/CHAR-002-EP1_Reference.png';

test('Prompt redraw remains preparing until SDK text is frozen and never sends its historical source to ImageGen', async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-prompt-redraw-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all([sourcePath, referencePath].map(async (relative) => {
    const target = path.join(root, ...relative.split('/'));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, PNG);
  }));
  const rootIdentity = await (await import('../engine/scripts/lib/image-revision/file-contracts.mjs'))
    .readProjectRootIdentity(getImageRevisionPaths(root));
  const batchId = createRevisionBatchId();
  const enqueued = await enqueueImageRevisionBatch({
    skillRoot: root,
    batchId,
    requests: [{
      assetKey: 'characters:CHAR-001-EP1', assetId: 'CHAR-001-EP1', assetName: 'Source', assetType: 'characters',
      parentImageId: `img-${'1'.repeat(64)}`,
      sourcePath, sourceSha256: sha256(PNG), sourceSize: PNG.length,
      projectRootIdentity: rootIdentity,
      basePrompt: '', revisionInstruction: '把天空改为雨夜。', operation: 'prompt_redraw',
      promptRedraw: {
        sourceImageId: `img-${'1'.repeat(64)}`,
        sourcePromptSource: 'unavailable',
        referenceSnapshots: [{
          imageId: `img-${'2'.repeat(64)}`,
          sourcePath: referencePath, sha256: sha256(PNG), size: PNG.length
        }]
      }
    }]
  });
  const paths = getImageRevisionPaths(root);
  let queue = await readImageRevisionQueue(paths);
  assert.equal(queue.items[0].preparation.status, 'preparing');
  assert.equal(selectImageRevisionJob({ queue, progress: { items: {} }, batchId }).selected, null);

  await assert.rejects(
    settlePromptRedrawPreparation({
      skillRoot: root,
      imageId: enqueued.items[0].imageId,
      expectedProjectRootIdentity: rootIdentity,
      expectedInputFingerprint: '0'.repeat(64),
      result: { submittedPrompt: 'stale result' }
    }),
    /准备项已变化/u
  );
  queue = await readImageRevisionQueue(paths);
  assert.equal(queue.items[0].preparation.status, 'preparing');

  await settlePromptRedrawPreparation({
    skillRoot: root,
    imageId: enqueued.items[0].imageId,
    expectedProjectRootIdentity: rootIdentity,
    expectedInputFingerprint: enqueued.items[0].inputFingerprint,
    error: new Error('temporary SDK failure')
  });
  queue = await readImageRevisionQueue(paths);
  assert.equal(queue.items[0].preparation.status, 'preparation_failed');
  const retried = await retryFailedPromptRedrawPreparations({ skillRoot: root, batchId });
  assert.equal(retried.items.length, 1);
  assert.equal(retried.items[0].preparation.status, 'preparing');

  await settlePromptRedrawPreparation({
    skillRoot: root,
    imageId: enqueued.items[0].imageId,
    expectedProjectRootIdentity: rootIdentity,
    expectedInputFingerprint: retried.items[0].inputFingerprint,
    result: {
      submittedPrompt: '雨夜角色立绘，保持历史画面的角色身份与镜头关系。',
      source: 'reconstructed_from_image',
      diff: '根据图片重构，并把天气调整为雨夜。'
    }
  });
  queue = await readImageRevisionQueue(paths);
  const item = queue.items[0];
  assert.equal(item.preparation.status, 'ready');
  const selected = selectImageRevisionJob({ queue, progress: { items: {} }, batchId }).selected;
  assert.equal(selected?.item.imageId, item.imageId);
  const job = makeImageRevisionWorkerJob({
    paths,
    item,
    state: { attempts: 1, workerReceiptNonce: '11111111-1111-4111-8111-111111111111' }
  });
  assert.equal(Object.hasOwn(job, 'sourceImage'), false);
  assert.deepEqual(job.referenced_image_paths, [path.join(root, ...referencePath.split('/'))]);
  assert.equal(job.effectivePrompt, item.effectivePrompt);
  const usedPrompt = 'ImageGen 最终返回的实际 revised_prompt';
  const receipt = makeGalleryReceipt({
    item,
    sourceSnapshot: { sha256: sha256(PNG), size: PNG.length, width: 1, height: 1 },
    outputSnapshot: { sha256: sha256(PNG), size: PNG.length, width: 1, height: 1 },
    usedPrompt,
    createdAt: '2026-08-19T01:02:03.000Z'
  });
  assert.deepEqual(receipt.promptLineage, {
    basePrompt: '',
    submittedPrompt: item.effectivePrompt,
    usedPrompt,
    source: 'reconstructed_from_image',
    diff: '根据图片重构，并把天气调整为雨夜。',
    referenceImageIds: [`img-${'2'.repeat(64)}`]
  });
  const normalized = normalizeReceipt(receipt);
  assert.equal(normalized.promptLineage.submittedPrompt, item.effectivePrompt);
  assert.equal(normalized.promptLineage.usedPrompt, usedPrompt);
});
