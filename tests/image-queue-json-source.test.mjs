import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import {
  canonicalSha256,
  getBuiltinCatalogFingerprint,
  getConditionModuleRegistryFingerprint,
  makeBuiltinPromptSpec,
  makeBuiltinRouteFingerprintsBySheet,
  readValidatedPngInfo,
} from '../engine/scripts/lib/pipeline_runtime.mjs';
import { createCurrentFormalAssetsDocument } from '../engine/scripts/lib/formal-assets-contract.mjs';
import { makeGenerationGalleryReceipt } from '../engine/scripts/lib/image-job/gallery-receipt.mjs';
import { getImageRevisionPaths } from '../engine/scripts/lib/image-revision/paths.mjs';
import {
  readFrozenCandidateSnapshot
} from '../engine/scripts/lib/image_queue_candidate_snapshot.mjs';
import {
  loadPromptCatalogSync,
  resolvePromptTemplate,
} from '../engine/scripts/lib/prompt_catalog.mjs';
import { screenplayStoragePaths } from '../engine/scripts/lib/project-storage-layout.mjs';
import {
  validateProgress,
  validateQueue
} from '../src/server/codex-imagegen-handoff/contracts.mjs';
import {
  makeImageQueueScopeCandidates
} from '../engine/scripts/lib/image_queue_item_builder.mjs';
import { selectLazyClassificationScope } from '../src/server/prompt-branch-classification/lazy-scope.mjs';

const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const queueBuilder = path.join(root, 'engine', 'scripts', 'pipeline', 'build_image_queue.mjs');
const queueClaimer = path.join(root, 'engine', 'scripts', 'pipeline', 'get_next_image_job.mjs');
const imageAssets = path.join(root, 'engine', 'assets', '图片生成');
const sheets = ['角色', '生物', '群演', '场景', '道具'];

const writeJson = (target, value) => writeFile(target, `${JSON.stringify(value, null, 2)}\n`, 'utf8');

test('current-image scope evidence requires both asset identity fingerprints', () => {
  const item = {
    key: '角色:CHAR-001-EP1',
    sheetName: '角色',
    assetFingerprint: 'a'.repeat(64),
    assetInputFingerprint: 'b'.repeat(64)
  };
  const candidate = (state) => makeImageQueueScopeCandidates({
    items: [item],
    progressItems: { [item.key]: state },
    enabledSheets: ['角色']
  })[0];

  assert.equal(candidate({
    status: 'completed',
    assetFingerprint: item.assetFingerprint,
    assetInputFingerprint: item.assetInputFingerprint
  }).hasValidCurrentImage, true);
  assert.equal(candidate({
    status: 'completed',
    assetFingerprint: item.assetFingerprint
  }).hasValidCurrentImage, false);
  assert.equal(candidate({
    status: 'completed',
    assetFingerprint: item.assetFingerprint,
    assetInputFingerprint: 'c'.repeat(64)
  }).hasValidCurrentImage, false);
});

const makeBuiltinBatch = () => {
  const catalog = loadPromptCatalogSync();
  const characterTemplate = resolvePromptTemplate(catalog, {
    style: 'anime', asset: 'character', referenceMode: 'none', referenceCount: 0
  });
  const referencesBySheet = Object.fromEntries(sheets.map((sheet) => [sheet, []]));
  const referenceModeBySheet = Object.fromEntries(sheets.map((sheet) => [sheet, 'style']));
  const promptOverridesBySheet = Object.fromEntries(sheets.map((sheet) => [sheet, {
    routeMode: 'default',
    promptText: sheet === '角色'
      ? characterTemplate.promptFields
        .map(({ label, value }) => `${label}:${value ? ` ${value}` : ''}`)
        .join('\n')
      : ''
  }]));
  const batch = {
    version: 6,
    catalogFingerprint: getBuiltinCatalogFingerprint(),
    routeFingerprintsBySheet: {},
    confirmedAt: '2026-08-21T00:00:00.000Z',
    styleId: 'anime',
    generationLimit: 2,
    enabledSheets: ['角色'],
    referencesBySheet,
    referenceModeBySheet,
    promptOverridesBySheet
  };
  batch.routeFingerprintsBySheet = makeBuiltinRouteFingerprintsBySheet(batch);
  return batch;
};

