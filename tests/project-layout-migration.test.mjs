import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  currentScreenplayStoragePaths,
  projectStoragePaths,
  screenplayStoragePaths
} from '../engine/scripts/lib/project-storage-layout.mjs';
import {
  migrateProjectStorageLayout,
  ProjectLayoutMigrationError
} from '../src/server/project-storage/project-layout-migration.mjs';


const writeJson = (target, value) => writeFile(
  target,
  `${JSON.stringify(value, null, 2)}\n`,
  'utf8'
);
const exists = (target) => stat(target).then(() => true).catch((error) => {
  if (error?.code === 'ENOENT') return false;
  throw error;
});

const makeLayoutV2Project = async () => {
  const root = await mkdtemp(join(tmpdir(), 'ka-project-layout-v3-'));
  const cache = join(root, 'cache');
  const screenplay = join(cache, 'screenplay');
  await Promise.all([
    mkdir(join(screenplay, '单集原文'), { recursive: true }),
    mkdir(join(screenplay, '单集结构'), { recursive: true }),
    mkdir(join(screenplay, '单集分析'), { recursive: true }),
    mkdir(join(screenplay, '候选分析'), { recursive: true }),
    mkdir(join(screenplay, '累计记录'), { recursive: true }),
    mkdir(join(screenplay, '身份消解', '账本'), { recursive: true }),
    mkdir(join(screenplay, '批量重绘'), { recursive: true }),
    mkdir(join(screenplay, '内置出图'), { recursive: true }),
    mkdir(join(cache, '图库', 'receipts'), { recursive: true }),
    mkdir(join(cache, '图片返修'), { recursive: true })
  ]);
  await Promise.all([
    writeJson(join(screenplay, 'screenplay-manifest.json'), { layoutVersion: 2 }),
    writeJson(join(screenplay, '阅读进度.json'), { discoveredEpisodes: [1] }),
    writeJson(join(screenplay, '单集原文', '第001集.json'), { episode: 1, scenes: [] }),
    writeJson(join(screenplay, '单集结构', '第001集.json'), { episode: 1, sceneIds: [] }),
    writeJson(join(screenplay, '单集分析', '第001集.json'), { episode: 1, assets: {} }),
    writeJson(join(screenplay, '候选分析', '第001集.json'), { episode: 1, candidates: {} }),
    writeJson(join(screenplay, '累计记录', '角色记录.json'), []),
    writeJson(join(screenplay, '身份消解', '账本', '角色出场.json'), { version: 1 }),
    writeJson(join(screenplay, '资产编号沿革.json'), { version: 1 }),
    writeJson(join(screenplay, '待确认记录.json'), []),
    writeJson(join(screenplay, '角色出场统计.json'), { version: 1 }),
    writeJson(join(screenplay, '实体别名称呼账本.json'), { version: 1, claims: [] }),
    writeJson(join(screenplay, '世界观总览.json'), { version: 1 }),
    writeJson(join(screenplay, '世界观分页进度.json'), { version: 1 }),
    writeJson(join(screenplay, '视觉规格回填进度.json'), { version: 1 }),
    writeJson(join(screenplay, '出图队列.json'), { version: 4, items: [] }),
    writeJson(join(screenplay, '出图进度.json'), { version: 3, items: {} }),
    writeJson(join(screenplay, '外部资产注册.json'), { version: 1, sentinel: 'registration' }),
    writeJson(join(screenplay, '内置提示词预设.json'), { version: 1 }),
    writeJson(join(screenplay, '提示词分支匹配.json'), { version: 1 }),
    writeJson(join(screenplay, '.validation_receipt.json'), { version: 1 }),
    writeJson(join(screenplay, '资产表范围.json'), { version: 1 }),
    writeJson(join(cache, '图库', 'receipts', 'image.json'), { imageId: 'image' }),
    writeJson(join(cache, '图片返修', '队列.json'), { version: 1 }),
    writeJson(join(cache, '阶段用时.json'), { version: 1 }),
    writeJson(join(cache, 'prompt-studio-batch-drafts.v1.json'), { version: 1 }),
    writeJson(join(cache, '提示词参考图索引.json'), { version: 1, entries: [] })
  ]);
  return { root, cache, screenplay };
};

