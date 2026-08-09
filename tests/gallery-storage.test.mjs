import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import {
  createGalleryService,
  GalleryServiceError
} from '../src/server/gallery-service.mjs';
import {
  IMAGE_OUTPUT_RELATIVE_ROOT,
  MAX_GALLERY_IMAGE_BYTES
} from '../src/server/gallery/constants.mjs';
import { MAX_VALIDATED_PNG_BYTES } from '../engine/scripts/lib/pipeline-runtime/image-validation.mjs';
import { galleryPaths } from '../src/server/gallery/gallery-index.mjs';
import { installGalleryBlob } from '../src/server/gallery/blob-store.mjs';
import { makeGalleryBlobPath } from '../src/server/gallery/receipt-contracts.mjs';

const PNG_A = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const PNG_B = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64'
);

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const imageId = (label) => `img-${sha256(Buffer.from(label, 'utf8'))}`;
const outputPath = (filename) => [...IMAGE_OUTPUT_RELATIVE_ROOT, 'legacy', filename].join('/');

test('gallery server and generation runtime share one PNG size contract', () => {
  assert.equal(MAX_GALLERY_IMAGE_BYTES, MAX_VALIDATED_PNG_BYTES);
});

test('concurrent blob installers both await a directory durability checkpoint', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-gallery-blob-durability-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourcePath = outputPath('durable.png');
  await writeRelative(root, sourcePath, PNG_A);
  const expected = {
    sha256: sha256(PNG_A),
    size: PNG_A.length,
    width: 1,
    height: 1
  };
  const synchronized = [];
  const install = () => installGalleryBlob(root, sourcePath, expected, {
    syncDirectory: async (directory) => synchronized.push(directory)
  });
  const results = await Promise.all([install(), install()]);
  assert.deepEqual(results.map((result) => result.reused).sort(), [false, true]);
  assert.equal(synchronized.length, 2);

  const durabilityFailure = Object.assign(new Error('directory sync failed'), { code: 'EIO' });
  await assert.rejects(
    installGalleryBlob(root, sourcePath, expected, {
      syncDirectory: async () => { throw durabilityFailure; }
    }),
    durabilityFailure
  );
});

const writeRelative = async (root, relativePath, bytes) => {
  const target = join(root, ...relativePath.split('/'));
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, bytes);
  return target;
};

const legacyReceipt = ({
  id,
  sourcePath,
  bytes,
  parentImageId = null,
  status = parentImageId ? 'pending_review' : 'current',
  createdAt = '2026-08-09T00:00:00.000Z'
}) => ({
  version: 1,
  imageId: id,
  assetKey: 'characters:CHAR-001-EP1',
  assetId: 'CHAR-001-EP1',
  assetName: 'Legacy character',
  assetType: 'characters',
  parentImageId,
  backend: 'builtin',
  status,
  outputPath: sourcePath,
  usedPrompt: 'exact legacy prompt',
  promptSource: 'exact',
  revisionInstruction: parentImageId ? 'legacy revision' : '',
  inputFingerprint: 'f'.repeat(64),
  file: {
    sha256: sha256(bytes),
    size: bytes.length,
    width: 1,
    height: 1
  },
  createdAt
});

const writeLegacyReceipt = async (root, receipt) => {
  const target = join(galleryPaths(root).receipts, `${receipt.imageId}.json`);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  return target;
};

const makeService = (root) => createGalleryService({
  resolveProjectRoot: async () => ({ rootPath: root }),
  clock: () => new Date('2026-08-09T12:00:00.000Z')
});

const expectGalleryCode = async (promise, code) => assert.rejects(promise, (error) => {
  assert.equal(error instanceof GalleryServiceError, true);
  assert.equal(error.code, code);
  return true;
});

