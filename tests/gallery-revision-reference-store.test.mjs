import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import { createGalleryRevisionReferenceStore } from '../src/server/gallery-revision-reference-store.mjs';
import {
  getImageRevisionPaths,
  resolveRevisionSourcePath
} from '../engine/scripts/lib/image-revision/paths.mjs';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

test('uploaded Prompt-redraw references use an independent immutable store and resolve as queue snapshots', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-revision-reference-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createGalleryRevisionReferenceStore({
    resolveProjectRoot: async () => ({ rootPath: root }),
    materializeProjectRuntime: async () => { throw new Error('injected normalizer must not materialize runtime'); },
    normalizeImage: ({ source, destination }) => copyFile(source, destination),
    now: () => new Date('2026-08-19T02:03:04.000Z')
  });

  const imported = await store.importImage({
    projectId: 'project-a',
    filename: 'lighting-reference.png',
    stream: Readable.from([PNG])
  });
  assert.match(imported.referenceId, /^img-[a-f0-9]{64}$/u);
  assert.equal(imported.referenceId, `img-${imported.sha256}`);
  assert.equal(imported.sourceName, 'lighting-reference.png');

  const sources = await store.findSources({
    projectId: 'project-a',
    referenceIds: [imported.referenceId, `img-${'f'.repeat(64)}`]
  });
  assert.equal(sources.size, 1);
  const source = sources.get(imported.referenceId);
  assert.ok(source.sourcePath.includes('image-revisions/references/blobs')
    || source.sourcePath.includes('图片返修/references/blobs'));
  const resolved = resolveRevisionSourcePath(getImageRevisionPaths(root), source.sourcePath);
  assert.equal(resolved.absolute.endsWith(`${imported.sha256}.png`), true);

  const image = await store.readImage({ projectId: 'project-a', referenceId: imported.referenceId });
  assert.deepEqual(image.bytes, PNG);
  assert.equal(image.etag, `"${imported.sha256}"`);
});
