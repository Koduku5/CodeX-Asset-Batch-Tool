import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  access,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import {
  canonicalSha256,
  getBuiltinCatalogFingerprint,
  makeBuiltinRouteFingerprintsBySheet,
  makeCustomFieldSchemaFingerprint,
  sha256,
} from '../engine/scripts/lib/pipeline_runtime.mjs';
import {
  createCurrentFormalAssetsDocument,
} from '../engine/scripts/lib/formal-assets-contract.mjs';
import {
  readFrozenCandidateSnapshot,
} from '../engine/scripts/lib/image_queue_candidate_snapshot.mjs';
import {
  loadPromptCatalogSync,
  resolvePromptTemplate,
} from '../engine/scripts/lib/prompt_catalog.mjs';
import {
  screenplayStoragePaths,
} from '../engine/scripts/lib/project-storage-layout.mjs';
import {
  fixedValidationInputPaths,
} from '../engine/scripts/lib/workbook/validation-inputs.mjs';
import {
  runFixedBuildQueue,
} from '../src/server/prompt-branch-classification/queue-builder.mjs';

const run = promisify(execFile);
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const queueBuilder = path.join(
  repositoryRoot,
  'engine',
  'scripts',
  'pipeline',
  'build_image_queue.mjs',
);
const imageAssets = path.join(repositoryRoot, 'engine', 'assets', '图片生成');
const sheets = ['角色', '生物', '群演', '场景', '道具'];
const catalogAssetBySheet = {
  角色: 'character',
  生物: 'creature',
  群演: 'crowd',
  场景: 'scene',
  道具: 'prop',
};

const writeJson = (target, value) => writeFile(
  target,
  `${JSON.stringify(value, null, 2)}\n`,
  'utf8',
);

const encodeEnvironmentJson = (value) => Buffer.from(
  JSON.stringify(value),
  'utf8',
).toString('base64');

const renderPromptFields = (fields) => fields
  .map(({ label, value }) => `${label}:${value ? ` ${value}` : ''}`)
  .join('\n');

const makePreset = ({
  confirmedAt,
  completionPolicy,
  enabledSheets,
  generationLimit,
  promptPresetId,
}) => {
  const catalog = loadPromptCatalogSync();
  const referencesBySheet = Object.fromEntries(sheets.map((sheet) => [sheet, []]));
  const referenceModeBySheet = Object.fromEntries(sheets.map((sheet) => [sheet, 'style']));
  const promptOverridesBySheet = Object.fromEntries(sheets.map((sheet) => {
    const resolved = resolvePromptTemplate(catalog, {
      style: 'anime',
      asset: catalogAssetBySheet[sheet],
      referenceMode: 'none',
      referenceCount: 0,
    });
    return [sheet, {
      routeMode: 'default',
      promptText: renderPromptFields(resolved.promptFields),
    }];
  }));
  const base = {
    completionPolicy,
    promptPresetId,
    styleId: 'anime',
    generationLimit,
    builtinConcurrency: 2,
    enabledSheets,
    referencesBySheet,
    referenceModeBySheet,
    promptOverridesBySheet,
    customFieldSchemaFingerprintsBySheet: Object.fromEntries(sheets.map((sheet) => [
      sheet,
      makeCustomFieldSchemaFingerprint([]),
    ])),
  };
  return {
    version: 9,
    catalogFingerprint: getBuiltinCatalogFingerprint(),
    routeFingerprintsBySheet: makeBuiltinRouteFingerprintsBySheet(base),
    confirmedAt,
    ...base,
  };
};

const writeValidationReceipt = async (projectRoot) => {
  const screenplayRoot = path.join(projectRoot, 'cache', 'screenplay');
  const relativePaths = [
    ...(await fixedValidationInputPaths(screenplayRoot)).map(
      (target) => path.relative(projectRoot, target).split(path.sep).join('/'),
    ),
    '剧本/source.txt',
  ].sort((left, right) => left.localeCompare(right, 'zh-CN'));
  const files = await Promise.all(relativePaths.map(async (relativePath) => ({
    path: relativePath,
    sha256: sha256(await readFile(path.join(projectRoot, ...relativePath.split('/')))),
  })));
  await writeJson(path.join(screenplayRoot, '.validation_receipt.json'), {
    version: 1,
    validatorProtocolVersion: 6,
    snapshotFingerprint: canonicalSha256({ files }),
    files,
    validatedAt: '2026-08-27T00:00:00.000Z',
  });
};

