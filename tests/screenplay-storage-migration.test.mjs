import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  migrateProjectScreenplayStorage,
  ScreenplayStorageMigrationError
} from '../src/server/project-storage/screenplay-migration.mjs';
import { resolveScreenplayCacheRoot } from '../engine/scripts/lib/screenplay-storage-layout.mjs';


const sourceManifest = Object.freeze([{
  name: 'source.txt',
  size: 12,
  sha256: 'a'.repeat(64)
}]);
const writeJson = (target, value) => writeFile(target, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
const exists = (target) => stat(target).then(() => true).catch((error) => {
  if (error?.code === 'ENOENT') return false;
  throw error;
});

const makeLegacyProject = async () => {
  const root = await mkdtemp(join(tmpdir(), 'ka-screenplay-migration-'));
  const cache = join(root, 'cache');
  await Promise.all([
    mkdir(join(cache, '累计记录'), { recursive: true }),
    mkdir(join(cache, '单集原文'), { recursive: true }),
    mkdir(join(cache, '单集分析'), { recursive: true }),
    mkdir(join(cache, '候选分析'), { recursive: true }),
    mkdir(join(cache, '图库'), { recursive: true }),
    mkdir(join(cache, '内置参考图'), { recursive: true })
  ]);
  await Promise.all([
    writeJson(join(cache, 'screenplay-manifest.json'), {
      protocolVersion: 1,
      layoutVersion: 1,
      owner: 'screenplay-pipeline',
      sourceManifest,
      createdAt: '2026-08-11T00:00:00.000Z',
      updatedAt: '2026-08-11T00:00:00.000Z'
    }),
    writeJson(join(cache, '阅读进度.json'), { sourceManifest, discoveredEpisodes: [1] }),
    writeJson(join(cache, '累计记录', '角色记录.json'), []),
    writeJson(join(cache, '候选分析', '第001集.json'), { episode: 1 }),
    writeJson(join(cache, '实体别名称呼账本.json'), { version: 1, claims: [] }),
    writeJson(join(cache, '出图队列.json'), { version: 4, items: [] }),
    writeJson(join(cache, '图库', 'index.json'), { version: 2 }),
    writeJson(join(cache, 'prompt-studio-batch-drafts.v1.json'), { version: 1 }),
    writeJson(join(cache, '阶段用时.json'), { version: 1 }),
    writeJson(join(cache, 'agent-chat-latest.v1.json'), { version: 1 })
  ]);
  return { root, cache };
};

test('screenplay storage migration atomically publishes only the declared owner entries', async (context) => {
  const project = await makeLegacyProject();
  context.after(() => rm(project.root, { recursive: true, force: true }));

  const result = await migrateProjectScreenplayStorage(project.root, {
    now: () => new Date('2026-08-11T01:02:03.000Z'),
    createToken: () => '11111111-1111-4111-8111-111111111111'
  });

  assert.deepEqual(result, {
    migrated: true,
    recovered: false,
    deferred: false,
    layoutVersion: 2
  });
  const target = join(project.cache, 'screenplay');
  assert.equal(await resolveScreenplayCacheRoot(project.root), await realpath(target));
  assert.equal(await exists(join(target, '阅读进度.json')), true);
  assert.equal(await exists(join(target, '累计记录', '角色记录.json')), true);
  assert.equal(await exists(join(target, '候选分析', '第001集.json')), true);
  assert.equal(await exists(join(target, '实体别名称呼账本.json')), true);
  assert.equal(await exists(join(target, '出图队列.json')), true);
  const manifest = JSON.parse(await readFile(join(target, 'screenplay-manifest.json'), 'utf8'));
  assert.equal(manifest.layoutVersion, 2);
  assert.equal(manifest.createdAt, '2026-08-11T00:00:00.000Z');
  assert.equal(manifest.updatedAt, '2026-08-11T01:02:03.000Z');

  for (const relative of [
    '图库/index.json',
    'prompt-studio-batch-drafts.v1.json',
    '阶段用时.json',
    'agent-chat-latest.v1.json'
  ]) assert.equal(await exists(join(project.cache, ...relative.split('/'))), true, relative);
  assert.equal(await exists(join(project.cache, '阅读进度.json')), false);
  assert.equal(await exists(join(project.cache, '候选分析')), false);
});

test('screenplay storage migration accepts a pre-created empty owner directory', async (context) => {
  const project = await makeLegacyProject();
  context.after(() => rm(project.root, { recursive: true, force: true }));
  await mkdir(join(project.cache, 'screenplay'));

  const result = await migrateProjectScreenplayStorage(project.root, {
    now: () => new Date('2026-08-11T00:00:00.000Z'),
    createToken: () => '12121212-1212-4212-8212-121212121212'
  });

  assert.equal(result.layoutVersion, 2);
  assert.equal(result.migrated, true);
  assert.equal(await exists(join(project.cache, 'screenplay', '阅读进度.json')), true);
  assert.equal(await exists(join(project.cache, '阅读进度.json')), false);
});

test('screenplay storage migration defers without moving data while execution state exists', async (context) => {
  const project = await makeLegacyProject();
  context.after(() => rm(project.root, { recursive: true, force: true }));
  await writeJson(join(project.cache, '.pipeline.lock'), { protocolVersion: 2 });

  const result = await migrateProjectScreenplayStorage(project.root);

  assert.equal(result.deferred, true);
  assert.equal(result.layoutVersion, 1);
  assert.equal(await exists(join(project.cache, '阅读进度.json')), true);
  assert.equal(await exists(join(project.cache, 'screenplay')), false);
  assert.equal(await exists(join(project.cache, '.screenplay-layout-migration.json')), false);
});

test('screenplay storage migration rolls back an invalid ownership manifest', async (context) => {
  const project = await makeLegacyProject();
  context.after(() => rm(project.root, { recursive: true, force: true }));
  await writeJson(join(project.cache, 'screenplay-manifest.json'), {
    protocolVersion: 1,
    layoutVersion: 1,
    owner: 'screenplay-pipeline',
    sourceManifest: [{ name: '../escape.txt', size: 1, sha256: 'a'.repeat(64) }],
    createdAt: '2026-08-11T00:00:00.000Z',
    updatedAt: '2026-08-11T00:00:00.000Z'
  });

  await assert.rejects(
    migrateProjectScreenplayStorage(project.root),
    (error) => error instanceof ScreenplayStorageMigrationError
      && error.code === 'MIGRATION_STATE_INVALID'
  );
  assert.equal(await exists(join(project.cache, 'screenplay')), false);
  assert.equal(await exists(join(project.cache, '阅读进度.json')), true);
  assert.equal(await exists(join(project.cache, '.screenplay-layout-migration.json')), false);
});

test('screenplay storage migration resumes a journaled partial move before resolvers reopen it', async (context) => {
  const project = await makeLegacyProject();
  context.after(() => rm(project.root, { recursive: true, force: true }));
  const stageName = '.screenplay-layout-v2-stage-22222222-2222-4222-8222-222222222222';
  const stage = join(project.cache, stageName);
  await mkdir(stage);
  await rename(join(project.cache, '阅读进度.json'), join(stage, '阅读进度.json'));
  await writeJson(join(project.cache, '.screenplay-layout-migration.json'), {
    version: 1,
    fromLayoutVersion: 1,
    toLayoutVersion: 2,
    stageName,
    entries: ['screenplay-manifest.json', '阅读进度.json', '累计记录', '出图队列.json'],
    startedAt: '2026-08-11T02:00:00.000Z'
  });
  await assert.rejects(resolveScreenplayCacheRoot(project.root), /迁移尚未完成/u);

  const result = await migrateProjectScreenplayStorage(project.root, {
    now: () => new Date('2026-08-11T02:03:00.000Z')
  });

  assert.equal(result.recovered, true);
  assert.equal(await exists(join(project.cache, '.screenplay-layout-migration.json')), false);
  assert.equal(await exists(join(project.cache, 'screenplay', '阅读进度.json')), true);
  assert.equal(
    await resolveScreenplayCacheRoot(project.root),
    await realpath(join(project.cache, 'screenplay'))
  );
});
