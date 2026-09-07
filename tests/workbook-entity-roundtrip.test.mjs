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
import {
  fixedValidationInputPaths
} from '../engine/scripts/lib/workbook/validation-inputs.mjs';

const repoRoot = path.resolve('.');
const buildWorkbookScript = path.join(
  repoRoot, 'engine', 'scripts', 'pipeline', 'build_workbook.mjs'
);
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

const sourceManifestFor = (name, bytes) => [{
  name,
  size: bytes.length,
  sha256: sha256(bytes)
}];

const makeFormalAsset = ({ assetId, assetName, productionNotes, episode, order }) => ({
  entityId: 'ENTITY-000001',
  assetId,
  assetName,
  productionNotes,
  faction: '侦察队｜外勤队员',
  scriptSetting: `${assetName}在第${episode}集投入实际制作。`,
  inferenceBasis: `第${episode}集的任务与环境造成独立且不可复用的视觉形态。`,
  aliases: [],
  firstRequiredEpisode: episode,
  firstRequiredOrder: order
});

const writeValidationReceipt = async ({ projectRoot, cacheRoot, screenplayRoot, episodes }) => {
  const fixedPaths = await fixedValidationInputPaths(cacheRoot);
  const sourceNames = ['同实体双形态.txt'];
  const sourcePaths = sourceNames.map((name) => path.join(screenplayRoot, name));
  const episodePaths = episodes.flatMap((episode) => [
    path.join(cacheRoot, '单集原文', `第${String(episode).padStart(3, '0')}集.json`),
    path.join(cacheRoot, '单集分析', `第${String(episode).padStart(3, '0')}集.json`)
  ]);
  const canonicalRoot = await realpath(projectRoot);
  const candidates = await Promise.all(
    [...sourcePaths, ...fixedPaths, ...episodePaths].map((candidate) => realpath(candidate))
  );
  const unique = new Map(candidates.map((candidate) => [candidate.toLowerCase(), candidate]));
  const ordered = [...unique.values()].sort((left, right) => {
    const leftKey = left.split(path.sep).join('/').toLowerCase();
    const rightKey = right.split(path.sep).join('/').toLowerCase();
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
  const files = [];
  for (const filePath of ordered) {
    files.push({
      path: path.relative(canonicalRoot, filePath).split(path.sep).join('/'),
      sha256: sha256(await readFile(filePath))
    });
  }
  await writeJson(path.join(cacheRoot, '.validation_receipt.json'), {
    version: 1,
    validatorProtocolVersion: 6,
    snapshotFingerprint: canonicalSha256({ files }),
    files,
    validatedAt: timestamp
  });
};

test('same entity visual forms survive workbook, registration, and queue roundtrip', async (context) => {
  const projectRoot = await mkdtemp(path.join(tmpdir(), 'ka-workbook-entity-roundtrip-'));
  context.after(() => rm(projectRoot, { recursive: true, force: true }));

  const cacheRoot = path.join(projectRoot, 'cache', 'screenplay');
  const registryRoot = path.join(cacheRoot, '累计记录');
  const screenplayRoot = path.join(projectRoot, '剧本');
  const excelTemplateRoot = path.join(projectRoot, 'assets', 'Excel模板');
  const imageConfigRoot = path.join(projectRoot, 'assets', '图片生成');
  await Promise.all([
    mkdir(registryRoot, { recursive: true }),
    mkdir(path.join(cacheRoot, '单集原文'), { recursive: true }),
    mkdir(path.join(cacheRoot, '单集分析'), { recursive: true }),
    mkdir(screenplayRoot, { recursive: true }),
    mkdir(excelTemplateRoot, { recursive: true }),
    mkdir(imageConfigRoot, { recursive: true })
  ]);

  await Promise.all([
    copyFile(
      path.join(repoRoot, 'engine', 'assets', 'Excel模板', '剧本资产制表模板.xlsx'),
      path.join(excelTemplateRoot, '剧本资产制表模板.xlsx')
    ),
    copyFile(
      path.join(repoRoot, 'engine', 'assets', '图片生成', '出图路由.json'),
      path.join(imageConfigRoot, '出图路由.json')
    ),
    copyFile(
      path.join(repoRoot, 'engine', 'assets', '图片生成', '内置imagegen字段.json'),
      path.join(imageConfigRoot, '内置imagegen字段.json')
    )
  ]);

  const sourceName = '同实体双形态.txt';
  const sourceBytes = Buffer.from('第1集常服登场。第8集雨夜受伤后换装。', 'utf8');
  const sourceManifest = sourceManifestFor(sourceName, sourceBytes);
  await writeFile(path.join(screenplayRoot, sourceName), sourceBytes);
  await writeJson(path.join(cacheRoot, 'screenplay-manifest.json'), {
    protocolVersion: 1,
    layoutVersion: 2,
    owner: 'screenplay-pipeline',
    sourceManifest,
    createdAt: timestamp,
    updatedAt: timestamp
  });
  await writeJson(path.join(cacheRoot, '阅读进度.json'), {
    status: 'complete',
    sourceManifest,
    discoveredEpisodes: [1, 8],
    completedEpisodes: [1, 8]
  });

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
      order: 1
    })
  ];
  const world = {
    records: [{ item: '城市｜气候', content: '城市雨夜频繁，户外行动需要防水衣物与低可见度照明。' }]
  };
  const overview = {
    version: 3,
    genre: '都市悬疑',
    content: '城市多雨，夜间行动受防水需求和低可见度约束。',
    factsFingerprint: canonicalSha256(world),
    coverageFingerprint: canonicalSha256({ coveredEpisodes: [1, 8] }),
    finalizedAt: timestamp
  };
  await Promise.all([
    writeJson(path.join(registryRoot, '世界观记录.json'), world),
    writeJson(path.join(registryRoot, '角色记录.json'), assets),
    ...['生物记录.json', '群演记录.json', '场景记录.json', '道具记录.json'].map(
      (filename) => writeJson(path.join(registryRoot, filename), [])
    ),
    writeJson(path.join(cacheRoot, '世界观分页进度.json'), { complete: true }),
    writeJson(path.join(cacheRoot, '世界观总览.json'), overview),
    writeJson(path.join(cacheRoot, '视觉规格回填进度.json'), { status: 'complete' }),
    writeJson(path.join(cacheRoot, '待确认记录.json'), [])
  ]);

  for (const episode of [1, 8]) {
    await writeJson(path.join(cacheRoot, '单集原文', `第${String(episode).padStart(3, '0')}集.json`), {
      source: sourceName,
      episode
    });
    await writeJson(path.join(cacheRoot, '单集分析', `第${String(episode).padStart(3, '0')}集.json`), {
      source: sourceName,
      episode,
      assets: { characters: assets.filter((asset) => asset.firstRequiredEpisode === episode) }
    });
  }
  await writeValidationReceipt({
    projectRoot,
    cacheRoot,
    screenplayRoot,
    episodes: [1, 8]
  });

  await runNodeScript(buildWorkbookScript, projectRoot);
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
