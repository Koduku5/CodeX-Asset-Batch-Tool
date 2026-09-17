import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import {
  createReferenceImageStore,
  MAX_REFERENCE_IMAGE_BYTES,
  REFERENCE_INDEX_FILENAME,
  ReferenceImageStoreError
} from '../src/server/reference-image-store.mjs';
import { ImageInputNormalizerError } from '../src/server/image-input-normalizer.mjs';
import { writeJsonFileAtomic } from '../src/server/storage/atomic-json-file.mjs';

const makeFixture = async (storeOverrides = {}) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-reference-store-'));
  const projects = new Map();
  for (const id of ['project-a', 'project-b']) {
    const projectRoot = join(root, id);
    await mkdir(join(projectRoot, 'cache'), { recursive: true });
    projects.set(id, projectRoot);
  }
  const materialized = [];
  const imageInputNormalizer = {
    normalize: async ({ projectId, sourceName, stream }) => {
      materialized.push(projectId);
      if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
        throw new ImageInputNormalizerError('invalid-body', 'unreadable');
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of stream) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += bytes.length;
        if (size > MAX_REFERENCE_IMAGE_BYTES) {
          throw new ImageInputNormalizerError('too-large', 'too large');
        }
        chunks.push(bytes);
      }
      if (size === 0) throw new ImageInputNormalizerError('empty', 'empty');
      const bytes = Buffer.concat(chunks);
      return Object.freeze({
        sourceName,
        bytes,
        size,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        width: 1,
        height: 1
      });
    }
  };
  const store = createReferenceImageStore({
    resolveProjectRoot: async (projectId) => ({ rootPath: projects.get(projectId) }),
    materializeProjectRuntime: async ({ projectId }) => { materialized.push(projectId); },
    imageInputNormalizer,
    clock: () => new Date('2026-08-04T00:00:00.000Z'),
    ...storeOverrides
  });
  return { root, projects, materialized, store };
};

test('reference images are normalized into each project cache and exposed only by safe metadata', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const bytes = Buffer.from('normalized-png-fixture');
  const first = await fixture.store.importImage({
    projectId: 'project-a',
    styleId: 'cg',
    sheetName: '场景',
    filename: '树林.webp',
    stream: Readable.from([bytes])
  });
  assert.match(first.referenceId, /^ref-[a-f0-9]{64}$/u);
  assert.equal(first.path.startsWith('cache/内置参考图/cg/场景/'), true);
  assert.equal(first.path.endsWith('.png'), true);
  assert.equal(first.sourceName, '树林.webp');
  assert.equal(Object.values(first).some((value) => typeof value === 'string' && value.includes(fixture.root)), false);
  assert.deepEqual(fixture.materialized, ['project-a']);
  assert.equal(
    JSON.parse(await readFile(join(fixture.projects.get('project-a'), 'cache', '内置参考图', REFERENCE_INDEX_FILENAME), 'utf8')).entries.length,
    1
  );

  const duplicate = await fixture.store.importImage({
    projectId: 'project-a', styleId: 'cg', sheetName: '场景', filename: '同图.jpg', stream: Readable.from([bytes])
  });
  assert.equal(duplicate.referenceId, first.referenceId);
  assert.equal((await fixture.store.listImages({ projectId: 'project-a' })).length, 1);

  const otherSheet = await fixture.store.importImage({
    projectId: 'project-a', styleId: 'cg', sheetName: '道具', filename: '同图.png', stream: Readable.from([bytes])
  });
  assert.notEqual(otherSheet.referenceId, first.referenceId);
  assert.equal((await fixture.store.listImages({ projectId: 'project-b' })).length, 0);

  const content = await fixture.store.readImage({ projectId: 'project-a', referenceId: first.referenceId });
  assert.deepEqual(content.bytes, bytes);
  assert.equal(content.entry.referenceId, first.referenceId);

  assert.deepEqual(
    await fixture.store.removeImage({ projectId: 'project-a', referenceId: first.referenceId }),
    { referenceId: first.referenceId, removed: true }
  );
  assert.equal((await fixture.store.listImages({ projectId: 'project-a', sheetName: '场景' })).length, 0);
  assert.equal((await fixture.store.listImages({ projectId: 'project-a', sheetName: '道具' })).length, 1);
});

test('legacy root-level reference index is moved into the reference owner directory', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const projectRoot = fixture.projects.get('project-a');
  const legacyIndex = join(projectRoot, 'cache', '提示词参考图索引.json');
  await writeJsonFileAtomic(legacyIndex, { version: 1, entries: [] });

  assert.deepEqual(await fixture.store.listImages({ projectId: 'project-a' }), []);
  assert.deepEqual(
    JSON.parse(await readFile(join(projectRoot, 'cache', '内置参考图', REFERENCE_INDEX_FILENAME), 'utf8')),
    { version: 1, entries: [] }
  );
  await assert.rejects(readFile(legacyIndex, 'utf8'), (error) => error?.code === 'ENOENT');
});

