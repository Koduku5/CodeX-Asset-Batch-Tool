import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import { loadArtifactTool } from '../engine/scripts/lib/load_artifact_tool.mjs';
import { transactionalCommitJson } from '../engine/scripts/lib/pipeline-runtime/transaction-protocol.mjs';
import { screenplayStoragePaths } from '../engine/scripts/lib/project-storage-layout.mjs';
import { FINAL_EXTERNAL_ASSET_WORKBOOK_LAYOUT } from '../engine/scripts/lib/workbook/external-asset-registration.mjs';
import { createExternalAssetRegistrationService } from '../src/server/external-asset-registration-service.mjs';
import { FormalAssetCatalog } from '../src/server/formal-asset-catalog.mjs';
import { ensureCurrentProjectLayoutV4 } from '../src/server/project-storage/current-project-layout.mjs';
import { createWorkbenchSnapshotReader } from '../src/server/workbench-snapshot.mjs';

const templatePath = path.resolve('engine', 'assets', 'Excel模板', '剧本资产制表模板.xlsx');
const productionFixturePath = path.resolve(
  'tests', 'fixtures', 'external-assets', 'synthetic-production-schema-415.xlsx'
);

const makeProject = async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-external-formal-publication-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  await ensureCurrentProjectLayoutV4(root);
  return realpath(root);
};

const catalogFor = (projectRoot) => new FormalAssetCatalog(
  screenplayStoragePaths(path.join(projectRoot, 'cache', 'screenplay')).formalAssetCatalog
);

const writeLegacyWorkbook = async (target) => {
  const { FileBlob, SpreadsheetFile } = await loadArtifactTool();
  const workbook = await SpreadsheetFile.importXlsx(await FileBlob.load(templatePath));
  workbook.worksheets.getItem('角色').getRange('A2:E2').values = [[
    'CHAR-002-EP3', '林舟', '黑发青年，雨夜侦察装。', '巡查队', '雾港巡查队的年轻调查员。'
  ]];
  workbook.worksheets.getItem('道具').getRange('A2:D2').values = [[
    'PROP-009-EP2', '旧铜怀表', '表盖有海燕浮雕，链节氧化。', '失踪者遗留的关键线索。'
  ]];
  await (await SpreadsheetFile.exportXlsx(workbook)).save(target);
};

const writeFinalWorkbook = async (target) => {
  const { SpreadsheetFile, Workbook } = await loadArtifactTool();
  const workbook = Workbook.create();
  for (const definition of FINAL_EXTERNAL_ASSET_WORKBOOK_LAYOUT) {
    const sheet = workbook.worksheets.add(definition.sheetName);
    const headers = definition.sheetName === '角色资产'
      ? [...definition.coreHeaders, '剧本设定', '出场次数']
      : [...definition.coreHeaders];
    sheet.getRangeByIndexes(0, 0, 1, headers.length).values = [headers];
    if (definition.sheetName === '角色资产') {
      sheet.getRangeByIndexes(1, 0, 1, headers.length).values = [[
        'CHR-031-S07', '袁基', '雨夜便服', '深色便服被雨水打湿。',
        '奉命夜访洛阳宫城。', 4
      ]];
    }
  }
  await (await SpreadsheetFile.exportXlsx(workbook)).save(target);
};

const writeInvalidLegacyWorkbook = async (target) => {
  const { FileBlob, SpreadsheetFile } = await loadArtifactTool();
  const workbook = await SpreadsheetFile.importXlsx(await FileBlob.load(templatePath));
  workbook.worksheets.getItem('角色').getRange('A2:C2').values = [[
    'CHAR-002-EP3', 42, '角色制作说明。'
  ]];
  workbook.worksheets.getItem('道具').getRange('A2:C2').values = [[
    'CHAR-002-EP3', '错误类别的重复 ID', '道具制作说明。'
  ]];
  await (await SpreadsheetFile.exportXlsx(workbook)).save(target);
};

