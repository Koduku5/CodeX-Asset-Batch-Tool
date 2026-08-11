import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { canonicalSha256, sha256 } from '../engine/scripts/lib/pipeline_runtime.mjs';

const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const queueBuilder = path.join(root, 'engine', 'scripts', 'pipeline', 'build_image_queue.mjs');
const queueClaimer = path.join(root, 'engine', 'scripts', 'pipeline', 'get_next_image_job.mjs');
const imageAssets = path.join(root, 'engine', 'assets', '图片生成');
const validationInputManifest = path.join(root, 'engine', 'scripts', 'lib', 'asset_validation_inputs.json');
const sheets = ['角色', '生物', '群演', '场景', '道具'];

const writeJson = (target, value) => writeFile(target, `${JSON.stringify(value, null, 2)}\n`, 'utf8');

const writeValidationReceipt = async (project) => {
  const manifest = JSON.parse(await readFile(validationInputManifest, 'utf8'));
  const relativePaths = [
    ...manifest.fixedScreenplayRelativePaths.map((relativePath) => `cache/screenplay/${relativePath}`),
    '剧本/source.txt'
  ]
    .sort((left, right) => left.localeCompare(right, 'zh-CN'));
  const files = await Promise.all(relativePaths.map(async (relativePath) => ({
    path: relativePath,
    sha256: sha256(await readFile(path.join(project, ...relativePath.split('/'))))
  })));
  const receipt = {
    version: 1,
    validatorProtocolVersion: 6,
    snapshotFingerprint: canonicalSha256({ files }),
    files,
    validatedAt: '2026-08-09T00:00:00Z'
  };
  await writeJson(path.join(project, 'cache', 'screenplay', '.validation_receipt.json'), receipt);
  return receipt;
};

test('image queue reads cumulative JSON directly and sorts by first requirement without Excel', async () => {
  const project = await mkdtemp(path.join(os.tmpdir(), 'ka-json-queue-'));
  try {
    const cache = path.join(project, 'cache', 'screenplay');
    const records = path.join(cache, '累计记录');
    const assets = path.join(project, 'assets', '图片生成');
    await Promise.all([
      mkdir(records, { recursive: true }),
      mkdir(assets, { recursive: true }),
      mkdir(path.join(project, '输出'), { recursive: true }),
      mkdir(path.join(project, '剧本'), { recursive: true }),
      mkdir(path.join(project, 'scripts', 'lib'), { recursive: true })
    ]);
    await Promise.all([
      copyFile(path.join(imageAssets, '出图路由.json'), path.join(assets, '出图路由.json')),
      copyFile(path.join(imageAssets, '内置imagegen字段.json'), path.join(assets, '内置imagegen字段.json')),
      copyFile(validationInputManifest, path.join(project, 'scripts', 'lib', 'asset_validation_inputs.json')),
      writeJson(path.join(cache, 'screenplay-manifest.json'), {
        protocolVersion: 1,
        owner: 'screenplay-pipeline',
        layoutVersion: 2,
        sourceManifest: [{ name: 'source.txt', size: 1, sha256: 'a'.repeat(64) }],
        createdAt: '2026-08-11T00:00:00.000Z',
        updatedAt: '2026-08-11T00:00:00.000Z'
      }),
      writeFile(path.join(project, '剧本', 'source.txt'), '第1集\n测试剧本', 'utf8'),
      writeJson(path.join(cache, '阅读进度.json'), { discoveredEpisodes: [] }),
      writeJson(path.join(cache, '待确认记录.json'), []),
      writeJson(path.join(cache, '世界观分页进度.json'), { complete: true }),
      writeJson(path.join(cache, '世界观总览.json'), { content: '测试总览' }),
      writeJson(path.join(cache, '视觉规格回填进度.json'), { complete: true }),
      writeJson(path.join(records, '世界观记录.json'), []),
      writeJson(path.join(records, '角色记录.json'), [
        {
          assetId: 'CHAR-002-EP2', assetName: '后出现角色', productionNotes: '第二集角色制作说明',
          firstRequiredEpisode: 2, firstRequiredOrder: 1
        },
        {
          assetId: 'CHAR-001-EP1', assetName: '先出现角色', productionNotes: '第一集角色制作说明',
          firstRequiredEpisode: 1, firstRequiredOrder: 1
        }
      ]),
      writeJson(path.join(records, '生物记录.json'), [
        {
          assetId: 'CREATURE-001-EP1', assetName: '首只生物', productionNotes: '第一集生物制作说明',
          firstRequiredEpisode: 1, firstRequiredOrder: 1
        }
      ]),
      writeJson(path.join(records, '群演记录.json'), []),
      writeJson(path.join(records, '场景记录.json'), []),
      writeJson(path.join(records, '道具记录.json'), [])
    ]);
    const validationReceipt = await writeValidationReceipt(project);

    const templates = Object.fromEntries(sheets.map((sheet) => [sheet, `${sheet}固定模板`]));
    const queueEnvironment = {
      ...process.env,
      KA_API_PROMPT_TEMPLATES_B64: Buffer.from(JSON.stringify(templates), 'utf8').toString('base64')
    };
    await run(process.execPath, [queueBuilder, project, '--api-prompts-env'], {
      env: queueEnvironment,
      windowsHide: true
    });

    const queue = JSON.parse(await readFile(path.join(cache, '出图队列.json'), 'utf8'));
    assert.deepEqual(queue.items.map((item) => item.key), [
      '角色:CHAR-001-EP1',
      '角色:CHAR-002-EP2',
      '生物:CREATURE-001-EP1'
    ]);
    assert.equal(queue.items[0].productionNotes, '第一集角色制作说明');
    assert.equal(queue.items[0].prompt, '角色固定模板\n\n第一集角色制作说明');
    assert.equal(queue.version, 4);
    assert.equal(Object.hasOwn(queue, 'sourceWorkbook'), false);
    assert.equal(Object.hasOwn(queue, 'sourceWorkbookFingerprint'), false);
    assert.equal(queue.apiPromptBatch.version, 2);
    assert.equal(queue.validationReceipt.snapshotFingerprint, validationReceipt.snapshotFingerprint);
    assert.equal(Object.hasOwn(queue.apiPromptBatch, 'sourceWorkbookFingerprint'), false);

    await writeJson(path.join(records, '角色记录.json'), []);
    await assert.rejects(
      run(process.execPath, [queueBuilder, project, '--api-prompts-env'], {
        env: queueEnvironment,
        windowsHide: true
      }),
      /资产校验输入已变化/u
    );

    await Promise.all(sheets.map((sheet) => writeJson(path.join(records, `${sheet}记录.json`), [])));
    await writeValidationReceipt(project);
    await run(process.execPath, [queueBuilder, project, '--api-prompts-env'], {
      env: queueEnvironment,
      windowsHide: true
    });
    const emptyQueue = JSON.parse(await readFile(path.join(cache, '出图队列.json'), 'utf8'));
    assert.deepEqual(emptyQueue.emptyDelivery, {
      version: 1,
      reason: 'no_validated_assets',
      assetCount: 0
    });
    const claimed = await run(process.execPath, [queueClaimer, project], { windowsHide: true });
    const emptyClaim = JSON.parse(claimed.stdout);
    assert.equal(emptyClaim.done, true);
    assert.equal(emptyClaim.total, 0);
    assert.equal(emptyClaim.emptyDelivery.reason, 'no_validated_assets');
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});