test('detached legacy migrator targets the current layout while production loads remain gated', async (context) => {
  const project = await makeLayoutV2Project();
  context.after(() => rm(project.root, { recursive: true, force: true }));

  const result = await migrateProjectStorageLayout(project.root, {
    now: () => new Date('2026-08-16T01:02:03.000Z'),
    createToken: () => '11111111-1111-4111-8111-111111111111'
  });

  assert.deepEqual(result, {
    migrated: true,
    recovered: false,
    deferred: false,
    layoutVersion: 4
  });
  assert.deepEqual(JSON.parse(await readFile(join(project.cache, '.layout.json'), 'utf8')), {
    version: 4,
    owner: 'ka-project-storage'
  });

  const paths = currentScreenplayStoragePaths(project.screenplay);
  assert.equal(await exists(paths.manifest), true);
  assert.equal(await exists(paths.readingProgress), true);
  assert.equal(await exists(join(paths.episodeOriginals, '第001集.json')), true);
  assert.equal(await exists(join(paths.episodeResults, '第001集.json')), true);
  assert.equal(await exists(join(paths.coreference, '候选', '第001集.json')), true);
  assert.equal(await exists(join(paths.coreference, '账本', '别名称呼.json')), true);
  assert.equal(await exists(join(paths.cumulativeRecords, '角色记录.json')), true);
  assert.equal(await exists(paths.assetIdHistory), true);
  assert.equal(await exists(paths.pendingRecords), true);
  assert.equal(await exists(paths.appearanceStatistics), true);
  assert.equal(await exists(paths.worldOverview), true);
  assert.equal(await exists(paths.worldPaginationProgress), true);
  assert.equal(await exists(paths.visualSpecProgress), true);
  assert.equal(await exists(paths.imageQueue), true);
  assert.equal(await exists(paths.imageProgress), true);
  assert.deepEqual(JSON.parse(await readFile(paths.externalAssetRegistration, 'utf8')), {
    version: 1,
    sentinel: 'registration'
  });
  assert.equal(await exists(paths.builtinPromptPreset), true);
  assert.equal(await exists(paths.promptBranchMatches), true);
  assert.equal(await exists(paths.validationReceipt), true);
  assert.equal(await exists(paths.workbookScope), true);
  assert.equal(await exists(join(project.screenplay, '单集结构')), false);
  assert.equal(await exists(join(project.screenplay, '单集分析')), false);
  assert.equal(await exists(join(project.screenplay, '候选分析')), false);
  assert.equal(await exists(join(project.screenplay, '实体别名称呼账本.json')), false);
  assert.equal(await exists(join(project.root, '.ka', 'state', 'gallery', 'receipts', 'image.json')), true);
  assert.equal(await exists(join(project.root, '.ka', 'state', 'image-revisions', '队列.json')), true);
  const projectPaths = projectStoragePaths(project.root);
  assert.equal(await exists(projectPaths.stageTimings), true);
  assert.equal(await exists(projectPaths.promptStudioDrafts), true);
  assert.equal(await exists(projectPaths.builtinReferenceIndex), true);
  assert.equal(await exists(join(project.cache, '图库')), false);
  assert.equal(await exists(join(project.cache, '图片返修')), false);
  for (const name of [
    '阶段用时.json', 'prompt-studio-batch-drafts.v1.json',
    '提示词参考图索引.json'
  ]) assert.equal(await exists(join(project.cache, name)), false, name);
  assert.deepEqual(screenplayStoragePaths(project.screenplay), paths);

  const second = await migrateProjectStorageLayout(project.root);
  assert.deepEqual(second, {
    migrated: false,
    recovered: false,
    deferred: false,
    layoutVersion: 4
  });
});

test('project layout v3 defers without moving files while legacy execution state exists', async (context) => {
  const project = await makeLayoutV2Project();
  context.after(() => rm(project.root, { recursive: true, force: true }));
  await writeJson(join(project.screenplay, '.pipeline.lock'), { protocolVersion: 2 });

  const result = await migrateProjectStorageLayout(project.root);

  assert.deepEqual(result, {
    migrated: false,
    recovered: false,
    deferred: true,
    layoutVersion: 2,
    reason: 'active-or-recoverable-state'
  });
  assert.equal(await exists(join(project.screenplay, '阅读进度.json')), true);
  assert.equal(await exists(join(project.screenplay, '元数据', '阅读进度.json')), false);
  assert.equal(await exists(join(project.cache, '.layout.json')), false);
});

test('parallel first reads share one project layout migration', async (context) => {
  const project = await makeLayoutV2Project();
  context.after(() => rm(project.root, { recursive: true, force: true }));

  const results = await Promise.all(Array.from(
    { length: 8 },
    () => migrateProjectStorageLayout(project.root)
  ));

  assert.equal(results.length, 8);
  assert.ok(results.every((result) => result.layoutVersion === 4 && result.deferred === false));
  assert.equal(await exists(join(project.cache, '.layout.json')), true);
  assert.equal(await exists(join(project.cache, '.project-layout-v3-migration.json')), false);
  assert.equal((await readdir(project.cache)).some((name) => name.startsWith('.project-layout-v3-stage-')), false);
});

test('project layout v3 rejects mixed old and new targets without publishing a marker', async (context) => {
  const project = await makeLayoutV2Project();
  context.after(() => rm(project.root, { recursive: true, force: true }));
  await mkdir(join(project.screenplay, '元数据'), { recursive: true });
  await writeJson(join(project.screenplay, '元数据', '阅读进度.json'), { discoveredEpisodes: [99] });

  await assert.rejects(
    migrateProjectStorageLayout(project.root),
    (error) => error instanceof ProjectLayoutMigrationError
      && error.code === 'PROJECT_LAYOUT_TARGET_CONFLICT'
  );
  assert.equal(await exists(join(project.cache, '.layout.json')), false);
  assert.equal(await exists(join(project.screenplay, '阅读进度.json')), true);
});
