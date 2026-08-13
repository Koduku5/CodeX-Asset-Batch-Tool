import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  ScreenplayStorageLayoutError,
  resolveScreenplayCacheRoot,
  screenplayCacheLayoutVersion
} from '../engine/scripts/lib/screenplay-storage-layout.mjs';

const manifest = (layoutVersion) => ({
  protocolVersion: 1,
  layoutVersion,
  owner: 'screenplay-pipeline',
  sourceManifest: [{ name: 'source.txt', size: 1, sha256: 'a'.repeat(64) }],
  createdAt: '2026-08-11T00:00:00.000Z',
  updatedAt: '2026-08-11T00:00:00.000Z'
});

test('screenplay storage resolver defaults to v2 and can explicitly select empty v1', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-screenplay-layout-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'cache'));
  const canonicalRoot = await realpath(root);
  assert.equal(await resolveScreenplayCacheRoot(root), join(canonicalRoot, 'cache', 'screenplay'));
  assert.equal(await resolveScreenplayCacheRoot(root, { defaultLayoutVersion: 1 }), join(canonicalRoot, 'cache'));
  assert.equal(screenplayCacheLayoutVersion(canonicalRoot, join(canonicalRoot, 'cache')), 1);
  assert.equal(screenplayCacheLayoutVersion(canonicalRoot, join(canonicalRoot, 'cache', 'screenplay')), 2);
});

test('a transaction guard preserves the legacy layout needed for recovery', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-screenplay-layout-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const legacy = join(root, 'cache');
  await mkdir(legacy);
  await writeFile(join(legacy, '.pipeline.transaction.lock'), '{}', 'utf8');

  assert.equal(await resolveScreenplayCacheRoot(root), await realpath(legacy));
});

test('screenplay storage resolver follows one manifest and rejects two owners', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-screenplay-layout-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const legacy = join(root, 'cache');
  const current = join(legacy, 'screenplay');
  const canonicalRoot = await realpath(root);
  await mkdir(current, { recursive: true });
  await writeFile(join(current, 'screenplay-manifest.json'), JSON.stringify(manifest(2)), 'utf8');
  assert.equal(await resolveScreenplayCacheRoot(root), join(canonicalRoot, 'cache', 'screenplay'));
  await writeFile(join(legacy, '阅读进度.json'), '{}', 'utf8');
  assert.equal(await resolveScreenplayCacheRoot(root), join(canonicalRoot, 'cache', 'screenplay'));
  await writeFile(join(legacy, 'screenplay-manifest.json'), JSON.stringify(manifest(1)), 'utf8');
  await assert.rejects(resolveScreenplayCacheRoot(root), ScreenplayStorageLayoutError);
});

test('screenplay storage resolver rejects a manifest that only claims ownership', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-screenplay-layout-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const current = join(root, 'cache', 'screenplay');
  await mkdir(current, { recursive: true });
  await writeFile(join(current, 'screenplay-manifest.json'), JSON.stringify({
    owner: 'screenplay-pipeline', layoutVersion: 2
  }), 'utf8');
  await assert.rejects(resolveScreenplayCacheRoot(root), ScreenplayStorageLayoutError);
});