test('image queue reads the current formal asset fields without treating Excel as a runtime database', async () => {
  const project = await mkdtemp(path.join(os.tmpdir(), 'ka-json-queue-'));
  try {
    const cache = path.join(project, 'cache', 'screenplay');
    const records = path.join(cache, '累计记录');
    const assets = path.join(project, 'assets', '图片生成');
    await Promise.all([
      mkdir(records, { recursive: true }),
      mkdir(assets, { recursive: true }),
      mkdir(path.join(project, '输出'), { recursive: true }),
      mkdir(path.join(project, '剧本'), { recursive: true })
    ]);
    await Promise.all([
      copyFile(path.join(imageAssets, '出图路由.json'), path.join(assets, '出图路由.json')),
      copyFile(path.join(imageAssets, '内置imagegen字段.json'), path.join(assets, '内置imagegen字段.json')),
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
      writeJson(path.join(cache, '外部资产注册.json'), {
        version: 1,
        source: 'external-workbook',
        filename: '测试资产表.xlsx',
        sha256: 'e'.repeat(64),
        registeredAt: '2026-08-21T00:00:00.000Z',
        assetCount: 4
      }),
      writeJson(path.join(records, '世界观记录.json'), []),
      writeJson(path.join(records, '角色记录.json'), [
        {
          assetId: 'CHAR-002-EP2', assetName: '后出现角色', productionNotes: '第二集角色制作说明',
          firstRequiredEpisode: 2, firstRequiredOrder: 1
        },
        {
          assetId: 'CHAR-001-EP1', assetName: '先出现角色', productionNotes: '第一集角色制作说明',
          firstRequiredEpisode: 1, firstRequiredOrder: 1
        },
        {
          assetId: 'CHAR-003-EP3', assetName: '候补角色', productionNotes: '第三集角色制作说明',
          firstRequiredEpisode: 3, firstRequiredOrder: 1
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
      writeJson(path.join(records, '道具记录.json'), []),
      writeJson(path.join(cache, '正式资产.json'), createCurrentFormalAssetsDocument([
        {
          assetId: 'CHAR-001-EP1', category: 'characters', assetName: '先出现角色',
          appearanceSetting: '', appearanceCount: 1, sourceOrder: 1,
          productionNotes: '第一集角色制作说明'
        },
        {
          assetId: 'CHAR-002-EP2', category: 'characters', assetName: '后出现角色',
          appearanceSetting: '', appearanceCount: 1, sourceOrder: 2,
          productionNotes: '第二集角色制作说明'
        },
        {
          assetId: 'CHAR-003-EP3', category: 'characters', assetName: '候补角色',
          appearanceSetting: '', appearanceCount: 1, sourceOrder: 3,
          productionNotes: '第三集角色制作说明'
        },
        {
          assetId: 'CREATURE-001-EP1', category: 'creatures', assetName: '首只生物',
          appearanceSetting: '', appearanceCount: 1, sourceOrder: 4,
          productionNotes: '第一集生物制作说明'
        }
      ]))
    ]);

    const templates = Object.fromEntries(sheets.map((sheet) => [sheet, `${sheet}固定模板`]));
    const queueEnvironment = {
      ...process.env,
      KA_API_PROMPT_TEMPLATES_B64: Buffer.from(JSON.stringify(templates), 'utf8').toString('base64'),
      KA_IMAGE_QUEUE_SCOPE_B64: 'ambient-scope-must-be-ignored-without-the-explicit-flag'
    };
    await run(process.execPath, [queueBuilder, project, '--api-prompts-env'], {
      env: queueEnvironment,
      windowsHide: true
    });

    const queue = JSON.parse(await readFile(path.join(cache, '出图队列.json'), 'utf8'));
    assert.deepEqual(queue.items.map((item) => item.key), [
      '角色:CHAR-001-EP1',
      '角色:CHAR-002-EP2',
      '角色:CHAR-003-EP3',
      '生物:CREATURE-001-EP1'
    ]);
    assert.equal(queue.items[0].productionNotes, '第一集角色制作说明');
    assert.equal(queue.items[0].prompt, '角色固定模板\n\n第一集角色制作说明');
    assert.equal(queue.version, 4);
    assert.equal(Object.hasOwn(queue, 'sourceWorkbook'), false);
    assert.equal(Object.hasOwn(queue, 'sourceWorkbookFingerprint'), false);
    assert.equal(queue.apiPromptBatch.version, 2);
    assert.match(queue.eligibilityFingerprint, /^formal:[a-f0-9]{64}$/u);
    assert.equal(Object.hasOwn(queue, 'validationReceipt'), false);
    assert.deepEqual(queue.assetRegistration, {
      version: 1,
      source: 'external-workbook',
      filename: '测试资产表.xlsx',
      sha256: 'e'.repeat(64),
      registeredAt: '2026-08-21T00:00:00.000Z',
      assetCount: 4
    });
    assert.equal(Object.hasOwn(queue.apiPromptBatch, 'sourceWorkbookFingerprint'), false);

    const storage = screenplayStoragePaths(cache);
    const builtinBatch = makeBuiltinBatch();
    await writeJson(storage.builtinPromptPreset, builtinBatch);
    await assert.rejects(
      run(process.execPath, [queueBuilder, project, '--api-prompts-env'], {
        env: queueEnvironment,
        windowsHide: true
      }),
      /必须由批次协调器使用 --scope-env 注入/u
    );
    const encodeEnvironmentJson = (value) => Buffer.from(
      JSON.stringify(value), 'utf8'
    ).toString('base64');
    const runId = `builtin-run-${'1'.repeat(32)}`;
    const freezeRequest = {
      version: 1,
      runId,
      batchConfirmedAt: builtinBatch.confirmedAt,
      batchFingerprint: canonicalSha256(builtinBatch),
      completionPolicy: 'incremental',
      generationLimit: builtinBatch.generationLimit,
      enabledSheets: builtinBatch.enabledSheets,
      analysisConcurrency: 3,
      createdAt: '2026-08-21T00:00:01.000Z'
    };
    const queueBeforeDiscovery = await readFile(storage.imageQueue, 'utf8');
    const progressBeforeDiscovery = await readFile(storage.imageProgress, 'utf8');
    await run(process.execPath, [queueBuilder, project, '--api-prompts-env', '--freeze-candidates-env'], {
      env: {
        ...queueEnvironment,
        KA_IMAGE_QUEUE_CANDIDATE_SNAPSHOT_B64: encodeEnvironmentJson(freezeRequest)
      },
      windowsHide: true
    });
    assert.equal(await readFile(storage.imageQueue, 'utf8'), queueBeforeDiscovery);
    assert.equal(await readFile(storage.imageProgress, 'utf8'), progressBeforeDiscovery);
    const snapshot = await readFrozenCandidateSnapshot({
      builtinGenerationRoot: storage.builtinGeneration,
      runId
    });
    assert.equal(snapshot.candidates.length, 3);
    const scope = selectLazyClassificationScope({
      scopeVersion: 1,
      batchConfirmedAt: builtinBatch.confirmedAt,
      completionPolicy: snapshot.completionPolicy,
      generationLimit: snapshot.generationLimit,
      analysisConcurrency: snapshot.analysisConcurrency,
      cursor: 0,
      candidates: snapshot.candidates,
      previousWindow: null
    });
    const snapshotReference = (scopeStartCursor) => ({
      version: 1,
      runId,
      batchConfirmedAt: builtinBatch.confirmedAt,
      batchFingerprint: snapshot.batchFingerprint,
      candidateFingerprint: snapshot.candidateFingerprint,
      scopeStartCursor
    });
    await run(process.execPath, [queueBuilder, project, '--api-prompts-env', '--scope-env'], {
      env: {
        ...queueEnvironment,
        KA_IMAGE_QUEUE_SCOPE_B64: encodeEnvironmentJson(scope),
        KA_IMAGE_QUEUE_CANDIDATE_SNAPSHOT_B64: encodeEnvironmentJson(snapshotReference(0))
      },
      windowsHide: true
    });
    const candidateQueue = JSON.parse(await readFile(storage.imageQueue, 'utf8'));
    assert.equal(candidateQueue.version, 4);
    assert.deepEqual(candidateQueue.builtinPromptBatch, builtinBatch);
    assert.equal(Object.hasOwn(candidateQueue, 'activeScope'), false);
    assert.deepEqual(candidateQueue.preparationScope, scope);
    assert.deepEqual(candidateQueue.candidateSnapshot, {
      version: 1,
      runId,
      batchFingerprint: snapshot.batchFingerprint,
      candidateFingerprint: snapshot.candidateFingerprint
    });
    assert.equal(candidateQueue.items.length, 4);
    assert.equal(candidateQueue.items.filter((item) => item.sheetName === '角色').length, 3);
    assert.equal(candidateQueue.items.some((item) => Object.hasOwn(item, 'builtinRequest')), false);
    assert.equal(validateQueue(candidateQueue).version, 4);

    const dualScopeQueue = structuredClone(candidateQueue);
    dualScopeQueue.activeScope = { ...scope, version: 2 };
    await writeJson(storage.imageQueue, dualScopeQueue);
    await assert.rejects(
      run(process.execPath, [queueBuilder, project, '--api-prompts-env'], {
        env: queueEnvironment,
        windowsHide: true
      }),
      /同时包含 preparationScope 与 activeScope/u
    );

    const wrongStageQueue = structuredClone(candidateQueue);
    delete wrongStageQueue.preparationScope;
    wrongStageQueue.activeScope = { ...scope, version: 2 };
    await writeJson(storage.imageQueue, wrongStageQueue);
    await assert.rejects(
      run(process.execPath, [queueBuilder, project, '--api-prompts-env'], {
        env: queueEnvironment,
        windowsHide: true
      }),
      /旧 v4 出图队列只能包含 preparationScope v1/u
    );

    await writeJson(storage.imageQueue, candidateQueue);

    const scopedItems = scope.itemKeys.map((key) => (
      candidateQueue.items.find((item) => item.key === key)
    ));
    const builtinDefinition = JSON.parse(await readFile(
      path.join(assets, '内置imagegen字段.json'),
      'utf8'
    ));
    const matchingItems = Object.fromEntries(scopedItems.map((scopedItem) => {
      const placeholderContract = makeBuiltinPromptSpec(
        builtinDefinition,
        builtinBatch,
        scopedItem
      ).agentPlaceholderContract.items;
      return [scopedItem.key, {
        selectedConditionModuleIds: [],
        placeholderValues: placeholderContract.map(({ field, occurrence, marker }, index) => ({
            field,
            occurrence,
            marker,
            value: `测试占位值 ${index + 1}`
          }))
      }];
    }));
    const activeScope = { ...scope, version: 2 };
    const classificationFailedKey = scope.itemKeys[1];
    const classificationBinding = {
      version: 1,
      candidateSnapshot: candidateQueue.candidateSnapshot,
      activeScope
    };
    await writeJson(storage.promptBranchMatches, {
      version: 3,
      catalogFingerprint: getBuiltinCatalogFingerprint(),
      conditionRegistryFingerprint: getConditionModuleRegistryFingerprint(),
      binding: classificationBinding,
      items: Object.fromEntries(Object.entries(matchingItems).filter(([key]) => (
        key !== classificationFailedKey
      ))),
      classificationFailures: [{
        key: classificationFailedKey,
        reasonCode: 'CODEX_CLASSIFICATION_TOOL_VIOLATION'
      }]
    });
    await run(process.execPath, [queueBuilder, project, '--api-prompts-env', '--scope-env'], {
      env: {
        ...queueEnvironment,
        KA_IMAGE_QUEUE_SCOPE_B64: encodeEnvironmentJson(activeScope),
        KA_IMAGE_QUEUE_CANDIDATE_SNAPSHOT_B64: encodeEnvironmentJson(snapshotReference(0))
      },
      windowsHide: true
    });
    const failureQueue = JSON.parse(await readFile(storage.imageQueue, 'utf8'));
    const failureProgress = JSON.parse(await readFile(storage.imageProgress, 'utf8'));
    const classificationFailedItem = failureQueue.items.find(({ key }) => (
      key === classificationFailedKey
    ));
    assert.deepEqual(failureQueue.classificationFailures, [{
      key: classificationFailedKey,
      reasonCode: 'CODEX_CLASSIFICATION_TOOL_VIOLATION'
    }]);
    assert.equal(failureQueue.conditionMatching.version, 3);
    assert.equal(
      failureQueue.conditionMatching.bindingFingerprint,
      canonicalSha256(classificationBinding)
    );
    assert.equal(Object.hasOwn(classificationFailedItem, 'selectedConditionModuleIds'), false);
    assert.equal(Object.hasOwn(classificationFailedItem, 'builtinRequest'), false);
    assert.equal(failureProgress.items[classificationFailedKey].status, 'classification_failed');
    const failureQueueInfo = validateQueue(failureQueue);
    assert.equal(
      validateProgress(failureProgress, failureQueue, failureQueueInfo).counts.failed,
      1
    );

    await writeJson(storage.imageQueue, candidateQueue);
    await writeJson(storage.promptBranchMatches, {
      version: 2,
      catalogFingerprint: getBuiltinCatalogFingerprint(),
      conditionRegistryFingerprint: getConditionModuleRegistryFingerprint(),
      items: matchingItems
    });
    await run(process.execPath, [queueBuilder, project, '--api-prompts-env', '--scope-env'], {
      env: {
        ...queueEnvironment,
        KA_IMAGE_QUEUE_SCOPE_B64: encodeEnvironmentJson(activeScope),
        KA_IMAGE_QUEUE_CANDIDATE_SNAPSHOT_B64: encodeEnvironmentJson(snapshotReference(0))
      },
      windowsHide: true
    });
    const finalQueue = JSON.parse(await readFile(storage.imageQueue, 'utf8'));
    assert.equal(finalQueue.version, 5);
    assert.equal(Object.hasOwn(finalQueue, 'preparationScope'), false);
    assert.deepEqual(finalQueue.activeScope, activeScope);

    const completedItem = finalQueue.items.find((item) => item.key === scope.itemKeys[0]);
    const failedItem = finalQueue.items.find((item) => item.key === scope.itemKeys[1]);
    const outputPath = path.join(project, ...completedItem.outputPath.split('/'));
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    );
    await mkdir(path.dirname(outputPath), { recursive: true });
    await writeFile(outputPath, png);
    const outputSnapshot = await readValidatedPngInfo(outputPath);
    const galleryReceipt = makeGenerationGalleryReceipt({
      item: completedItem,
      outputSnapshot,
      usedPrompt: completedItem.builtinRequest.prompt,
      backend: 'builtin',
      generationIdentity: '11111111-1111-4111-8111-111111111111'
    });
    const galleryPaths = getImageRevisionPaths(project);
    await mkdir(galleryPaths.galleryReceiptRoot, { recursive: true });
    await writeJson(
      path.join(galleryPaths.galleryReceiptRoot, `${galleryReceipt.imageId}.json`),
      galleryReceipt
    );
    await writeJson(storage.imageProgress, {
      version: 3,
      routingFingerprint: finalQueue.routingFingerprint,
      items: {
        [completedItem.key]: { attemptLedger: {} },
        [failedItem.key]: {
          status: 'failed',
          backend: 'builtin',
          attempts: 2,
          outputPath: failedItem.outputPath,
          error: 'terminal test failure',
          updatedAt: '2026-08-21T00:10:00.000Z',
          inputFingerprint: failedItem.inputFingerprint,
          assetFingerprint: failedItem.assetFingerprint,
          assetInputFingerprint: failedItem.assetInputFingerprint,
          builtinPromptFingerprint: failedItem.builtinRequest.promptFingerprint,
          terminal: true,
          attemptLedger: {
            builtin: {
              inputFingerprint: failedItem.builtinRequest.promptFingerprint,
              attempts: 2,
              lastError: 'terminal test failure',
              updatedAt: '2026-08-21T00:10:00.000Z'
            }
          }
        }
      }
    });
    await rm(storage.promptBranchMatches, { force: true });

    const expandedScope = selectLazyClassificationScope({
      scopeVersion: 1,
      batchConfirmedAt: builtinBatch.confirmedAt,
      completionPolicy: snapshot.completionPolicy,
      generationLimit: snapshot.generationLimit,
      analysisConcurrency: snapshot.analysisConcurrency,
      cursor: scope.cursor,
      candidates: snapshot.candidates,
      previousWindow: {
        scope,
        startCursor: 0,
        desiredState: 'running',
        targetSuccessCount: 2,
        successfulCount: 1,
        items: [
          { key: completedItem.key, result: 'generation_succeeded' },
          { key: failedItem.key, result: 'generation_failed' }
        ]
      }
    });
    await run(process.execPath, [queueBuilder, project, '--api-prompts-env', '--scope-env'], {
      env: {
        ...queueEnvironment,
        KA_IMAGE_QUEUE_SCOPE_B64: encodeEnvironmentJson(expandedScope),
        KA_IMAGE_QUEUE_CANDIDATE_SNAPSHOT_B64: encodeEnvironmentJson(
          snapshotReference(scope.cursor)
        )
      },
      windowsHide: true
    });
    const expandedQueue = JSON.parse(await readFile(storage.imageQueue, 'utf8'));
    const expandedProgress = JSON.parse(await readFile(storage.imageProgress, 'utf8'));
    assert.equal(expandedQueue.version, 4);
    assert.deepEqual(expandedQueue.preparationScope, expandedScope);
    assert.equal(Object.hasOwn(expandedQueue, 'activeScope'), false);
    assert.equal(expandedProgress.items[completedItem.key].status, 'completed');
    assert.equal(expandedProgress.items[failedItem.key].status, 'failed');
    assert.equal(
      expandedQueue.items.find((item) => item.key === completedItem.key)
        .builtinRequest.promptFingerprint,
      completedItem.builtinRequest.promptFingerprint
    );

    await writeJson(storage.imageQueue, candidateQueue);

    await rm(storage.builtinPromptPreset, { force: true });
    delete candidateQueue.builtinPromptBatch;
    delete candidateQueue.preparationScope;
    await writeJson(storage.imageQueue, candidateQueue);

    await writeJson(storage.formalAssets, createCurrentFormalAssetsDocument([]));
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
