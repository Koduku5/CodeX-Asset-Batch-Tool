import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { canonicalSha256 } from '../engine/scripts/lib/pipeline_runtime.mjs';
import {
  normalizeExternalRegistrationToFormalAssets
} from '../engine/scripts/lib/formal-assets-contract.mjs';
import {
  parseExternalAssetWorkbook
} from '../engine/scripts/lib/workbook/external-asset-registration.mjs';
import { createCurrentFormalAssetsDocument } from '../engine/scripts/lib/formal-assets-contract.mjs';
import { buildCurrentFormalWorkbook } from '../engine/scripts/lib/workbook/current-formal-workbook.mjs';

const repoRoot = path.resolve('.');
const buildImageQueueScript = path.join(
  repoRoot, 'engine', 'scripts', 'pipeline', 'build_image_queue.mjs'
);
const timestamp = '2026-08-16T00:00:00.000Z';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const writeJson = (target, value) => writeFile(
  target, `${JSON.stringify(value, null, 2)}\n`, 'utf8'
);

const runNodeScript = (script, projectRoot, extraArgs = []) => new Promise((resolvePromise, rejectPromise) => {
  const child = spawn(process.execPath, [script, projectRoot, ...extraArgs], {
    cwd: repoRoot,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.once('error', rejectPromise);
  child.once('close', (exitCode) => {
    if (exitCode === 0) resolvePromise(stdout);
    else rejectPromise(new Error(`${path.basename(script)} exited ${exitCode}: ${stderr || stdout}`));
  });
});

const makeFormalAsset = ({ assetId, assetName, productionNotes, episode, order }) => ({
  category: 'characters', appearanceCount: 1, sourceOrder: order,
  assetId,
  assetName,
  productionNotes,
  scriptSetting: `${assetName}在第${episode}集投入实际制作。`
});

test('same entity visual forms survive workbook, registration, and queue roundtrip', async (context) => {
  const projectRoot = await mkdtemp(path.join(tmpdir(), 'ka-workbook-entity-roundtrip-'));
  context.after(() => rm(projectRoot, { recursive: true, force: true }));

  const cacheRoot = path.join(projectRoot, 'cache', 'screenplay');
  const imageConfigRoot = path.join(projectRoot, 'assets', '图片生成');
  await mkdir(imageConfigRoot, { recursive: true });
  await mkdir(path.join(cacheRoot, '世界观'), { recursive: true });

  await Promise.all([
    copyFile(
      path.join(repoRoot, 'engine', 'assets', '图片生成', '出图路由.json'),
      path.join(imageConfigRoot, '出图路由.json')
    ),
    copyFile(
      path.join(repoRoot, 'engine', 'assets', '图片生成', '内置imagegen字段.json'),
      path.join(imageConfigRoot, '内置imagegen字段.json')
    )
  ]);

  const assets = [
    makeFormalAsset({
      assetId: 'CHAR-001-EP1',
      assetName: '林舟（常服）',
      productionNotes: '黑色短发青年，穿深灰常服与轻便外套。',
      episode: 1,
      order: 1
    }),
    makeFormalAsset({
      assetId: 'CHAR-002-EP8',
      assetName: '林舟（雨夜侦察服）',
      productionNotes: '同一人物，额角受伤，换穿深色防水侦察外套并携带低亮度照明。',
      episode: 8,
      order: 2
    })
  ];
  await writeJson(path.join(cacheRoot, '正式资产.json'), createCurrentFormalAssetsDocument(assets));
  await writeJson(path.join(cacheRoot, '世界观', '总览.json'), { genre: '都市悬疑', content: '城市多雨。' });
  await buildCurrentFormalWorkbook({ projectRoot });
  const workbookPath = path.join(projectRoot, '输出', '剧本资产制表.xlsx');
  const registration = await parseExternalAssetWorkbook({
    filePath: workbookPath,
    filename: '剧本资产制表.xlsx',
    registeredAt: timestamp
  });

  assert.equal(registration.assetCount, 2);
  assert.deepEqual(
    registration.assets.角色.map(({ assetId, assetName, productionNotes, rowNumber }) => ({
      assetId, assetName, productionNotes, rowNumber
    })),
    assets.map(({ assetId, assetName, productionNotes }, index) => ({
      assetId, assetName, productionNotes, rowNumber: index + 2
    }))
  );
  assert.equal(registration.assets.角色.some((asset) => Object.hasOwn(asset, 'entityId')), false);

  const formalAssetsPath = path.join(cacheRoot, '正式资产.json');
  await writeJson(
    formalAssetsPath,
    normalizeExternalRegistrationToFormalAssets(registration)
  );

  // Excel is only an import source. Once it has been normalized into the
  // current formal JSON, queue building must not select or parse it again.
  await rm(workbookPath);
  await runNodeScript(buildImageQueueScript, projectRoot);
  const queue = JSON.parse(await readFile(path.join(cacheRoot, '出图队列.json'), 'utf8'));
  assert.equal(queue.registrationPendingBuild, undefined);
  assert.equal(Object.hasOwn(queue, 'assetRegistration'), false);
  assert.equal(
    queue.eligibilityFingerprint,
    `formal:${sha256(await readFile(formalAssetsPath))}`
  );
  assert.deepEqual(
    queue.items.map(({ key, assetId, assetName, productionNotes }) => ({
      key, assetId, assetName, productionNotes
    })),
    assets.map(({ assetId, assetName, productionNotes }) => ({
      key: `角色:${assetId}`,
      assetId,
      assetName,
      productionNotes
    }))
  );
  assert.notEqual(queue.items[0].outputPath, queue.items[1].outputPath);
  assert.notEqual(queue.items[0].prompt, queue.items[1].prompt);

  await runNodeScript(buildImageQueueScript, projectRoot);
  const rebuiltFromFormalJson = JSON.parse(await readFile(path.join(cacheRoot, '出图队列.json'), 'utf8'));
  assert.deepEqual(rebuiltFromFormalJson.items, queue.items);
  assert.equal(Object.hasOwn(rebuiltFromFormalJson, 'assetRegistration'), false);
});