const writeDuplicateOptionalHeaderWorkbook = async (target) => {
  const { FileBlob, SpreadsheetFile } = await loadArtifactTool();
  const workbook = await SpreadsheetFile.importXlsx(await FileBlob.load(templatePath));
  workbook.worksheets.getItem('角色').getRange('A1:E2').values = [[
    '资产ID', '资产名称', '制作说明', '剧本设定', '剧本设定'
  ], [
    'CHAR-003-EP3', '重复表头角色', '角色制作说明。', '设定甲', '设定乙'
  ]];
  await (await SpreadsheetFile.exportXlsx(workbook)).save(target);
};

const writeMixedWorkbook = async (target) => {
  const { SpreadsheetFile, Workbook } = await loadArtifactTool();
  const workbook = Workbook.create();
  for (const sheetName of ['剧本解析', '角色', '生物', '群演', '场景', '道具资产']) {
    const sheet = workbook.worksheets.add(sheetName);
    sheet.getRange('A1:C1').values = [[
      ...(sheetName === '剧本解析' ? ['解析项', '内容', ''] : ['资产ID', '资产名称', '制作说明'])
    ]];
  }
  await (await SpreadsheetFile.exportXlsx(workbook)).save(target);
};

const registerRealWorkbook = async ({ projectRoot, workbookPath, operationId, ...dependencies }) => {
  const service = createExternalAssetRegistrationService({
    resolveProjectRoot: async () => projectRoot,
    materializeProjectRuntime: async () => undefined,
    now: () => new Date('2026-08-30T00:00:00.000Z'),
    ...dependencies
  });
  return service.registerWorkbook({
    projectId: 'project-1',
    filename: path.basename(workbookPath),
    stream: Readable.from([await readFile(workbookPath)]),
    expectedCurrentRef: null,
    operationId
  });
};

const compatibilitySnapshot = async (projectRoot) => {
  const storage = screenplayStoragePaths(path.join(projectRoot, 'cache', 'screenplay'));
  return Promise.all([
    storage.builtinPromptPreset,
    storage.promptBranchMatches,
    storage.externalAssetRegistration,
    storage.imageQueue
  ].map(async (target) => readFile(target).catch((error) => error?.code === 'ENOENT' ? null : Promise.reject(error))));
};

test('legacy six-sheet workbook publishes its mapped assets through FormalAssetCatalog', async (context) => {
  const projectRoot = await makeProject(context);
  const workbookPath = path.join(projectRoot, 'legacy-six-sheet.xlsx');
  await writeLegacyWorkbook(workbookPath);

  const result = await registerRealWorkbook({
    projectRoot,
    workbookPath,
    operationId: 'external-legacy-six-sheet'
  });

  const catalog = catalogFor(projectRoot);
  const current = await catalog.readCurrent();
  assert.deepEqual(current.reference, result.publicationReference);
  assert.equal(current.source, 'external');
  assert.deepEqual(current.assets, [
    {
      assetId: 'CHAR-002-EP3',
      category: 'characters',
      assetName: '林舟',
      productionNotes: '黑发青年，雨夜侦察装。',
      scriptSetting: '雾港巡查队的年轻调查员。',
      appearanceCount: null,
      sourceOrder: 1
    },
    {
      assetId: 'PROP-009-EP2',
      category: 'props',
      assetName: '旧铜怀表',
      productionNotes: '表盖有海燕浮雕，链节氧化。',
      scriptSetting: '失踪者遗留的关键线索。',
      appearanceCount: null,
      sourceOrder: 2
    }
  ]);
  assert.deepEqual(await catalog.readRevision(result.publicationReference), current);
});

