import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { createCurrentFormalAssetsDocument } from '../engine/scripts/lib/formal-assets-contract.mjs';

const run = promisify(execFile);
const repoRoot = resolve(import.meta.dirname, '..');
const builder = join(repoRoot, 'engine', 'scripts', 'pipeline', 'build_image_queue.mjs');
const imageAssets = join(repoRoot, 'engine', 'assets', '图片生成');
const writeJson = (target, value) => writeFile(target, `${JSON.stringify(value, null, 2)}\n`, 'utf8');

test('new API queue uses current formal assets over a legacy temporary workbook queue', async (context) => {
  const project = await mkdtemp(join(tmpdir(), 'ka-selected-asset-table-builder-'));
  context.after(() => rm(project, { recursive: true, force: true }));
  const cache = join(project, 'cache', 'screenplay');
  const assets = join(project, 'assets', '图片生成');
  const sourcePath = join(project, 'one-time-source.json');
  await Promise.all([
    mkdir(cache, { recursive: true }),
    mkdir(assets, { recursive: true }),
    mkdir(join(project, '输出'), { recursive: true }),
    mkdir(join(project, '剧本'), { recursive: true })
  ]);
  await Promise.all([
    copyFile(join(imageAssets, '出图路由.json'), join(assets, '出图路由.json')),
    copyFile(join(imageAssets, '内置imagegen字段.json'), join(assets, '内置imagegen字段.json')),
    writeJson(join(cache, 'screenplay-manifest.json'), {
      protocolVersion: 1,
      owner: 'screenplay-pipeline',
      layoutVersion: 2,
      sourceManifest: [{ name: 'source.txt', size: 1, sha256: 'a'.repeat(64) }],
      createdAt: '2026-09-01T00:00:00.000Z',
      updatedAt: '2026-09-01T00:00:00.000Z'
    }),
    writeFile(join(project, '剧本', 'source.txt'), 'x', 'utf8'),
    writeJson(sourcePath, {
      version: 1,
      binding: {
        version: 1,
        source: 'selected-asset-workbook',
        filename: '本次出图资产.xlsx',
        sha256: 'c'.repeat(64),
        importedAt: '2026-09-01T03:04:05.000Z',
        assetCount: 1
      },
      document: createCurrentFormalAssetsDocument([{
        assetId: 'CHAR-001-EP1', category: 'characters', assetName: '林舟',
        scriptSetting: '青年侦探', appearanceCount: 2, sourceOrder: 1,
        productionNotes: '雨夜，半身像，冷色侧光'
      }])
    })
  ]);

  await assert.rejects(run(process.execPath, [builder, project, '--asset-table-source-env'], {
    env: { ...process.env, KA_ASSET_TABLE_QUEUE_SOURCE_PATH: sourcePath }, windowsHide: true
  }), (error) => {
    assert.match(error.stderr, /已取消临时资产表直建队列/u);
    return true;
  });
  const queuePath = join(cache, '出图队列.json');
  await assert.rejects(access(queuePath), { code: 'ENOENT' });
  const legacySource = JSON.parse(await readFile(sourcePath, 'utf8'));
  const legacyQueue = {
    version: 4,
    eligibilityFingerprint: `asset-table:${'c'.repeat(64)}`,
    assetTableSource: legacySource.binding,
    items: [{ key: '角色:CHAR-001-EP1', sheetName: '角色', rowNumber: 2,
      assetId: 'CHAR-001-EP1', assetName: '林舟', productionNotes: '旧临时表描述' }]
  };
  await writeJson(queuePath, legacyQueue);
  await writeJson(join(cache, '正式资产.json'), createCurrentFormalAssetsDocument([{
    assetId: 'CHAR-002-EP1', category: 'characters', assetName: '小明（校服）',
    scriptSetting: '当前核对内容', appearanceCount: 2, sourceOrder: 1,
    productionNotes: '人工核对后的白色校服'
  }]));
  await rm(sourcePath);
  const templates = Object.fromEntries(['角色', '生物', '群演', '场景', '道具']
    .map((sheet) => [sheet, `${sheet}模板`]));
  await run(process.execPath, [builder, project, '--api-prompts-env'], {
    env: {
      ...process.env,
      KA_API_PROMPT_TEMPLATES_B64: Buffer.from(JSON.stringify(templates)).toString('base64')
    },
    windowsHide: true
  });
  const rebuilt = JSON.parse(await readFile(queuePath, 'utf8'));
  assert.match(rebuilt.eligibilityFingerprint, /^formal:/u);
  assert.equal(rebuilt.assetTableSource, undefined);
  assert.deepEqual(rebuilt.items.map(({ assetId }) => assetId), ['CHAR-002-EP1']);
  assert.equal(rebuilt.items[0].prompt, '角色模板\n\n人工核对后的白色校服');
});