const makeProject = async () => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'ka-pending-freeze-'));
  const cacheRoot = path.join(projectRoot, 'cache', 'screenplay');
  const storage = screenplayStoragePaths(cacheRoot);
  const recordsRoot = path.join(cacheRoot, '累计记录');
  const assetsRoot = path.join(projectRoot, 'assets', '图片生成');
  await Promise.all([
    mkdir(recordsRoot, { recursive: true }),
    mkdir(assetsRoot, { recursive: true }),
    mkdir(path.join(projectRoot, '输出'), { recursive: true }),
    mkdir(path.join(projectRoot, '剧本'), { recursive: true }),
  ]);
  await Promise.all([
    copyFile(path.join(imageAssets, '出图路由.json'), path.join(assetsRoot, '出图路由.json')),
    copyFile(
      path.join(imageAssets, '内置imagegen字段.json'),
      path.join(assetsRoot, '内置imagegen字段.json'),
    ),
    writeJson(path.join(cacheRoot, 'screenplay-manifest.json'), {
      protocolVersion: 1,
      owner: 'screenplay-pipeline',
      layoutVersion: 2,
      sourceManifest: [{ name: 'source.txt', size: 1, sha256: 'a'.repeat(64) }],
      createdAt: '2026-08-27T00:00:00.000Z',
      updatedAt: '2026-08-27T00:00:00.000Z',
    }),
    writeFile(path.join(projectRoot, '剧本', 'source.txt'), '第1集\n测试剧本', 'utf8'),
    writeJson(path.join(cacheRoot, '阅读进度.json'), { discoveredEpisodes: [] }),
    writeJson(path.join(cacheRoot, '待确认记录.json'), []),
    writeJson(path.join(cacheRoot, '世界观分页进度.json'), { complete: true }),
    writeJson(path.join(cacheRoot, '世界观总览.json'), { content: '测试总览' }),
    writeJson(path.join(cacheRoot, '视觉规格回填进度.json'), { complete: true }),
    writeJson(path.join(recordsRoot, '世界观记录.json'), []),
    writeJson(path.join(recordsRoot, '角色记录.json'), [{
      assetId: 'CHAR-001-EP1',
      assetName: '活动预设候选',
      productionNotes: '角色制作说明',
      firstRequiredEpisode: 1,
      firstRequiredOrder: 1,
    }]),
    writeJson(path.join(recordsRoot, '生物记录.json'), [{
      assetId: 'CREATURE-001-EP1',
      assetName: '待重建预设候选',
      productionNotes: '生物制作说明',
      firstRequiredEpisode: 1,
      firstRequiredOrder: 2,
    }]),
    writeJson(path.join(recordsRoot, '群演记录.json'), []),
    writeJson(path.join(recordsRoot, '场景记录.json'), []),
    writeJson(path.join(recordsRoot, '道具记录.json'), []),
  ]);
  await writeValidationReceipt(projectRoot);
  await writeJson(storage.formalAssets, createCurrentFormalAssetsDocument([
    {
      assetId: 'CHAR-001-EP1',
      category: 'characters',
      assetName: '活动预设候选',
      appearanceSetting: '',
      appearanceCount: 1,
      sourceOrder: 1,
      productionNotes: '角色制作说明',
    },
    {
      assetId: 'CREATURE-001-EP1',
      category: 'creatures',
      assetName: '待重建预设候选',
      appearanceSetting: '',
      appearanceCount: 1,
      sourceOrder: 2,
      productionNotes: '生物制作说明',
    },
  ]));
  return {
    projectRoot,
    storage,
  };
};

const freezeRequestFor = (preset, runId) => ({
  version: 1,
  runId,
  batchConfirmedAt: preset.confirmedAt,
  batchFingerprint: canonicalSha256(preset),
  completionPolicy: preset.completionPolicy,
  generationLimit: preset.generationLimit,
  enabledSheets: preset.enabledSheets,
  analysisConcurrency: 2,
  createdAt: '2026-08-27T00:00:03.000Z',
});

