import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  IMAGE_DERIVATION_ITEM_KEYS,
  IMAGE_REVISION_ITEM_KEYS,
  buildEffectiveRevisionPrompt,
  createImageRevisionQueueItems,
  validateImageRevisionQueueItem
} from '../engine/scripts/lib/image-revision/queue-contracts.mjs';
import {
  CHARACTER_TURNAROUND_PRESET_ID,
  buildImageDerivationPrompt,
  getImageDerivationPreset,
  listImageDerivationPresets,
  makeImageDerivationPresetSnapshot
} from '../engine/scripts/lib/image-revision/derivation-presets.mjs';
import { makeImageRevisionWorkerJob } from '../engine/scripts/lib/image-revision/claim-runtime.mjs';
import { getImageRevisionPaths } from '../engine/scripts/lib/image-revision/paths.mjs';
import {
  appendImageRevisionQueueItems,
  readImageRevisionQueue
} from '../engine/scripts/lib/image-revision/queue-store.mjs';
import {
  GALLERY_RECEIPT_KIND,
  makeGalleryReceipt,
  makeGalleryImageReceipt,
  makeImageRevisionWorkerReceipt,
  validateGalleryReceipt,
  validateImageRevisionWorkerReceipt
} from '../engine/scripts/lib/image-revision/receipt-contracts.mjs';
import { getImageRevisionBatchStatus } from '../engine/scripts/lib/image-revision/batch-status.mjs';
import { readProjectRootIdentity } from '../engine/scripts/lib/image-revision/file-contracts.mjs';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const PNG_DIFFERENT_SIZE_REPLACEMENT = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64'
);
const PNG_SAME_SIZE_REPLACEMENT = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
);
const PARENT_ID = `img-${'a'.repeat(64)}`;
const BATCH_ID = `rev-batch-${'b'.repeat(32)}`;

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-image-revision-contract-'));
  const sourcePath = '输出/资产图/角色/CHAR-001-EP1_阿青.png';
  const sourceAbsolute = path.join(root, ...sourcePath.split('/'));
  await mkdir(path.dirname(sourceAbsolute), { recursive: true });
  await writeFile(sourceAbsolute, PNG);
  return {
    root,
    sourcePath,
    sourceAbsolute,
    sourceSha256: createHash('sha256').update(PNG).digest('hex'),
    sourceSize: PNG.length,
    projectRootIdentity: await readProjectRootIdentity({ skillRoot: root })
  };
}

const requestFor = (source, overrides = {}) => ({
  assetKey: 'characters:CHAR-001-EP1',
  assetId: 'CHAR-001-EP1',
  assetName: '阿青',
  assetType: 'characters',
  parentImageId: PARENT_ID,
  sourcePath: source.sourcePath,
  sourceSha256: source.sourceSha256,
  sourceSize: source.sourceSize,
  projectRootIdentity: source.projectRootIdentity,
  basePrompt: '原图精确提示词',
  revisionInstruction: '把外套改成蓝色',
  ...overrides
});