test('failed registration commit does not leave a half-published formal catalog', async (context) => {
  const projectRoot = await makeProject(context);
  const workbookPath = path.join(projectRoot, 'legacy-transaction-failure.xlsx');
  await writeLegacyWorkbook(workbookPath);

  await assert.rejects(
    registerRealWorkbook({
      projectRoot,
      workbookPath,
      operationId: 'external-transaction-failure',
      transactionalCommit: async () => {
        throw new Error('injected registration commit failure');
      }
    }),
    (error) => error?.code === 'ASSET_REGISTRATION_TRANSACTION_FAILED'
  );

  const catalog = catalogFor(projectRoot);
  assert.equal(await catalog.readCurrent(), null);
});

test('final five-sheet workbook maps optional formal fields without inventing pipeline state', async (context) => {
  const projectRoot = await makeProject(context);
  const workbookPath = path.join(projectRoot, 'final-five-sheet.xlsx');
  await writeFinalWorkbook(workbookPath);

  const result = await registerRealWorkbook({
    projectRoot,
    workbookPath,
    operationId: 'external-final-five-sheet'
  });

  const current = await catalogFor(projectRoot).readCurrent();
  assert.deepEqual(current.reference, result.publicationReference);
  assert.deepEqual(current.assets, [{
    assetId: 'CHR-031-S07',
    category: 'characters',
    assetName: '袁基（雨夜便服）',
    productionNotes: '深色便服被雨水打湿。',
    scriptSetting: '奉命夜访洛阳宫城。',
    appearanceCount: 4,
    sourceOrder: 1
  }]);
  assert.equal(Object.hasOwn(current.assets[0], 'candidateId'), false);
  assert.equal(Object.hasOwn(current.assets[0], 'mergeStatus'), false);
  assert.equal(Object.hasOwn(current.assets[0], 'reviewStatus'), false);
});

test('final production workbook publishes all 415 seasonal assets in canonical category and row order', {
  timeout: 60_000
}, async (context) => {
  const projectRoot = await makeProject(context);
  const result = await registerRealWorkbook({
    projectRoot,
    workbookPath: productionFixturePath,
    operationId: 'external-production-415'
  });

  const current = await catalogFor(projectRoot).readRevision(result.publicationReference);
  assert.equal(current.assets.length, 415);
  assert.deepEqual(
    current.assets.map(({ category }) => category).filter((value, index, values) => value !== values[index - 1]),
    ['characters', 'creatures', 'extras', 'scenes', 'props']
  );
  assert.deepEqual(current.assets.map(({ sourceOrder }) => sourceOrder),
    Array.from({ length: 415 }, (_, index) => index + 1));
  assert.deepEqual(current.assets[0], {
    assetId: 'CHR-001-S07',
    category: 'characters',
    assetName: '袁基（太仆朝会礼服）',
    productionNotes: '四十岁，沉稳克制，深色朝服配玉带，保持全身比例与服饰层次清晰。',
    scriptSetting: null,
    appearanceCount: null,
    sourceOrder: 1
  });
  assert.deepEqual(current.assets.at(-1), {
    assetId: 'PRP-056-S07',
    category: 'props',
    assetName: '道具056',
    productionNotes: '道具056的确定性视觉描述：材质、结构、磨损和尺寸比例均可辨。',
    scriptSetting: null,
    appearanceCount: null,
    sourceOrder: 415
  });
});

test('mixed-format, duplicate, and wrong-typed workbook input fails closed without a publication', async (context) => {
  const projectRoot = await makeProject(context);
  const cases = [
    ['invalid-duplicate-type.xlsx', writeInvalidLegacyWorkbook],
    ['duplicate-optional-header.xlsx', writeDuplicateOptionalHeaderWorkbook],
    ['mixed-layout.xlsx', writeMixedWorkbook]
  ];
  for (const [filename, writeWorkbook] of cases) {
    const workbookPath = path.join(projectRoot, filename);
    await writeWorkbook(workbookPath);
    await assert.rejects(
      registerRealWorkbook({
        projectRoot,
        workbookPath,
        operationId: `reject-${filename}`
      }),
      (error) => error?.code === 'EXTERNAL_ASSET_WORKBOOK_INVALID' && error.status === 422
    );
  }

  const catalog = catalogFor(projectRoot);
  assert.equal(await catalog.readCurrent(), null);
});

