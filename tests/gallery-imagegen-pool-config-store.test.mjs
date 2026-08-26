import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { readImagegenPoolConfig } from '../engine/scripts/lib/imagegen-pool-config.mjs';
import { getImageRevisionPaths } from '../engine/scripts/lib/image-revision/paths.mjs';
import { createGalleryImagegenPoolConfigStore } from '../src/server/gallery-imagegen-pool-config-store.mjs';

test('gallery ImageGen pool configuration persists per project and preserves the configured maximum', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-gallery-pool-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createGalleryImagegenPoolConfigStore({
    resolveProjectRoot: async () => root,
    defaultConcurrency: 3
  });

  assert.deepEqual(await store.get({ projectId: 'project-a' }), {
    version: 1, configured: 3, effective: 3
  });
  assert.deepEqual(await store.update({ projectId: 'project-a', concurrency: 4 }), {
    version: 1, configured: 4, effective: 4
  });
  const stored = await readImagegenPoolConfig(getImageRevisionPaths(root).poolConfigPath, 3);
  assert.equal(stored.configuredConcurrency, 4);
  assert.equal(await store.getConfiguredConcurrency({ projectId: 'project-a' }), 4);
  await assert.rejects(store.update({ projectId: 'project-a', concurrency: 5 }), {
    code: 'INVALID_GALLERY_CONCURRENCY'
  });
});

test('gallery pool configuration prepares the project layout before resolving its storage paths', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-gallery-pool-layout-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const events = [];
  const store = createGalleryImagegenPoolConfigStore({
    resolveProjectRoot: async () => root,
    defaultConcurrency: 3,
    migrateProjectLayout: async () => {
      events.push('migrate');
      return { deferred: false };
    }
  });

  await store.get({ projectId: 'project-a' });
  assert.deepEqual(events, ['migrate']);
});

test('gallery pool configuration rejects deferred layout migration before touching revision storage', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-gallery-pool-deferred-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createGalleryImagegenPoolConfigStore({
    resolveProjectRoot: async () => root,
    migrateProjectLayout: async () => ({ deferred: true })
  });

  await assert.rejects(store.get({ projectId: 'project-a' }), {
    code: 'GALLERY_POOL_CONFIG_BUSY',
    status: 409
  });
});