test('the seventeenth reference is rejected before publication and leaves the published file set unchanged', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  for (let index = 0; index < 16; index += 1) {
    await fixture.store.importImage({
      projectId: 'project-a', styleId: 'cg', sheetName: '场景', filename: `${index}.png`,
      stream: Readable.from([Buffer.from(`image-${index}`)])
    });
  }
  const storeRoot = join(fixture.projects.get('project-a'), 'cache', '内置参考图');
  const before = (await readdir(storeRoot, { recursive: true })).sort();
  const duplicate = await fixture.store.importImage({
    projectId: 'project-a', styleId: 'cg', sheetName: '场景', filename: 'duplicate.png',
    stream: Readable.from([Buffer.from('image-0')])
  });
  const afterDuplicate = await fixture.store.listImages({ projectId: 'project-a' });
  assert.equal(afterDuplicate.length, 16);
  assert.equal(afterDuplicate.some((entry) => entry.referenceId === duplicate.referenceId), true);
  assert.deepEqual((await readdir(storeRoot, { recursive: true })).sort(), before);
  await assert.rejects(fixture.store.importImage({
    projectId: 'project-a', styleId: 'cg', sheetName: '场景', filename: '17.png',
    stream: Readable.from([Buffer.from('image-17')])
  }), (error) => error instanceof ReferenceImageStoreError && error.code === 'REFERENCE_LIMIT_REACHED');
  assert.deepEqual((await readdir(storeRoot, { recursive: true })).sort(), before);
});

test('failed index publication compensates the image file and permits a clean retry', async (t) => {
  let failIndex = true;
  const fixture = await makeFixture({
    writeIndexImpl: async (target, value) => {
      if (failIndex) throw new Error('injected index publication failure');
      return writeJsonFileAtomic(target, value);
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const input = {
    projectId: 'project-a', styleId: 'cg', sheetName: '道具', filename: 'prop.png'
  };
  await assert.rejects(fixture.store.importImage({ ...input, stream: Readable.from(['prop']) }), /injected index/u);
  const targetRoot = join(fixture.projects.get('project-a'), 'cache', '内置参考图', 'cg', '道具');
  assert.deepEqual(await readdir(targetRoot), []);
  failIndex = false;
  const entry = await fixture.store.importImage({ ...input, stream: Readable.from(['prop']) });
  assert.equal((await fixture.store.listImages({ projectId: 'project-a' }))[0].referenceId, entry.referenceId);
});

test('delete publication failure keeps the index retryable and interrupted quarantine is recovered', async (t) => {
  let failDeleteRename = false;
  const fixture = await makeFixture({
    renameImpl: async (source, destination) => {
      if (failDeleteRename && destination.includes('.deleting-')) {
        failDeleteRename = false;
        const error = new Error('injected delete publication failure');
        error.code = 'EACCES';
        throw error;
      }
      return rename(source, destination);
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const bytes = Buffer.from('retryable-delete');
  const entry = await fixture.store.importImage({
    projectId: 'project-a', styleId: 'anime', sheetName: '角色', filename: 'hero.png',
    stream: Readable.from([bytes])
  });
  failDeleteRename = true;
  await assert.rejects(
    fixture.store.removeImage({ projectId: 'project-a', referenceId: entry.referenceId }),
    /injected delete publication/u
  );
  assert.equal((await fixture.store.listImages({ projectId: 'project-a' })).length, 1);
  assert.deepEqual((await fixture.store.readImage({ projectId: 'project-a', referenceId: entry.referenceId })).bytes, bytes);

  const target = join(fixture.projects.get('project-a'), ...entry.path.split('/'));
  const quarantine = join(target, '..', `.deleting-${entry.referenceId}-00000000-0000-4000-8000-000000000000.png`);
  await rename(target, quarantine);
  assert.deepEqual((await fixture.store.readImage({ projectId: 'project-a', referenceId: entry.referenceId })).bytes, bytes);
  assert.equal((await readdir(join(target, '..'))).some((name) => name.startsWith('.deleting-')), false);
  assert.deepEqual(
    await fixture.store.removeImage({ projectId: 'project-a', referenceId: entry.referenceId }),
    { referenceId: entry.referenceId, removed: true }
  );
});

test('reference store rejects untrusted selectors, names, ids and oversized bodies', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const expectCode = async (promise, code) => assert.rejects(promise, (error) => {
    assert.equal(error instanceof ReferenceImageStoreError, true);
    assert.equal(error.code, code);
    return true;
  });
  await expectCode(fixture.store.importImage({
    projectId: 'project-a', styleId: '../cg', sheetName: '场景', filename: 'a.png', stream: Readable.from(['x'])
  }), 'INVALID_REFERENCE_STYLE');
  await expectCode(fixture.store.importImage({
    projectId: 'project-a', styleId: 'cg', sheetName: '../场景', filename: 'a.png', stream: Readable.from(['x'])
  }), 'INVALID_REFERENCE_SHEET');
  await expectCode(fixture.store.importImage({
    projectId: 'project-a', styleId: 'cg', sheetName: '场景', filename: '../a.png', stream: Readable.from(['x'])
  }), 'INVALID_REFERENCE_FILENAME');
  await expectCode(fixture.store.importImage({
    projectId: 'project-a', styleId: 'cg', sheetName: '场景', filename: 'a.svg', stream: Readable.from(['x'])
  }), 'UNSUPPORTED_REFERENCE_IMAGE');
  await expectCode(fixture.store.importImage({
    projectId: 'project-a', styleId: 'cg', sheetName: '场景', filename: 'a.png',
    stream: Readable.from([Buffer.alloc(MAX_REFERENCE_IMAGE_BYTES), Buffer.from('x')])
  }), 'REFERENCE_IMAGE_TOO_LARGE');
  await expectCode(fixture.store.readImage({ projectId: 'project-a', referenceId: '../secret' }), 'INVALID_REFERENCE_ID');
});
