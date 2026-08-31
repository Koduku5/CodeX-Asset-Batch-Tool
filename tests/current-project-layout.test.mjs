import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, realpath, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  currentScreenplayStoragePaths,
  PROJECT_STORAGE_LAYOUT_MARKER_OWNER,
  PROJECT_STORAGE_LAYOUT_VERSION
} from '../engine/scripts/lib/project-storage-layout.mjs';
import {
  CURRENT_PROJECT_LAYOUT_DIRECTORIES,
  assertCurrentProjectLayoutV4,
  ensureCurrentProjectLayoutV4,
  inspectCurrentProjectLayoutV4
} from '../src/server/project-storage/current-project-layout.mjs';

const makeRoot = async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-current-layout-v4-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  return root;
};

test('new projects publish only the current v4 layout and required directories', async (context) => {
  const root = await makeRoot(context);

  assert.equal((await inspectCurrentProjectLayoutV4(root)).state, 'legacy');
  assert.deepEqual(await ensureCurrentProjectLayoutV4(root), {
    migrated: false,
    recovered: false,
    deferred: false,
    layoutVersion: PROJECT_STORAGE_LAYOUT_VERSION
  });
  assert.equal(PROJECT_STORAGE_LAYOUT_VERSION, 4);
  assert.deepEqual(JSON.parse(await readFile(join(root, 'cache', '.layout.json'), 'utf8')), {
    version: 4,
    owner: PROJECT_STORAGE_LAYOUT_MARKER_OWNER
  });
  const screenplayRoot = join(root, 'cache', 'screenplay');
  for (const segments of CURRENT_PROJECT_LAYOUT_DIRECTORIES) {
    assert.equal((await lstat(join(screenplayRoot, ...segments))).isDirectory(), true);
  }
  for (const availableUpstreamDirectory of ['元数据', '单集原文']) {
    assert.equal((await lstat(join(screenplayRoot, availableUpstreamDirectory))).isDirectory(), true);
  }
  for (const unavailableUpstreamDirectory of ['单集正式结果', '世界观', '视觉规格']) {
    assert.equal(
      await lstat(join(screenplayRoot, unavailableUpstreamDirectory)).catch(() => null),
      null
    );
  }
  const storage = currentScreenplayStoragePaths(screenplayRoot);
  assert.equal(storage.formalAssets, join(screenplayRoot, '正式资产.json'));
  assert.equal(Object.hasOwn(storage, 'formalAssetCatalog'), false);
  assert.equal(Object.hasOwn(storage, 'externalAssetPublicationJournal'), false);
  assert.equal(await lstat(join(screenplayRoot, '正式资产目录')).catch(() => null), null);
  assert.equal((await inspectCurrentProjectLayoutV4(root)).state, 'current');
  await assertCurrentProjectLayoutV4(root);
});

test('parallel first initialization is idempotent for every caller', async (context) => {
  const root = await makeRoot(context);
  const results = await Promise.all(
    Array.from({ length: 8 }, () => ensureCurrentProjectLayoutV4(root))
  );

  assert.equal(results.length, 8);
  assert.equal(results.every((result) => result.layoutVersion === 4), true);
  assert.equal((await inspectCurrentProjectLayoutV4(root)).state, 'current');
  assert.equal((await readdir(join(root, 'cache'))).filter((name) => name === '.layout.json').length, 1);
});

test('legacy and unmarked projects fail closed without moving or deleting data', async (context) => {
  const root = await makeRoot(context);
  const sentinel = join(root, 'cache', 'screenplay', 'legacy-sentinel.json');
  await mkdir(join(root, 'cache', 'screenplay'), { recursive: true });
  await writeFile(sentinel, '{"keep":true}\n', 'utf8');

  await assert.rejects(
    ensureCurrentProjectLayoutV4(root),
    (error) => error?.code === 'LEGACY_PROJECT_UNSUPPORTED'
  );
  await assert.rejects(
    assertCurrentProjectLayoutV4(root),
    (error) => error?.code === 'LEGACY_PROJECT_UNSUPPORTED'
  );
  assert.equal(await readFile(sentinel, 'utf8'), '{"keep":true}\n');
  assert.equal((await readdir(join(root, 'cache'))).includes('.layout.json'), false);
});

test('layout versions 1 through 3 are reported unsupported and never upgraded', async (context) => {
  for (const version of [1, 2, 3]) {
    const root = await makeRoot(context);
    const marker = join(root, 'cache', '.layout.json');
    await mkdir(join(root, 'cache'), { recursive: true });
    await writeFile(marker, `${JSON.stringify({
      version,
      owner: PROJECT_STORAGE_LAYOUT_MARKER_OWNER
    })}\n`, 'utf8');

    assert.deepEqual(await inspectCurrentProjectLayoutV4(root), {
      state: 'legacy',
      version,
      projectRoot: await realpath(root)
    });
    await assert.rejects(
      assertCurrentProjectLayoutV4(root),
      (error) => error?.code === 'LEGACY_PROJECT_UNSUPPORTED'
    );
    assert.equal(JSON.parse(await readFile(marker, 'utf8')).version, version);
  }
});

test('a malformed marker is treated as unsupported legacy data, not repaired', async (context) => {
  const root = await makeRoot(context);
  const marker = join(root, 'cache', '.layout.json');
  await mkdir(join(root, 'cache'), { recursive: true });
  await writeFile(marker, '{not-json}\n', 'utf8');

  assert.deepEqual(await inspectCurrentProjectLayoutV4(root), {
    state: 'legacy',
    version: null,
    projectRoot: await realpath(root)
  });
  await assert.rejects(
    ensureCurrentProjectLayoutV4(root),
    (error) => error?.code === 'LEGACY_PROJECT_UNSUPPORTED'
  );
  assert.equal(await readFile(marker, 'utf8'), '{not-json}\n');
});
