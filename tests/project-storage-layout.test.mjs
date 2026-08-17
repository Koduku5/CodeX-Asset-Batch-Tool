import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  ProjectStorageLayoutError,
  projectStoragePath,
  resolveProjectStorageOwnerRoot
} from '../src/server/project-storage/layout.mjs';

test('project storage owners resolve to stable isolated roots', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-project-storage-'));
  context.after(() => rm(root, { recursive: true, force: true }));

  assert.equal(projectStoragePath(root, 'promptStudio', 'draft.json'), join(root, '.ka', 'state', 'prompt-studio', 'draft.json'));
  assert.equal(projectStoragePath(root, 'metrics', 'timings.json'), join(root, '.ka', 'state', 'metrics', 'timings.json'));
  assert.equal(await resolveProjectStorageOwnerRoot(root, 'promptStudio'), null);
  const canonicalRoot = await realpath(root);
  assert.equal(
    await resolveProjectStorageOwnerRoot(root, 'promptStudio', { create: true }),
    join(canonicalRoot, '.ka', 'state', 'prompt-studio')
  );
});

test('project storage owners reject traversal and non-directory ancestors', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-project-storage-'));
  context.after(() => rm(root, { recursive: true, force: true }));

  assert.throws(() => projectStoragePath(root, 'metrics', '..', 'escape.json'), TypeError);
  await writeFile(join(root, '.ka'), 'not a directory', 'utf8');
  await assert.rejects(
    resolveProjectStorageOwnerRoot(root, 'metrics', { create: true }),
    (error) => error instanceof ProjectStorageLayoutError && error.code === 'PROJECT_STORAGE_UNSAFE'
  );
  assert.equal(await readFile(join(root, '.ka'), 'utf8'), 'not a directory');
});