test('revision queue items derive immutable prompt, output and fingerprints', async (t) => {
  const source = await fixture();
  const { root } = source;
  t.after(() => rm(root, { recursive: true, force: true }));
  const built = await createImageRevisionQueueItems({
    skillRoot: root,
    batchId: BATCH_ID,
    requests: [requestFor(source)],
    now: '2026-08-09T00:00:00.000Z'
  });
  const item = built.items[0];
  assert.deepEqual(Object.keys(item).sort(), [...IMAGE_REVISION_ITEM_KEYS].sort());
  assert.match(item.imageId, /^img-[a-f0-9]{64}$/u);
  assert.equal(item.batchId, BATCH_ID);
  assert.equal(
    item.outputPath,
    `输出/资产图/返修/角色/CHAR-001-EP1/${item.imageId}.png`
  );
  assert.match(item.effectivePrompt, /未点名的主体身份.*全部保持不变/u);
  assert.equal(item.effectivePrompt, buildEffectiveRevisionPrompt(item));
  assert.equal(item.sourceSha256, source.sourceSha256);
  assert.equal(item.sourceSize, source.sourceSize);
  assert.equal(item.projectRootIdentity, source.projectRootIdentity);
  assert.throws(
    () => validateImageRevisionQueueItem({ ...item, effectivePrompt: `${item.effectivePrompt}\n擅自扩写` }),
    /受控派生值/u
  );
  assert.throws(
    () => validateImageRevisionQueueItem({ ...item, outputPath: '../outside.png' }),
    /安全的 POSIX|不安全/u
  );

  const legacy = await createImageRevisionQueueItems({
    skillRoot: root,
    batchId: `rev-batch-${'7'.repeat(32)}`,
    requests: [requestFor(source, {
      assetKey: 'characters:legacy-0123456789abcdef',
      assetId: 'legacy-0123456789abcdef',
      assetName: '未命名旧图'
    })]
  });
  assert.match(
    legacy.items[0].outputPath,
    /^输出\/资产图\/返修\/角色\/legacy-0123456789abcdef\/img-[a-f0-9]{64}\.png$/u
  );
  const seasonal = await createImageRevisionQueueItems({
    skillRoot: root,
    batchId: `rev-batch-${'6'.repeat(32)}`,
    requests: [requestFor(source, {
      assetKey: 'characters:CHR-001-S07',
      assetId: 'CHR-001-S07',
      assetName: '袁基（太仆朝会礼服）'
    })]
  });
  assert.equal(seasonal.items[0].assetKey, 'characters:CHR-001-S07');
  assert.match(
    seasonal.items[0].outputPath,
    /^输出\/资产图\/返修\/角色\/CHR-001-S07\/img-[a-f0-9]{64}\.png$/u
  );
  await assert.rejects(
    createImageRevisionQueueItems({
      skillRoot: root,
      batchId: `rev-batch-${'8'.repeat(32)}`,
      requests: [requestFor(source, {
        assetKey: 'characters:legacy-user-path',
        assetId: 'legacy-user-path'
      })]
    }),
    /资产 ID 与类型不匹配/u
  );
});

test('character turnaround preset creates a fixed derivation job from exactly one source image', async (t) => {
  const source = await fixture();
  t.after(() => rm(source.root, { recursive: true, force: true }));
  const preset = getImageDerivationPreset(CHARACTER_TURNAROUND_PRESET_ID);
  const presetSnapshot = makeImageDerivationPresetSnapshot(preset);
  const built = await createImageRevisionQueueItems({
    skillRoot: source.root,
    batchId: BATCH_ID,
    requests: [requestFor(source, {
      revisionInstruction: '内置衍生预设：角色三视图 v2',
      presetSnapshot
    })],
    now: '2026-08-09T00:00:00.000Z'
  });
  const item = built.items[0];
  assert.deepEqual(Object.keys(item).sort(), [...IMAGE_DERIVATION_ITEM_KEYS].sort());
  assert.equal(item.operation, 'derivation');
  assert.equal(item.outputPurpose, 'turnaround');
  assert.deepEqual(item.presetSnapshot, { id: 'character-turnaround', version: 2, title: '角色三视图' });
  assert.equal(item.effectivePrompt, buildImageDerivationPrompt(item));
  assert.match(item.effectivePrompt, /严格 90 度侧面全身/u);
  assert.match(item.effectivePrompt, /正面全身.*背面全身/u);
  assert.match(item.effectivePrompt, /原图精确提示词/u);
  assert.doesNotMatch(item.effectivePrompt, /只修改返修意见明确点名/u);

  const job = makeImageRevisionWorkerJob({
    paths: getImageRevisionPaths(source.root),
    item,
    state: {
      attempts: 1,
      workerReceiptNonce: '12345678-1234-4123-8123-123456789abc'
    }
  });
  assert.equal(job.operation, 'derivation');
  assert.equal(job.outputPurpose, 'turnaround');
  assert.deepEqual(job.presetSnapshot, presetSnapshot);
  assert.deepEqual(job.referenced_image_paths, [job.sourceImage]);

  const file = { sha256: '1'.repeat(64), size: PNG.length, width: 1, height: 1 };
  const receipt = makeGalleryReceipt({
    item,
    sourceSnapshot: file,
    outputSnapshot: file,
    usedPrompt: item.effectivePrompt,
    createdAt: '2026-08-09T00:00:01.000Z'
  });
  assert.equal(receipt.origin.kind, 'derivation');
  assert.deepEqual(receipt.derivation, {
    presetId: 'character-turnaround',
    presetVersion: 2,
    presetTitle: '角色三视图',
    outputPurpose: 'turnaround'
  });
});