const runFreeze = (projectRoot, request, explicitPreset) => run(
  process.execPath,
  [queueBuilder, projectRoot, '--freeze-candidates-env'],
  {
    env: {
      ...process.env,
      KA_IMAGE_QUEUE_CANDIDATE_SNAPSHOT_B64: encodeEnvironmentJson(request),
      KA_IMAGE_QUEUE_EXPLICIT_BUILTIN_PRESET_B64: encodeEnvironmentJson(explicitPreset),
    },
    windowsHide: true,
  },
);

test('fixed builder forwards an explicit preset only with freeze discovery', async () => {
  const freezeCandidateRequest = { version: 1 };
  const explicitBuiltinPreset = { version: 9 };
  let childArguments;
  let childOptions;
  await runFixedBuildQueue({
    projectRoot: path.resolve('D:/project-fixture'),
    nodeRunner: path.resolve('D:/software/scripts/commands/node.ps1'),
    buildScript: path.resolve('D:/software/scripts/pipeline/build_image_queue.mjs'),
    catalogPath: path.resolve('D:/project-fixture/catalog.json'),
    signal: null,
    freezeCandidateRequest,
    explicitBuiltinPreset,
    spawnImpl(_executable, args, options) {
      childArguments = args;
      childOptions = options;
      const child = new EventEmitter();
      child.stdout = { resume() {} };
      child.stderr = { resume() {} };
      queueMicrotask(() => child.emit('close', 0));
      return child;
    },
  });
  assert.equal(childArguments.at(-1), '--freeze-candidates-env');
  assert.deepEqual(
    JSON.parse(Buffer.from(
      childOptions.env.KA_IMAGE_QUEUE_EXPLICIT_BUILTIN_PRESET_B64,
      'base64',
    ).toString('utf8')),
    explicitBuiltinPreset,
  );

  await assert.rejects(runFixedBuildQueue({
    projectRoot: path.resolve('D:/project-fixture'),
    nodeRunner: path.resolve('D:/software/scripts/commands/node.ps1'),
    buildScript: path.resolve('D:/software/scripts/pipeline/build_image_queue.mjs'),
    catalogPath: path.resolve('D:/project-fixture/catalog.json'),
    signal: null,
    explicitBuiltinPreset,
    spawnImpl() {
      assert.fail('normal queue build must reject before spawning');
    },
  }), (error) => error?.code === 'QUEUE_BUILD_INPUT_INVALID');
});

test('freeze discovery binds the explicit pending rebuild preset instead of mutable active state', async (context) => {
  const { projectRoot, storage } = await makeProject();
  context.after(() => rm(projectRoot, { recursive: true, force: true }));
  const activePreset = makePreset({
    confirmedAt: '2026-08-27T00:00:02.000Z',
    completionPolicy: 'incremental',
    enabledSheets: ['角色'],
    generationLimit: 1,
    promptPresetId: 'active-role',
  });
  const pendingRebuildPreset = makePreset({
    confirmedAt: '2026-08-27T00:00:01.000Z',
    completionPolicy: 'rebuild',
    enabledSheets: ['生物'],
    generationLimit: 1,
    promptPresetId: 'pending-creature-rebuild',
  });
  const originalQueue = `${JSON.stringify({ version: 4, marker: 'unchanged queue' }, null, 2)}\n`;
  const originalProgress = `${JSON.stringify({ version: 3, items: {} }, null, 2)}\n`;
  await Promise.all([
    writeJson(storage.builtinPromptPreset, activePreset),
    writeFile(storage.imageQueue, originalQueue, 'utf8'),
    writeFile(storage.imageProgress, originalProgress, 'utf8'),
  ]);
  const runId = `builtin-run-${'1'.repeat(32)}`;
  await runFreeze(
    projectRoot,
    freezeRequestFor(pendingRebuildPreset, runId),
    pendingRebuildPreset,
  );

  const snapshot = await readFrozenCandidateSnapshot({
    builtinGenerationRoot: storage.builtinGeneration,
    runId,
  });
  assert.equal(snapshot.batchConfirmedAt, pendingRebuildPreset.confirmedAt);
  assert.equal(snapshot.batchFingerprint, canonicalSha256(pendingRebuildPreset));
  assert.equal(snapshot.completionPolicy, 'rebuild');
  assert.deepEqual(snapshot.enabledSheets, ['生物']);
  assert.deepEqual(snapshot.candidates.map(({ key }) => key), ['生物:CREATURE-001-EP1']);
  assert.equal(await readFile(storage.imageQueue, 'utf8'), originalQueue);
  assert.equal(await readFile(storage.imageProgress, 'utf8'), originalProgress);
  assert.deepEqual(JSON.parse(await readFile(storage.builtinPromptPreset, 'utf8')), activePreset);
});