test('v1 receipts lazily install an independent immutable blob and survive delivery removal', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-gallery-blob-migrate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = imageId('legacy-root');
  const sourcePath = outputPath('legacy-root.png');
  const delivery = await writeRelative(root, sourcePath, PNG_A);
  await writeLegacyReceipt(root, legacyReceipt({ id, sourcePath, bytes: PNG_A }));

  const first = await makeService(root).list({ projectId: 'project-a' });
  assert.equal(first.assets[0].currentImageId, id);
  const blobPath = makeGalleryBlobPath(sha256(PNG_A));
  const blob = join(root, ...blobPath.split('/'));
  assert.deepEqual(await readFile(blob), PNG_A);

  await writeFile(delivery, PNG_B);
  assert.deepEqual(await readFile(blob), PNG_A, 'delivery and blob must not share an inode');
  assert.deepEqual(
    (await makeService(root).readImage({ projectId: 'project-a', imageId: id })).bytes,
    PNG_A
  );

  await rm(delivery);
  const afterRemoval = makeService(root);
  const listed = await afterRemoval.list({ projectId: 'project-a' });
  assert.equal(listed.assets[0].versions[0].imageId, id);
  assert.deepEqual(
    (await afterRemoval.readImage({ projectId: 'project-a', imageId: id })).bytes,
    PNG_A
  );
});

test('a corrupt existing blob is diagnosed and never overwritten from delivery provenance', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-gallery-blob-corrupt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = imageId('corrupt-root');
  const sourcePath = outputPath('corrupt-root.png');
  await writeRelative(root, sourcePath, PNG_A);
  await writeLegacyReceipt(root, legacyReceipt({ id, sourcePath, bytes: PNG_A }));
  await makeService(root).list({ projectId: 'project-a' });

  const blob = join(root, ...makeGalleryBlobPath(sha256(PNG_A)).split('/'));
  await writeFile(blob, PNG_B);
  const service = makeService(root);
  const listed = await service.list({ projectId: 'project-a' });
  assert.equal(listed.assets[0].versions[0].imageId, id);
  const index = JSON.parse(await readFile(galleryPaths(root).index, 'utf8'));
  assert.deepEqual(index.diagnostics, [{
    imageId: id,
    integrityStatus: 'corrupt',
    lineageStatus: 'root'
  }]);
  await expectGalleryCode(
    service.readImage({ projectId: 'project-a', imageId: id }),
    'GALLERY_IMAGE_CHANGED'
  );
  assert.deepEqual(await readFile(blob), PNG_B);
});

test('a missing parent is reported without pruning a readable descendant', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-gallery-lineage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const parentId = imageId('lineage-parent');
  const childId = imageId('lineage-child');
  const parentPath = outputPath('lineage-parent.png');
  const childPath = outputPath('lineage-child.png');
  const parentDelivery = await writeRelative(root, parentPath, PNG_A);
  const childDelivery = await writeRelative(root, childPath, PNG_B);
  const parentReceipt = await writeLegacyReceipt(root, legacyReceipt({
    id: parentId,
    sourcePath: parentPath,
    bytes: PNG_A
  }));
  await writeLegacyReceipt(root, legacyReceipt({
    id: childId,
    sourcePath: childPath,
    bytes: PNG_B,
    parentImageId: parentId,
    createdAt: '2026-08-09T01:00:00.000Z'
  }));

  await makeService(root).list({ projectId: 'project-a' });
  await Promise.all([rm(parentReceipt), rm(parentDelivery), rm(childDelivery)]);

  const service = makeService(root);
  const listed = await service.list({ projectId: 'project-a' });
  assert.equal(listed.assets.length, 1);
  assert.equal(listed.assets[0].currentImageId, childId);
  assert.deepEqual(listed.assets[0].versions.map((item) => item.imageId), [childId]);
  assert.deepEqual(
    (await service.readImage({ projectId: 'project-a', imageId: childId })).bytes,
    PNG_B
  );
  const index = JSON.parse(await readFile(galleryPaths(root).index, 'utf8'));
  assert.deepEqual(index.diagnostics, [{
    imageId: childId,
    integrityStatus: 'available',
    lineageStatus: 'missing_parent'
  }]);
});
