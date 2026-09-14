import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { installGalleryBlob } from '../src/server/gallery/blob-store.mjs';
import { GalleryServiceError } from '../src/server/gallery/errors.mjs';
import { inspectPng } from '../src/server/gallery/png.mjs';
import {
  generateThumbnailWithPillow,
  readOrCreateGalleryThumbnail,
  thumbnailCachePathForTest,
  withThumbnailGenerationPermitForTest
} from '../src/server/gallery/thumbnail-store.mjs';

const PNG_A = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const PNG_B = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64'
);
const TRANSPARENT_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEUlEQVR4nGP8zwAFYMZ/hgYAHIgDf/kpLG0AAAAASUVORK5CYII=',
  'base64'
);

const installSource = async (root, bytes, label) => {
  const sourcePath = `输出/资产图/返修/thumbnail/${label}.png`;
  const target = join(root, ...sourcePath.split('/'));
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, bytes);
  const source = { path: sourcePath, ...inspectPng(bytes) };
  await installGalleryBlob(root, sourcePath, source);
  return source;
};

test('default Pillow generator runs on the selected supported Python runtime', async () => {
  const bytes = await generateThumbnailWithPillow(PNG_A);
  const snapshot = inspectPng(bytes);
  assert.equal(snapshot.width, 1);
  assert.equal(snapshot.height, 1);
});

test('default Pillow generator preserves an alpha channel for transparent thumbnails', async () => {
  assert.equal(TRANSPARENT_PNG[25], 6, 'fixture must be an RGBA PNG');
  const bytes = await generateThumbnailWithPillow(TRANSPARENT_PNG);
  const snapshot = inspectPng(bytes);
  assert.deepEqual([snapshot.width, snapshot.height], [2, 2]);
  assert.equal(bytes[25], 6, 'thumbnail must remain RGBA instead of flattening transparency');
});

test('SHA-derived thumbnail cache coalesces concurrent generation and repairs corrupt cache atomically', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-gallery-thumbnail-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = await installSource(root, PNG_A, 'source-a');
  let generations = 0;
  const generate = async () => {
    generations += 1;
    await new Promise((resolve) => setTimeout(resolve, 30));
    return PNG_A;
  };

  const [first, concurrent] = await Promise.all([
    readOrCreateGalleryThumbnail(root, source, { generate }),
    readOrCreateGalleryThumbnail(root, source, { generate })
  ]);
  assert.equal(generations, 1);
  assert.deepEqual(first.bytes, PNG_A);
  assert.deepEqual(concurrent.bytes, PNG_A);
  const cachePath = join(root, ...thumbnailCachePathForTest(source.sha256).split('/'));
  assert.deepEqual(await readFile(cachePath), PNG_A);
  assert.match(cachePath, new RegExp(`${source.sha256.slice(0, 2)}.*${source.sha256}`, 'u'));

  await writeFile(cachePath, PNG_B);
  const repaired = await readOrCreateGalleryThumbnail(root, source, { generate });
  assert.equal(generations, 2);
  assert.deepEqual(repaired.bytes, PNG_A);
  assert.deepEqual(await readFile(cachePath), PNG_A);

  const reused = await readOrCreateGalleryThumbnail(root, source, {
    generate: async () => { throw new Error('must not regenerate a valid cache'); }
  });
  assert.deepEqual(reused.bytes, PNG_A);
});

test('thumbnail generator failures remain typed gallery errors with service status', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-gallery-thumbnail-error-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = await installSource(root, PNG_B, 'source-b');
  await assert.rejects(
    readOrCreateGalleryThumbnail(root, source, {
      generate: async () => { throw new Error('renderer unavailable'); }
    }),
    (error) => {
      assert.equal(error instanceof GalleryServiceError, true);
      assert.equal(error.code, 'GALLERY_THUMBNAIL_FAILED');
      assert.equal(error.status, 503);
      return true;
    }
  );
});

test('thumbnail generation semaphore caps concurrent renderers at two', async () => {
  let active = 0;
  let maximum = 0;
  const task = () => withThumbnailGenerationPermitForTest(async () => {
    active += 1;
    maximum = Math.max(maximum, active);
    await new Promise((resolve) => setTimeout(resolve, 30));
    active -= 1;
  });
  await Promise.all([task(), task(), task(), task(), task()]);
  assert.equal(maximum, 2);
});

test('thumbnail generation rejects source pixel counts above its tighter safety ceiling', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-gallery-thumbnail-pixels-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(
    readOrCreateGalleryThumbnail(root, {
      path: '输出/资产图/返修/oversized.png',
      sha256: 'a'.repeat(64),
      size: 1,
      width: 8192,
      height: 8192
    }, { generate: async () => PNG_A }),
    (error) => error instanceof GalleryServiceError
      && error.code === 'GALLERY_THUMBNAIL_SOURCE_TOO_LARGE'
      && error.status === 422
  );
});

test('thumbnail cache key is content-addressed instead of image or asset identity', () => {
  const digest = createHash('sha256').update('same-content').digest('hex');
  assert.equal(thumbnailCachePathForTest(digest), thumbnailCachePathForTest(digest));
  assert.match(thumbnailCachePathForTest(digest), new RegExp(digest, 'u'));
});
