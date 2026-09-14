import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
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

test('Prompt-redraw reference import delegates normalization to the shared hardened runner', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-revision-reference-runner-'));
  const scriptsRoot = await mkdtemp(path.join(os.tmpdir(), 'ka-revision-reference-scripts-'));
  t.after(() => Promise.all([
    rm(root, { recursive: true, force: true }),
    rm(scriptsRoot, { recursive: true, force: true })
  ]));
  await mkdir(path.join(root, 'cache'), { recursive: true });
  const invocations = [];
  const store = createGalleryRevisionReferenceStore({
    resolveProjectRoot: async () => ({ rootPath: root }),
    materializeProjectRuntime: async () => ({ scriptsRoot }),
    runImageNormalizer: async (input) => {
      invocations.push(input);
      await copyFile(input.source, input.destination);
    },
    now: () => new Date('2026-08-19T02:03:04.000Z')
  });

  await store.importImage({
    projectId: 'project-a', filename: 'lighting-reference.png', stream: Readable.from([PNG])
  });
  assert.equal(invocations.length, 1);
  assert.equal(invocations[0].scriptsRoot, await realpath(scriptsRoot));
  assert.equal(typeof invocations[0].createError, 'function');
  assert.equal(invocations[0].maxBytes > PNG.length, true);
});

test('Prompt-redraw reference import removes staging files after a normalization timeout', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-revision-reference-timeout-'));
  const scriptsRoot = await mkdtemp(path.join(os.tmpdir(), 'ka-revision-reference-timeout-scripts-'));
  t.after(() => Promise.all([
    rm(root, { recursive: true, force: true }),
    rm(scriptsRoot, { recursive: true, force: true })
  ]));
  await mkdir(path.join(root, 'cache'), { recursive: true });
  const store = createGalleryRevisionReferenceStore({
    resolveProjectRoot: async () => ({ rootPath: root }),
    materializeProjectRuntime: async () => ({ scriptsRoot }),
    runImageNormalizer: async ({ createError }) => { throw createError('timeout'); }
  });

  await assert.rejects(store.importImage({
    projectId: 'project-a', filename: 'lighting-reference.png', stream: Readable.from([PNG])
  }), (error) => error.code === 'REVISION_REFERENCE_TOOL_TIMEOUT');
  const staging = path.join(getImageRevisionPaths(root).revisionCacheDir, 'references', 'staging');
  assert.deepEqual(await readdir(staging), []);
});