test('revision of a turnaround keeps derivation metadata but uses revision prompt semantics', async (t) => {
  const source = await fixture();
  t.after(() => rm(source.root, { recursive: true, force: true }));
  const presetSnapshot = makeImageDerivationPresetSnapshot(
    getImageDerivationPreset(CHARACTER_TURNAROUND_PRESET_ID)
  );
  const built = await createImageRevisionQueueItems({
    skillRoot: source.root,
    batchId: BATCH_ID,
    requests: [requestFor(source, {
      operation: 'derivation_revision',
      revisionInstruction: '只修正背面衣摆',
      presetSnapshot
    })],
    now: '2026-08-09T00:00:00.000Z'
  });
  const item = built.items[0];
  assert.equal(item.operation, 'derivation_revision');
  assert.equal(item.outputPurpose, 'turnaround');
  assert.equal(item.effectivePrompt, buildEffectiveRevisionPrompt(item));
  assert.match(item.effectivePrompt, /只修改返修意见明确点名/u);
  const file = { sha256: '1'.repeat(64), size: PNG.length, width: 1, height: 1 };
  const receipt = makeGalleryReceipt({
    item,
    sourceSnapshot: file,
    outputSnapshot: file,
    usedPrompt: item.effectivePrompt,
    createdAt: '2026-08-09T00:00:01.000Z'
  });
  assert.equal(receipt.origin.kind, 'revision');
  assert.equal(receipt.derivation.presetTitle, '角色三视图');
  assert.equal(receipt.derivation.outputPurpose, 'turnaround');
});

test('derivation registry owns public capabilities and rejects crossed preset metadata', () => {
  assert.deepEqual(
    listImageDerivationPresets().map(({ id, version, outputPurpose }) => ({
      id, version, outputPurpose
    })),
    [{ id: 'character-turnaround', version: 2, outputPurpose: 'turnaround' }]
  );
  assert.throws(
    () => validateGalleryReceipt({
      version: 2,
      kind: GALLERY_RECEIPT_KIND,
      imageId: `img-${'9'.repeat(64)}`,
      asset: { key: 'characters:CHAR-001-EP1', id: 'CHAR-001-EP1', name: '阿青', type: 'characters' },
      parentImageId: PARENT_ID,
      origin: { backend: 'builtin', kind: 'derivation' },
      status: 'pending_review',
      reviewStatus: 'pending_review',
      outputPath: '输出/资产图/返修/角色/CHAR-001-EP1/test.png',
      blobPath: `cache/图库/blobs/${'1'.repeat(2)}/${'1'.repeat(64)}.png`,
      usedPrompt: 'test',
      promptSource: 'exact',
      revisionInstruction: 'test',
      inputFingerprint: '2'.repeat(64),
      sourceFile: { path: '输出/资产图/角色/source.png', sha256: '3'.repeat(64), size: 1, width: 1, height: 1 },
      file: { sha256: '1'.repeat(64), size: 1, width: 1, height: 1 },
      createdAt: '2026-08-09T00:00:00.000Z',
      derivation: {
        presetId: 'character-turnaround',
        presetVersion: 1,
        presetTitle: '角色三视图',
        outputPurpose: 'style-variant'
      }
    }),
    /图库衍生收据元数据无效/u
  );
});

test('revision queue rejects source or project-root changes after gallery selection', async (t) => {
  const assertSourceChanged = async (source, overrides = {}) => {
    await assert.rejects(
      createImageRevisionQueueItems({
        skillRoot: source.root,
        batchId: BATCH_ID,
        requests: [requestFor(source, overrides)]
      }),
      (error) => error?.code === 'REVISION_SOURCE_CHANGED'
    );
  };

  await t.test('rejects a replacement with a different byte size', async (subtest) => {
    const source = await fixture();
    subtest.after(() => rm(source.root, { recursive: true, force: true }));
    assert.notEqual(PNG_DIFFERENT_SIZE_REPLACEMENT.length, source.sourceSize);
    await writeFile(source.sourceAbsolute, PNG_DIFFERENT_SIZE_REPLACEMENT);
    await assertSourceChanged(source);
  });

  await t.test('rejects a same-size replacement by sha256', async (subtest) => {
    const source = await fixture();
    subtest.after(() => rm(source.root, { recursive: true, force: true }));
    assert.equal(PNG_SAME_SIZE_REPLACEMENT.length, source.sourceSize);
    assert.notEqual(
      createHash('sha256').update(PNG_SAME_SIZE_REPLACEMENT).digest('hex'),
      source.sourceSha256
    );
    await writeFile(source.sourceAbsolute, PNG_SAME_SIZE_REPLACEMENT);
    await assertSourceChanged(source);
  });

  await t.test('rejects a mismatched project-root identity', async (subtest) => {
    const source = await fixture();
    subtest.after(() => rm(source.root, { recursive: true, force: true }));
    await assertSourceChanged(source, {
      projectRootIdentity: `${source.projectRootIdentity}:different`
    });
  });
});