test('external import replays the same operation and rejects operation reuse for different input', async (context) => {
  const projectRoot = await makeProject(context);
  const workbookPath = path.join(projectRoot, 'idempotent.xlsx');
  await writeLegacyWorkbook(workbookPath);
  const first = await registerRealWorkbook({
    projectRoot,
    workbookPath,
    operationId: 'external-idempotent-operation'
  });
  const replayed = await registerRealWorkbook({
    projectRoot,
    workbookPath,
    operationId: 'external-idempotent-operation'
  });
  assert.deepEqual(replayed.publicationReference, first.publicationReference);

  const differentWorkbookPath = path.join(projectRoot, 'different-input.xlsx');
  await writeFinalWorkbook(differentWorkbookPath);
  const storage = screenplayStoragePaths(path.join(projectRoot, 'cache', 'screenplay'));
  await writeFile(storage.builtinPromptPreset, `${JSON.stringify({ preset: 'keep' }, null, 2)}\n`);
  await writeFile(storage.promptBranchMatches, `${JSON.stringify({ routes: 'keep' }, null, 2)}\n`);
  const beforeConflict = await compatibilitySnapshot(projectRoot);
  await assert.rejects(
    registerRealWorkbook({
      projectRoot,
      workbookPath: differentWorkbookPath,
      operationId: 'external-idempotent-operation'
    }),
    (error) => error instanceof Error
      && error.code === 'FORMAL_ASSET_OPERATION_CONFLICT'
      && error.status === 409
  );
  await assert.rejects(
    registerRealWorkbook({
      projectRoot,
      workbookPath: differentWorkbookPath,
      operationId: 'external-stale-current-operation'
    }),
    (error) => error instanceof Error
      && error.code === 'FORMAL_ASSET_CURRENT_MISMATCH'
      && error.status === 409
  );
  assert.deepEqual(await compatibilitySnapshot(projectRoot), beforeConflict);

  const current = await catalogFor(projectRoot).readCurrent();
  assert.deepEqual(current.reference, first.publicationReference);
  assert.deepEqual(current.assets.map(({ assetId }) => assetId), ['CHAR-002-EP3', 'PROP-009-EP2']);
});

test('same operation and assets from a different source remains a formal conflict', async (context) => {
  const projectRoot = await makeProject(context);
  const workbookPath = path.join(projectRoot, 'cross-source-conflict.xlsx');
  await writeFinalWorkbook(workbookPath);
  const catalog = catalogFor(projectRoot);
  const internalReference = await catalog.publish({
    source: 'internal',
    assets: [{
      assetId: 'CHR-031-S07', category: 'characters', assetName: '袁基（雨夜便服）',
      productionNotes: '深色便服被雨水打湿。', scriptSetting: '奉命夜访洛阳宫城。',
      appearanceCount: 4, sourceOrder: 1
    }]
  }, null, 'cross-source-operation');
  const beforeConflict = await compatibilitySnapshot(projectRoot);

  await assert.rejects(registerRealWorkbook({
    projectRoot,
    workbookPath,
    operationId: 'cross-source-operation'
  }), (error) => error?.code === 'FORMAL_ASSET_OPERATION_CONFLICT' && error.status === 409);

  assert.deepEqual(await compatibilitySnapshot(projectRoot), beforeConflict);
  const current = await catalog.readCurrent();
  assert.equal(current.source, 'internal');
  assert.deepEqual(current.reference, internalReference);
});