test('invalid or request-mismatched explicit presets fail without queue or progress mutation', async (context) => {
  const { projectRoot, storage } = await makeProject();
  context.after(() => rm(projectRoot, { recursive: true, force: true }));
  const preset = makePreset({
    confirmedAt: '2026-08-27T00:00:01.000Z',
    completionPolicy: 'rebuild',
    enabledSheets: ['生物'],
    generationLimit: 1,
    promptPresetId: 'pending-invalid-cases',
  });
  const originalQueue = `${JSON.stringify({ version: 4, marker: 'unchanged queue' }, null, 2)}\n`;
  const originalProgress = `${JSON.stringify({ version: 3, items: {} }, null, 2)}\n`;
  await Promise.all([
    writeFile(storage.imageQueue, originalQueue, 'utf8'),
    writeFile(storage.imageProgress, originalProgress, 'utf8'),
  ]);

  const invalidRunId = `builtin-run-${'2'.repeat(32)}`;
  await assert.rejects(
    runFreeze(
      projectRoot,
      freezeRequestFor(preset, invalidRunId),
      { ...preset, unknownField: true },
    ),
    /显式内置提示词预设结构无效/u,
  );
  assert.equal(await readFile(storage.imageQueue, 'utf8'), originalQueue);
  assert.equal(await readFile(storage.imageProgress, 'utf8'), originalProgress);

  const mismatchedRunId = `builtin-run-${'3'.repeat(32)}`;
  await assert.rejects(
    runFreeze(projectRoot, {
      ...freezeRequestFor(preset, mismatchedRunId),
      generationLimit: 2,
    }, preset),
    /冻结候选请求与当前已确认批次不一致/u,
  );
  assert.equal(await readFile(storage.imageQueue, 'utf8'), originalQueue);
  assert.equal(await readFile(storage.imageProgress, 'utf8'), originalProgress);

  await assert.rejects(access(path.join(
    storage.builtinGeneration,
    '冻结候选',
    `${invalidRunId}.v1.json`,
  )));
  await assert.rejects(access(path.join(
    storage.builtinGeneration,
    '冻结候选',
    `${mismatchedRunId}.v1.json`,
  )));
});

test('direct normal and scope builds reject the explicit preset environment before mutation', async (context) => {
  const { projectRoot, storage } = await makeProject();
  context.after(() => rm(projectRoot, { recursive: true, force: true }));
  const preset = makePreset({
    confirmedAt: '2026-08-27T00:00:01.000Z',
    completionPolicy: 'incremental',
    enabledSheets: ['角色'],
    generationLimit: 1,
    promptPresetId: 'normal-mode-rejection',
  });
  const originalQueue = `${JSON.stringify({ version: 4, marker: 'unchanged queue' }, null, 2)}\n`;
  const originalProgress = `${JSON.stringify({ version: 3, items: {} }, null, 2)}\n`;
  await Promise.all([
    writeFile(storage.imageQueue, originalQueue, 'utf8'),
    writeFile(storage.imageProgress, originalProgress, 'utf8'),
  ]);
  const environment = {
    ...process.env,
    KA_IMAGE_QUEUE_EXPLICIT_BUILTIN_PRESET_B64: encodeEnvironmentJson(preset),
  };
  await assert.rejects(
    run(process.execPath, [queueBuilder, projectRoot], { env: environment, windowsHide: true }),
    /显式内置提示词预设只能用于/u,
  );
  await assert.rejects(
    run(process.execPath, [queueBuilder, projectRoot, '--scope-env'], {
      env: environment,
      windowsHide: true,
    }),
    /显式内置提示词预设只能用于/u,
  );
  assert.equal(await readFile(storage.imageQueue, 'utf8'), originalQueue);
  assert.equal(await readFile(storage.imageProgress, 'utf8'), originalProgress);
});