test('revision batches append without replacing older batches and expose status', async (t) => {
  const source = await fixture();
  const { root } = source;
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = await createImageRevisionQueueItems({
    skillRoot: root,
    batchId: BATCH_ID,
    requests: [requestFor(source)]
  });
  const appended = await appendImageRevisionQueueItems({
    skillRoot: root,
    batchId: first.batchId,
    items: first.items
  });
  assert.equal(appended.reused, false);
  const again = await appendImageRevisionQueueItems({
    skillRoot: root,
    batchId: first.batchId,
    items: first.items
  });
  assert.equal(again.reused, true);

  const secondBatchId = `rev-batch-${'c'.repeat(32)}`;
  const second = await createImageRevisionQueueItems({
    skillRoot: root,
    batchId: secondBatchId,
    requests: [requestFor(source, { imageId: `img-${'d'.repeat(64)}` })]
  });
  await appendImageRevisionQueueItems({
    skillRoot: root,
    batchId: second.batchId,
    items: second.items
  });
  const queue = await readImageRevisionQueue(root);
  assert.deepEqual(queue.items.map((item) => item.batchId), [BATCH_ID, secondBatchId]);
  const status = await getImageRevisionBatchStatus({ skillRoot: root, batchId: BATCH_ID });
  assert.equal(status.status, 'queued');
  assert.equal(status.counts.pending, 1);
});

test('worker and gallery receipts are strict, nonce-bound records', () => {
  const item = {
    imageId: `img-${'e'.repeat(64)}`,
    assetKey: 'characters:CHAR-001-EP1',
    assetId: 'CHAR-001-EP1',
    assetName: '阿青',
    assetType: 'characters',
    parentImageId: PARENT_ID,
    sourcePath: '输出/资产图/角色/CHAR-001-EP1_阿青.png',
    outputPath: `输出/资产图/返修/角色/CHAR-001-EP1/img-${'e'.repeat(64)}.png`,
    effectivePrompt: '最终提示词',
    revisionInstruction: '改成蓝色',
    inputFingerprint: 'f'.repeat(64)
  };
  const worker = makeImageRevisionWorkerReceipt({
    nonce: '12345678-1234-4123-8123-123456789abc',
    imageId: item.imageId,
    status: 'completed',
    outputPath: item.outputPath,
    usedPrompt: item.effectivePrompt
  });
  assert.deepEqual(validateImageRevisionWorkerReceipt(worker), worker);
  assert.throws(
    () => validateImageRevisionWorkerReceipt({ ...worker, extra: true }),
    /结构无效/u
  );
  const file = { sha256: '1'.repeat(64), size: PNG.length, width: 1, height: 1 };
  const gallery = makeGalleryReceipt({
    item,
    sourceSnapshot: { ...file },
    outputSnapshot: { ...file },
    usedPrompt: item.effectivePrompt,
    createdAt: '2026-08-09T00:00:00.000Z'
  });
  assert.equal(gallery.kind, GALLERY_RECEIPT_KIND);
  assert.equal(gallery.status, 'pending_review');
  assert.equal(gallery.reviewStatus, 'pending_review');
  assert.deepEqual(validateGalleryReceipt(gallery), gallery);
  const original = makeGalleryImageReceipt({
    imageId: `img-${'9'.repeat(64)}`,
    asset: { key: item.assetKey, id: item.assetId, name: item.assetName, type: item.assetType },
    backend: 'api',
    outputPath: item.sourcePath,
    usedPrompt: 'API 实际提示词',
    promptSource: 'exact',
    inputFingerprint: '8'.repeat(64),
    file,
    createdAt: '2026-08-09T00:00:00.000Z'
  });
  assert.equal(original.parentImageId, null);
  assert.equal(original.origin.kind, 'generation');
  assert.equal(original.status, 'current');
  assert.throws(
    () => validateGalleryReceipt({
      ...original,
      asset: { ...original.asset, key: '角色:CHAR-001-EP1' }
    }),
    /资产信息无效/u
  );
});