test('catalog storage failure rolls the compatibility projection back exactly', async (context) => {
  const projectRoot = await makeProject(context);
  const workbookPath = path.join(projectRoot, 'catalog-storage-failure.xlsx');
  await writeLegacyWorkbook(workbookPath);
  const storage = screenplayStoragePaths(path.join(projectRoot, 'cache', 'screenplay'));
  await writeFile(storage.builtinPromptPreset, `${JSON.stringify({ preset: 'keep' }, null, 2)}\n`);
  await writeFile(storage.promptBranchMatches, `${JSON.stringify({ routes: 'keep' }, null, 2)}\n`);
  const beforeFailure = await compatibilitySnapshot(projectRoot);
  await rm(storage.formalAssetCatalog, { recursive: true });
  await writeFile(storage.formalAssetCatalog, 'not-a-directory');

  await assert.rejects(registerRealWorkbook({
    projectRoot,
    workbookPath,
    operationId: 'external-storage-failure'
  }));

  assert.deepEqual(await compatibilitySnapshot(projectRoot), beforeFailure);
});

test('a crash after compatibility commit remains fail-closed and recovers the formal publication', async (context) => {
  const projectRoot = await makeProject(context);
  const workbookPath = path.join(projectRoot, 'crash-window.xlsx');
  await writeLegacyWorkbook(workbookPath);
  let interruptAfterCommit = true;

  await assert.rejects(registerRealWorkbook({
    projectRoot,
    workbookPath,
    operationId: 'external-crash-recovery',
    transactionalCommit: async (...args) => {
      await transactionalCommitJson(...args);
      if (interruptAfterCommit) {
        interruptAfterCommit = false;
        throw new Error('simulated process exit after compatibility commit');
      }
    }
  }));

  const interrupted = await createWorkbenchSnapshotReader(projectRoot).getSnapshot();
  assert.equal(interrupted.pipeline.externalAssetRegistration ?? null, null);
  assert.ok(interrupted.warnings.includes('EXTERNAL_ASSET_PUBLICATION_RECOVERY_REQUIRED'));
  assert.equal(await catalogFor(projectRoot).readCurrent(), null);

  const recovered = await registerRealWorkbook({
    projectRoot,
    workbookPath,
    operationId: 'external-crash-recovery'
  });
  assert.deepEqual((await catalogFor(projectRoot).readCurrent()).reference, recovered.publicationReference);
});

test('a crash before conflict rollback recovers the previous compatibility projection', async (context) => {
  const projectRoot = await makeProject(context);
  const originalPath = path.join(projectRoot, 'conflict-original.xlsx');
  const conflictingPath = path.join(projectRoot, 'conflict-new.xlsx');
  await writeLegacyWorkbook(originalPath);
  await writeFinalWorkbook(conflictingPath);
  const first = await registerRealWorkbook({
    projectRoot,
    workbookPath: originalPath,
    operationId: 'external-conflict-crash'
  });
  const beforeConflict = await compatibilitySnapshot(projectRoot);

  await assert.rejects(registerRealWorkbook({
    projectRoot,
    workbookPath: conflictingPath,
    operationId: 'external-conflict-crash',
    transactionalCommit: async (cacheRoot, kind, values, options) => {
      if (kind === 'external_asset_publication_rollback') {
        throw new Error('simulated process exit before conflict rollback');
      }
      return transactionalCommitJson(cacheRoot, kind, values, options);
    }
  }), (error) => error?.code === 'ASSET_REGISTRATION_PUBLICATION_ROLLBACK_FAILED');

  const interrupted = await createWorkbenchSnapshotReader(projectRoot).getSnapshot();
  assert.ok(interrupted.warnings.includes('EXTERNAL_ASSET_PUBLICATION_RECOVERY_REQUIRED'));
  const recovered = await registerRealWorkbook({
    projectRoot,
    workbookPath: originalPath,
    operationId: 'external-conflict-crash'
  });

  assert.deepEqual(recovered.publicationReference, first.publicationReference);
  assert.deepEqual(await compatibilitySnapshot(projectRoot), beforeConflict);
  assert.deepEqual((await catalogFor(projectRoot).readCurrent()).reference, first.publicationReference);
});
