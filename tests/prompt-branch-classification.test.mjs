import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  mkdir,
  mkdtemp,
  lstat,
  readFile,
  readdir,
  rm,
  writeFile
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createPromptBranchClassificationSession,
  PromptBranchClassificationError,
  runFixedBuildQueue
} from '../src/server/prompt-branch-classification.mjs';
import {
  pageSchema,
  validateBaseQueue
} from '../src/server/prompt-branch-classification/contracts.mjs';
import { prepareClassificationOperation } from '../src/server/prompt-branch-classification/recovery.mjs';
import { createPromptBranchSdkRunner } from '../src/server/prompt-branch-classification/sdk-runner.mjs';
import {
  canonicalSha256,
  runWithProjectExecutionContext
} from '../engine/scripts/lib/pipeline_runtime.mjs';

const CATALOG_FINGERPRINT = 'a'.repeat(64);
const REGISTRY_FINGERPRINT = 'b'.repeat(64);
const SNAPSHOT_BATCH_FINGERPRINT = 'c'.repeat(64);
const SNAPSHOT_RUN_ID = `builtin-run-${'d'.repeat(32)}`;
const SHEETS = ['角色', '生物', '群演', '场景', '道具'];
const fingerprintFor = (value) => createHash('sha256').update(value, 'utf8').digest('hex');

const screenplayRoot = (root) => path.join(root, 'cache', 'screenplay');
const queuePath = (root) => path.join(screenplayRoot(root), '出图队列.json');
const progressPath = (root) => path.join(screenplayRoot(root), '出图进度.json');
const matchingPath = (root) => path.join(screenplayRoot(root), '提示词分支匹配.json');
const checkpointPath = (root) => path.join(screenplayRoot(root), '.提示词分支分类.checkpoint.json');
const referenceAnalysisPath = (root) => path.join(screenplayRoot(root), 'reference-analysis.v1.json');

const writeJson = (target, value) => writeFile(target, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
const readJson = async (target) => JSON.parse(await readFile(target, 'utf8'));

const makeProjectRoot = async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-prompt-branch-'));
  await Promise.all([
    mkdir(screenplayRoot(root), { recursive: true }),
    mkdir(path.join(root, 'scripts', 'commands'), { recursive: true }),
    mkdir(path.join(root, 'scripts', 'pipeline'), { recursive: true }),
    mkdir(path.join(root, 'scripts', 'lib'), { recursive: true }),
    mkdir(path.join(root, 'assets', '图片生成', 'prompts'), { recursive: true })
  ]);
  await Promise.all([
    writeFile(path.join(root, 'scripts', 'commands', 'node.ps1'), '# fixed runner\n', 'utf8'),
    writeFile(path.join(root, 'scripts', 'pipeline', 'build_image_queue.mjs'), '// fixed builder\n', 'utf8'),
    writeFile(path.join(root, 'scripts', 'lib', 'prompt_catalog.mjs'), '// fixed catalog parser\n', 'utf8'),
    writeJson(path.join(root, 'assets', '图片生成', 'prompts', 'catalog.json'), { version: 1 })
  ]);
  return root;
};

const makeBaseQueue = (items = [{
  key: '场景:SCENE-001',
  sheetName: '场景',
  assetName: '高速公路',
  productionNotes: '夜间的现代高速公路，远处有冷色科技城市灯光。'
}]) => {
  const confirmedAt = '2026-08-20T00:00:00.000Z';
  const normalizedItems = items.map((item) => ({
    ...item,
    assetFingerprint: item.assetFingerprint ?? fingerprintFor(`asset:${item.key}`),
    assetInputFingerprint: item.assetInputFingerprint ?? fingerprintFor(`asset-input:${item.key}`),
    inputFingerprint: item.inputFingerprint ?? fingerprintFor(`input:${item.key}`)
  }));
  return {
    version: 4,
    candidateSnapshot: {
      version: 1,
      runId: SNAPSHOT_RUN_ID,
      batchFingerprint: SNAPSHOT_BATCH_FINGERPRINT,
      candidateFingerprint: 'f'.repeat(64)
    },
    preparationScope: {
      version: 1,
      batchConfirmedAt: confirmedAt,
      itemKeys: normalizedItems.map(({ key }) => key),
      hasMore: false,
      cursor: normalizedItems.length,
      candidateFingerprint: 'f'.repeat(64)
    },
    builtinPromptBatch: {
      styleId: 'cg',
      confirmedAt,
      enabledSheets: [...SHEETS],
      routeFingerprintsBySheet: Object.fromEntries(
        SHEETS.map((sheet) => [sheet, fingerprintFor(`route:${sheet}`)])
      ),
      referencesBySheet: Object.fromEntries(SHEETS.map((sheet) => [sheet, []])),
      referenceModeBySheet: Object.fromEntries(SHEETS.map((sheet) => [sheet, 'style']))
    },
    items: normalizedItems
  };
};

const classificationInputsFor = (queue = makeBaseQueue()) => ({
  classificationScope: queue.preparationScope,
  candidateSnapshotReference: {
    version: 1,
    runId: queue.candidateSnapshot.runId,
    batchConfirmedAt: queue.preparationScope.batchConfirmedAt,
    batchFingerprint: queue.candidateSnapshot.batchFingerprint,
    candidateFingerprint: queue.candidateSnapshot.candidateFingerprint,
    scopeStartCursor: 0
  }
});

const makeCatalogApi = (modules = []) => {
  const loaded = {
    catalog: {
      enums: {
        styles: ['anime', 'cg', 'live-action'],
        assets: ['character', 'creature', 'crowd', 'scene', 'prop'],
        referenceModes: ['none', 'style', 'subject']
      },
      legacyNames: {
        styles: { anime: '二次元', cg: 'CG', 'live-action': '真人' },
        assets: {
          character: '角色', creature: '生物', crowd: '群演', scene: '场景', prop: '道具'
        },
        referenceModes: { none: '无参考图', style: '风格参考', subject: '主体参考' }
      }
    },
    conditionModules: { modules }
  };
  return {
    loaded,
    catalogFingerprint: CATALOG_FINGERPRINT,
    conditionRegistryFingerprint: REGISTRY_FINGERPRINT,
    resolveSelectedConditionModules(_loaded, selectedIds, context) {
      const selected = selectedIds.map((id) => {
        const module = modules.find((candidate) => candidate.id === id);
        if (!module) throw new Error('unknown module');
        if (!module.scope.styles.includes(context.style)
          || !module.scope.assets.includes(context.asset)
          || !module.scope.referenceModes.includes(context.referenceMode)) {
          throw new Error('module is outside the current route');
        }
        return module;
      });
      if (new Set(selected.map(({ family }) => family)).size !== selected.length) {
        throw new Error('same-family conflict');
      }
      return selected;
    }
  };
};

const makeModule = ({
  id = 'scene.environment.highway', family = 'scene.environment', asset = 'scene',
  referenceMode = 'none'
} = {}) => ({
  id,
  displayName: '高速公路',
  family,
  scope: { styles: ['cg'], assets: [asset], referenceModes: [referenceMode] },
  classifier: {
    definition: '制作说明明确描述现代高速公路时选择。',
    selectionPolicy: '仅在语义明确时选择。',
    controlDimensions: ['environment'],
    tieBreak: '优先最具体的场景分支。',
    noDefault: true
  }
});

const makeBuildQueue = ({
  baseQueue,
  failFinal = false,
  inspectFinalBaseline = null,
  mutateProgress = true
} = {}) => {
  let invocation = 0;
  return async ({ projectRoot }) => {
    invocation += 1;
    if (invocation === 1) {
      await writeJson(queuePath(projectRoot), baseQueue);
      if (mutateProgress) await writeJson(progressPath(projectRoot), { stage: 'base-build' });
      return;
    }
    if (failFinal) throw new Error('formal final queue validation failed');
    if (inspectFinalBaseline) await inspectFinalBaseline(projectRoot);
    const matching = await readJson(matchingPath(projectRoot));
    await writeJson(queuePath(projectRoot), {
      ...baseQueue,
      conditionMatching: {
        version: 3,
        owner: 'screenplay-pipeline',
        catalogFingerprint: matching.catalogFingerprint,
        conditionRegistryFingerprint: matching.conditionRegistryFingerprint,
        bindingFingerprint: canonicalSha256(matching.binding)
      },
      classificationFailures: matching.classificationFailures,
      items: baseQueue.items.map((item) => {
        const assignment = matching.items[item.key];
        if (!assignment) return { ...item };
        const prompt = `final prompt for ${item.key}`;
        return {
          ...item,
          ...assignment,
          builtinRequest: {
            version: 1,
            prompt,
            promptFingerprint: fingerprintFor(JSON.stringify({ version: 1, prompt })),
            referenceSnapshots: []
          }
        };
      })
    });
    if (mutateProgress) await writeJson(progressPath(projectRoot), { stage: 'final-build' });
  };
};

const assertSessionArtifactsRemoved = async (root) => {
  const names = await readdir(screenplayRoot(root));
  assert.equal(names.some((name) => name.startsWith('.提示词分支分类')
    && name !== path.basename(checkpointPath(root))), false);
};

test('SDK cancellation preserves saved semantic checkpoints and resume commits only unfinished assets', async (context) => {
  const root = await makeProjectRoot();
  context.after(() => rm(root, { recursive: true, force: true }));
  const baseQueue = makeBaseQueue([1, 2].map((index) => ({
    key: `场景:SCENE-00${index}`, sheetName: '场景', assetName: `公路${index}`, productionNotes: '夜间高速公路'
  })));
  const module = makeModule();
  let token = 0;
  const createSession = () => createPromptBranchClassificationSession(root, {
    createToken: () => `classification-sdk-resume-000${++token}`,
    loadCatalog: async () => makeCatalogApi([module]),
    runBuildQueue: makeBuildQueue({ baseQueue })
  });
  const dispatched = [];
  const runner = createPromptBranchSdkRunner({
    pageConcurrency: 1, assertRuntimeAvailable: async () => {},
    readRuntimeConfig: async () => ({}),
    createCodex: async () => ({ startThread: () => ({ runStreamed: async (input) => {
      const payload = JSON.parse(input[0].text.split('\n').at(-1));
      dispatched.push(payload.items[0].key);
      return { events: (async function* () {
        yield { type: 'thread.started', thread_id: 'sdk-checkpoint-test' };
        yield { type: 'turn.started' };
        yield { type: 'item.completed', item: { id: 'json', type: 'agent_message', text: JSON.stringify({
          selectedConditionModuleIds: [module.id], placeholderValues: {}
        }) } };
        yield { type: 'turn.completed' };
      })() };
    } }) })
  });
  const controller = new AbortController();
  const first = await createSession();
  await assert.rejects(runner.run({ session: { ...first,
    savePageResult: async (...args) => {
      const saved = await first.savePageResult(...args);
      controller.abort();
      return saved;
    }
  }, signal: controller.signal }), { code: 'CODEX_CLASSIFICATION_ABORTED' });
  await first.rollback();
  assert.equal((await readJson(checkpointPath(root))).items.length, 1);
  const second = await createSession();
  assert.deepEqual(second.pendingPages.map((p) => p.items[0].key), ['场景:SCENE-002']);
  const result = await runner.run({ session: second });
  await second.commit(result.pageResults, result.failures);
  assert.deepEqual(dispatched, ['场景:SCENE-001', '场景:SCENE-002']);
  const matching = await readJson(matchingPath(root));
  assert.equal(Object.keys(matching.items).length, 2);
  assert.deepEqual(matching.items['场景:SCENE-001'].selectedConditionModuleIds, [module.id]);
  assert.deepEqual(matching.items['场景:SCENE-002'].selectedConditionModuleIds, [module.id]);
  await assertSessionArtifactsRemoved(root);
});

test('base queue contract requires strict scope stages and all identity fingerprints', () => {
  const catalog = makeCatalogApi().loaded.catalog;
  const queue = makeBaseQueue();
  const validated = validateBaseQueue(queue, catalog);
  assert.equal(validated.items[0].assetFingerprint, queue.items[0].assetFingerprint);
  assert.equal(validated.items[0].assetInputFingerprint, queue.items[0].assetInputFingerprint);
  assert.equal(validated.items[0].sourceInputFingerprint, queue.items[0].inputFingerprint);

  for (const field of ['assetFingerprint', 'assetInputFingerprint', 'inputFingerprint']) {
    const missing = structuredClone(queue);
    delete missing.items[0][field];
    assert.throws(
      () => validateBaseQueue(missing, catalog),
      (error) => error instanceof PromptBranchClassificationError
        && error.code === 'BASE_QUEUE_INVALID'
        && /资产、资产输入或任务输入指纹/u.test(error.message),
      field
    );
  }

  const missingRoute = structuredClone(queue);
  delete missingRoute.builtinPromptBatch.routeFingerprintsBySheet['场景'];
  assert.throws(
    () => validateBaseQueue(missingRoute, catalog),
    (error) => error instanceof PromptBranchClassificationError
      && error.code === 'BUILTIN_PROMPT_BATCH_INVALID'
      && /路由指纹/u.test(error.message)
  );

  const dualScope = structuredClone(queue);
  dualScope.activeScope = { ...dualScope.preparationScope, version: 2 };
  assert.throws(
    () => validateBaseQueue(dualScope, catalog),
    (error) => error instanceof PromptBranchClassificationError
      && error.code === 'BASE_QUEUE_INVALID'
      && /只能包含 preparationScope v1/u.test(error.message)
  );

  const finalQueue = structuredClone(queue);
  finalQueue.version = 5;
  finalQueue.activeScope = { ...finalQueue.preparationScope, version: 2 };
  delete finalQueue.preparationScope;
  assert.equal(validateBaseQueue(finalQueue, catalog).scope.version, 2);
  finalQueue.preparationScope = { ...finalQueue.activeScope, version: 1 };
  assert.throws(
    () => validateBaseQueue(finalQueue, catalog),
    /只能包含 activeScope v2/u
  );
});

test('single-item classification schema binds exact candidates and Prompt placeholder coordinates', () => {
  const firstMarker = '【由 Agent 根据制作说明填写主体】';
  const secondMarker = '【由 Agent 根据制作说明填写色调】';
  const schema = pageSchema([{
    key: '场景:SCENE-006-EP4',
    candidates: [{ id: 'scene.interior' }, { id: 'scene.exterior' }],
    placeholderPlan: [
      { field: 'Primary request', occurrence: 1, marker: firstMarker },
      { field: 'Color/tonality', occurrence: 1, marker: secondMarker }
    ]
  }]);
  const assignment = schema.properties.assignments.items;
  const placeholders = assignment.properties.placeholderValues;
  assert.deepEqual(schema.properties.completed.enum, [true]);
  assert.deepEqual(assignment.properties.key.enum, ['场景:SCENE-006-EP4']);
  assert.deepEqual(assignment.properties.selectedConditionModuleIds.items.enum, [
    'scene.interior', 'scene.exterior'
  ]);
  assert.equal(placeholders.minItems, 2);
  assert.equal(placeholders.maxItems, 2);
  assert.deepEqual(placeholders.items.properties.field.enum, ['Primary request', 'Color/tonality']);
  assert.deepEqual(placeholders.items.properties.occurrence.enum, [1]);
  assert.deepEqual(placeholders.items.properties.marker.enum, [firstMarker, secondMarker]);

  const noCandidates = pageSchema([{
    key: '场景:SCENE-007-EP4', candidates: [], placeholderPlan: []
  }]);
  assert.equal(
    noCandidates.properties.assignments.items.properties.selectedConditionModuleIds.maxItems,
    0
  );
  assert.equal(
    noCandidates.properties.assignments.items.properties.placeholderValues.maxItems,
    0
  );
});

test('fixed queue builder binds the project Prompt Catalog into the child environment', async () => {
  const projectRoot = path.resolve('D:/project-fixture');
  const catalogPath = path.join(projectRoot, 'assets', '图片生成', 'prompts', 'catalog.json');
  let childOptions;
  await runWithProjectExecutionContext({
    executionId: `execution-${'1'.repeat(32)}`,
    owner: 'pipeline'
  }, () => runFixedBuildQueue({
    projectRoot,
    nodeRunner: path.resolve('D:/software/scripts/commands/node.ps1'),
    buildScript: path.resolve('D:/software/scripts/pipeline/build_image_queue.mjs'),
    catalogPath,
    signal: null,
    spawnImpl(_executable, _arguments, options) {
      childOptions = options;
      const child = new EventEmitter();
      child.stdout = { resume() {} };
      child.stderr = { resume() {} };
      queueMicrotask(() => child.emit('close', 0));
      return child;
    }
  }));

  assert.equal(childOptions.env.KA_PROJECT_PROMPT_CATALOG, catalogPath);
  assert.equal(childOptions.env.KA_PROJECT_EXECUTION_ID, `execution-${'1'.repeat(32)}`);
});

test('fixed queue builder waits for Windows process-tree termination before reporting cancellation', async () => {
  const controller = new AbortController();
  const child = new EventEmitter();
  child.pid = 4321;
  child.stdout = { resume() {} };
  child.stderr = { resume() {} };
  const killer = new EventEmitter();
  const terminations = [];
  let settled = false;
  const result = runFixedBuildQueue({
    projectRoot: path.resolve('D:/project-fixture'),
    nodeRunner: path.resolve('D:/software/scripts/commands/node.ps1'),
    buildScript: path.resolve('D:/software/scripts/pipeline/build_image_queue.mjs'),
    catalogPath: path.resolve('D:/project-fixture/catalog.json'),
    signal: controller.signal,
    spawnImpl: () => child,
    terminateProcessTree(selected, options) {
      terminations.push({ selected, options });
      return killer;
    }
  }).then(
    () => ({ error: null }),
    (error) => ({ error })
  ).finally(() => { settled = true; });

  controller.abort(new Error('cancel test'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(terminations.length, 1);
  assert.equal(terminations[0].selected, child);
  assert.deepEqual(terminations[0].options, { force: true });
  assert.equal(settled, false);

  killer.emit('close', 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  child.emit('close', null, 'SIGKILL');
  const outcome = await result;
  assert.equal(outcome.error?.code, 'CLASSIFICATION_INTERRUPTED');
  assert.equal(settled, true);
});

const validatedSelection = (session, page, selectedConditionModuleIds) => session.validatePageResult(page, {
  completed: true,
  action: 'classify-prompt-branches',
  summary: 'validated test selection',
  assignments: [{ key: page.items[0].key, selectedConditionModuleIds }]
});

test('fixed queue builder inherits only the active project execution id', async (context) => {
  const root = await makeProjectRoot();
  context.after(() => rm(root, { recursive: true, force: true }));
  const executionId = `execution-${'c'.repeat(32)}`;
  const previousExecutionId = process.env.KA_PROJECT_EXECUTION_ID;
  const previousSecret = process.env.PRIVATE_CHILD_SECRET;
  process.env.KA_PROJECT_EXECUTION_ID = `execution-${'d'.repeat(32)}`;
  process.env.PRIVATE_CHILD_SECRET = 'must-not-leak';
  let spawnOptions;
  try {
    const session = await runWithProjectExecutionContext(
      { executionId, owner: 'pipeline' },
      () => createPromptBranchClassificationSession(root, {
        ...classificationInputsFor(),
        createToken: () => 'classification-env-0001',
        loadCatalog: async () => makeCatalogApi([]),
        spawnImpl: (_executable, _arguments, options) => {
          spawnOptions = options;
          const child = new EventEmitter();
          child.stdout = { resume() {} };
          child.stderr = { resume() {} };
          setImmediate(async () => {
            try {
              await writeJson(queuePath(root), makeBaseQueue());
              child.emit('close', 0);
            } catch (error) { child.emit('error', error); }
          });
          return child;
        }
      })
    );
    await session.rollback();
  } finally {
    if (previousExecutionId === undefined) delete process.env.KA_PROJECT_EXECUTION_ID;
    else process.env.KA_PROJECT_EXECUTION_ID = previousExecutionId;
    if (previousSecret === undefined) delete process.env.PRIVATE_CHILD_SECRET;
    else process.env.PRIVATE_CHILD_SECRET = previousSecret;
  }
  assert.equal(spawnOptions.env.KA_PROJECT_EXECUTION_ID, executionId);
  assert.equal(Object.hasOwn(spawnOptions.env, 'PRIVATE_CHILD_SECRET'), false);
});

test('fixed queue builder does not restore execution context from ambient process state', async (context) => {
  const root = await makeProjectRoot();
  context.after(() => rm(root, { recursive: true, force: true }));
  const executionId = `execution-${'e'.repeat(32)}`;
  const previousExecutionId = process.env.KA_PROJECT_EXECUTION_ID;
  const previousSecret = process.env.PRIVATE_CHILD_SECRET;
  process.env.KA_PROJECT_EXECUTION_ID = executionId;
  process.env.PRIVATE_CHILD_SECRET = 'must-not-leak';
  let spawnOptions;
  try {
    const session = await createPromptBranchClassificationSession(root, {
      ...classificationInputsFor(),
      createToken: () => 'classification-inherited-env-0001',
      loadCatalog: async () => makeCatalogApi([]),
      spawnImpl: (_executable, _arguments, options) => {
        spawnOptions = options;
        const child = new EventEmitter();
        child.stdout = { resume() {} };
        child.stderr = { resume() {} };
        setImmediate(async () => {
          try {
            await writeJson(queuePath(root), makeBaseQueue());
            child.emit('close', 0);
          } catch (error) { child.emit('error', error); }
        });
        return child;
      }
    });
    await session.rollback();
  } finally {
    if (previousExecutionId === undefined) delete process.env.KA_PROJECT_EXECUTION_ID;
    else process.env.KA_PROJECT_EXECUTION_ID = previousExecutionId;
    if (previousSecret === undefined) delete process.env.PRIVATE_CHILD_SECRET;
    else process.env.PRIVATE_CHILD_SECRET = previousSecret;
  }
  assert.equal(Object.hasOwn(spawnOptions.env, 'KA_PROJECT_EXECUTION_ID'), false);
  assert.equal(Object.hasOwn(spawnOptions.env, 'PRIVATE_CHILD_SECRET'), false);
});

test('fixed queue builder rejects an invalid inherited execution id', async (context) => {
  const root = await makeProjectRoot();
  context.after(() => rm(root, { recursive: true, force: true }));
  const previousExecutionId = process.env.KA_PROJECT_EXECUTION_ID;
  process.env.KA_PROJECT_EXECUTION_ID = 'execution-not-valid';
  let spawnOptions;
  try {
    const session = await createPromptBranchClassificationSession(root, {
      ...classificationInputsFor(),
      createToken: () => 'classification-invalid-env-0001',
      loadCatalog: async () => makeCatalogApi([]),
      spawnImpl: (_executable, _arguments, options) => {
        spawnOptions = options;
        const child = new EventEmitter();
        child.stdout = { resume() {} };
        child.stderr = { resume() {} };
        setImmediate(async () => {
          try {
            await writeJson(queuePath(root), makeBaseQueue());
            child.emit('close', 0);
          } catch (error) { child.emit('error', error); }
        });
        return child;
      }
    });
    await session.rollback();
  } finally {
    if (previousExecutionId === undefined) delete process.env.KA_PROJECT_EXECUTION_ID;
    else process.env.KA_PROJECT_EXECUTION_ID = previousExecutionId;
  }
  assert.equal(Object.hasOwn(spawnOptions.env, 'KA_PROJECT_EXECUTION_ID'), false);
});

test('classification commits strict matching and rebuilds the formal final queue', async (context) => {
  const root = await makeProjectRoot();
  context.after(() => rm(root, { recursive: true, force: true }));
  const baseQueue = makeBaseQueue();
  const module = makeModule();
  const session = await createPromptBranchClassificationSession(root, {
    createToken: () => 'classification-success-0001',
    loadCatalog: async () => makeCatalogApi([module]),
    runBuildQueue: makeBuildQueue({ baseQueue })
  });

  assert.equal(session.totalItems, 1);
  assert.equal(session.automaticCount, 0);
  assert.equal(session.pages.length, 1);
  assert.equal(session.pages[0].count, 1);
  assert.equal(session.pages[0].relativeRequestPath.startsWith('cache/'), true);
  assert.equal(session.pages[0].outputSchema.additionalProperties, false);
  assert.equal(
    Object.hasOwn(
      session.pages[0].outputSchema.properties.assignments.items.properties.selectedConditionModuleIds,
      'uniqueItems'
    ),
    false
  );

  assert.throws(
    () => session.validatePageResult(session.pages[0], {
      completed: true,
      action: 'classify-prompt-branches',
      summary: 'duplicate selection',
      assignments: [{
        key: '鍦烘櫙:SCENE-001',
        selectedConditionModuleIds: [module.id, module.id]
      }]
    }),
    (error) => error instanceof PromptBranchClassificationError
      && error.code === 'INVALID_CLASSIFICATION_RESULT'
  );

  assert.throws(
    () => session.validatePageResult(session.pages[0], {
      completed: true,
      action: 'classify-prompt-branches',
      summary: 'invalid selection',
      assignments: [{
        key: '场景:SCENE-001',
        selectedConditionModuleIds: ['not-a-candidate']
      }]
    }),
    (error) => error instanceof PromptBranchClassificationError
      && error.code === 'INVALID_CLASSIFICATION_RESULT'
  );

  const validated = session.validatePageResult(session.pages[0], {
    completed: true,
    action: 'classify-prompt-branches',
    summary: 'one explicit highway branch selected',
    assignments: [{
      key: '场景:SCENE-001',
      selectedConditionModuleIds: [module.id]
    }]
  });
  const receipt = await session.commit([validated]);

  assert.deepEqual(receipt, {
    processedCount: 1,
    semanticPageCount: 1,
    classificationFailureCount: 0
  });
  assert.equal(session.committed, true);
  assert.deepEqual(await readJson(matchingPath(root)), {
    version: 3,
    catalogFingerprint: CATALOG_FINGERPRINT,
    conditionRegistryFingerprint: REGISTRY_FINGERPRINT,
    binding: {
      version: 1,
      candidateSnapshot: baseQueue.candidateSnapshot,
      activeScope: { ...baseQueue.preparationScope, version: 2 }
    },
    items: {
      '场景:SCENE-001': {
        selectedConditionModuleIds: [module.id],
        placeholderValues: []
      }
    },
    classificationFailures: []
  });
  const finalQueue = await readJson(queuePath(root));
  assert.deepEqual(finalQueue.items[0].selectedConditionModuleIds, [module.id]);
  await assertSessionArtifactsRemoved(root);
});

test('a page classification failure commits as an explicit non-cacheable XOR result', async (context) => {
  const root = await makeProjectRoot();
  context.after(() => rm(root, { recursive: true, force: true }));
  const baseQueue = makeBaseQueue([
    {
      key: '场景:SCENE-001', sheetName: '场景', assetName: '高速公路',
      productionNotes: '夜间的现代高速公路。'
    },
    {
      key: '场景:SCENE-002', sheetName: '场景', assetName: '高架桥',
      productionNotes: '城市中心的高架桥。'
    }
  ]);
  const module = makeModule();
  const session = await createPromptBranchClassificationSession(root, {
    createToken: () => 'classification-failure-0001',
    loadCatalog: async () => makeCatalogApi([module]),
    runBuildQueue: makeBuildQueue({ baseQueue })
  });
  const first = session.pages.find((page) => page.items[0].key === '场景:SCENE-001');
  const saved = await session.savePageResult(
    first,
    validatedSelection(session, first, [module.id])
  );

  const receipt = await session.commit([saved], [{
    version: 1,
    kind: 'page',
    key: '场景:SCENE-002',
    outcome: 'classification_failed',
    code: 'future-lowercase-code',
    message: 'must not be persisted',
    retryCount: 1
  }]);

  assert.deepEqual(receipt, {
    processedCount: 2,
    semanticPageCount: 2,
    classificationFailureCount: 1
  });
  const matching = await readJson(matchingPath(root));
  assert.deepEqual(Object.keys(matching.items), ['场景:SCENE-001']);
  assert.deepEqual(matching.classificationFailures, [{
    key: '场景:SCENE-002',
    reasonCode: 'CLASSIFICATION_FAILED'
  }]);
  assert.equal(JSON.stringify(matching).includes('must not be persisted'), false);
  const finalQueue = await readJson(queuePath(root));
  const failedItem = finalQueue.items.find(({ key }) => key === '场景:SCENE-002');
  assert.equal(Object.hasOwn(failedItem, 'selectedConditionModuleIds'), false);
  assert.equal(Object.hasOwn(failedItem, 'builtinRequest'), false);
  const checkpoint = await readJson(checkpointPath(root));
  assert.deepEqual(checkpoint.items.map(({ key }) => key), ['场景:SCENE-001']);
});

test('final classification rebuild reuses the transaction-start queue and progress baseline', async (context) => {
  const root = await makeProjectRoot();
  context.after(() => rm(root, { recursive: true, force: true }));
  const originalQueue = { version: 5, marker: 'original-final-queue' };
  const originalProgress = {
    version: 3,
    routingFingerprint: 'previous-routing',
    items: {
      '场景:SCENE-001': { status: 'completed', backend: 'builtin', outputPath: '旧输出.png' }
    }
  };
  await Promise.all([
    writeJson(queuePath(root), originalQueue),
    writeJson(progressPath(root), originalProgress)
  ]);
  let inspected = false;
  const baseQueue = makeBaseQueue();
  const session = await createPromptBranchClassificationSession(root, {
    createToken: () => 'classification-progress-reuse-0001',
    loadCatalog: async () => makeCatalogApi([]),
    runBuildQueue: makeBuildQueue({
      baseQueue,
      inspectFinalBaseline: async (projectRoot) => {
        inspected = true;
        assert.deepEqual(await readJson(queuePath(projectRoot)), originalQueue);
        assert.deepEqual(await readJson(progressPath(projectRoot)), originalProgress);
      }
    })
  });

  await session.commit([]);
  assert.equal(inspected, true);
});

test('each semantic queue item is isolated in its own Agent request', async (context) => {
  const root = await makeProjectRoot();
  context.after(() => rm(root, { recursive: true, force: true }));
  const baseQueue = makeBaseQueue([
    {
      key: '场景:SCENE-001', sheetName: '场景', assetName: '高速公路',
      productionNotes: '夜间的现代高速公路。'
    },
    {
      key: '场景:SCENE-002', sheetName: '场景', assetName: '高架桥',
      productionNotes: '城市中心的高架桥。'
    }
  ]);
  const session = await createPromptBranchClassificationSession(root, {
    createToken: () => 'classification-isolation-0001',
    loadCatalog: async () => makeCatalogApi([makeModule()]),
    runBuildQueue: makeBuildQueue({ baseQueue })
  });

  assert.equal(session.pages.length, 2);
  assert.deepEqual(session.pages.map(({ count }) => count), [1, 1]);
  assert.deepEqual(session.pages.map(({ items }) => items.map(({ key }) => key)), [
    ['场景:SCENE-001'],
    ['场景:SCENE-002']
  ]);
  await session.rollback();
  await assertSessionArtifactsRemoved(root);
});

test('validated single-item results survive interruption and resume only missing pages', async (context) => {
  const root = await makeProjectRoot();
  context.after(() => rm(root, { recursive: true, force: true }));
  const module = makeModule();
  const baseQueue = makeBaseQueue(['高速公路', '高架桥', '收费站'].map((assetName, index) => ({
    key: `场景:SCENE-00${index + 1}`,
    sheetName: '场景', assetName, productionNotes: `${assetName}的明确制作说明。`
  })));
  const createSession = (token) => createPromptBranchClassificationSession(root, {
    createToken: () => token,
    loadCatalog: async () => makeCatalogApi([module]),
    runBuildQueue: makeBuildQueue({ baseQueue })
  });

  const interrupted = await createSession('classification-checkpoint-0001');
  await Promise.all(interrupted.pages.slice(0, 2).map((page) => (
    interrupted.savePageResult(page, validatedSelection(interrupted, page, [module.id]))
  )));
  await interrupted.rollback();
  assert.equal((await readJson(checkpointPath(root))).items.length, 2);

  const resumed = await createSession('classification-checkpoint-0002');
  assert.equal(resumed.completedPageCount, 2);
  assert.deepEqual(resumed.pendingPages.map(({ page }) => page), [3]);
  await resumed.savePageResult(
    resumed.pendingPages[0],
    validatedSelection(resumed, resumed.pendingPages[0], [module.id])
  );
  await resumed.commit();
  assert.deepEqual(
    Object.values((await readJson(matchingPath(root))).items)
      .map(({ selectedConditionModuleIds }) => selectedConditionModuleIds),
    [[module.id], [module.id], [module.id]]
  );
  assert.equal((await readJson(checkpointPath(root))).items.length, 3);
});

test('a changed classification input invalidates only the corresponding persisted item', async (context) => {
  const root = await makeProjectRoot();
  context.after(() => rm(root, { recursive: true, force: true }));
  const module = makeModule();
  const originalQueue = makeBaseQueue([
    { key: '场景:SCENE-001', sheetName: '场景', assetName: '高速公路', productionNotes: '高速公路。' },
    { key: '场景:SCENE-002', sheetName: '场景', assetName: '高架桥', productionNotes: '高架桥。' }
  ]);
  const interrupted = await createPromptBranchClassificationSession(root, {
    createToken: () => 'classification-fingerprint-0001',
    loadCatalog: async () => makeCatalogApi([module]),
    runBuildQueue: makeBuildQueue({ baseQueue: originalQueue })
  });
  await Promise.all(interrupted.pages.map((page) => interrupted.savePageResult(
    page, validatedSelection(interrupted, page, [module.id])
  )));
  await interrupted.rollback();

  const changedQueue = makeBaseQueue([
    { ...originalQueue.items[0], productionNotes: '已修改的制作说明。' },
    originalQueue.items[1]
  ]);
  const restarted = await createPromptBranchClassificationSession(root, {
    createToken: () => 'classification-fingerprint-0002',
    loadCatalog: async () => makeCatalogApi([module]),
    runBuildQueue: makeBuildQueue({ baseQueue: changedQueue })
  });
  assert.equal(restarted.completedPageCount, 1);
  assert.deepEqual(restarted.pendingPages.map(({ page }) => page), [1]);
  await restarted.rollback();
});

test('classification cache survives successful selected-category switches', async (context) => {
  const root = await makeProjectRoot();
  context.after(() => rm(root, { recursive: true, force: true }));
  const characterModule = makeModule({
    id: 'character.presentation.standard', family: 'character.presentation', asset: 'character'
  });
  const sceneModule = makeModule();
  const items = [
    { key: '角色:CHAR-001', sheetName: '角色', assetName: '林默', productionNotes: '林默角色立绘。' },
    { key: '场景:SCENE-001', sheetName: '场景', assetName: '高架桥', productionNotes: '高架桥场景。' }
  ];
  const scopedQueue = (enabledSheets) => {
    const queue = makeBaseQueue(items);
    queue.version = 5;
    queue.builtinPromptBatch.enabledSheets = enabledSheets;
    queue.activeScope = {
      version: 2,
      batchConfirmedAt: queue.builtinPromptBatch.confirmedAt,
      itemKeys: items.filter((item) => enabledSheets.includes(item.sheetName)).map(({ key }) => key),
      hasMore: false,
      cursor: items.filter((item) => enabledSheets.includes(item.sheetName)).length,
      candidateFingerprint: 'f'.repeat(64)
    };
    delete queue.preparationScope;
    return queue;
  };
  const createSession = (token, enabledSheets) => createPromptBranchClassificationSession(root, {
    createToken: () => token,
    loadCatalog: async () => makeCatalogApi([characterModule, sceneModule]),
    runBuildQueue: makeBuildQueue({ baseQueue: scopedQueue(enabledSheets) })
  });

  const characters = await createSession('classification-category-0001', ['角色']);
  assert.deepEqual(characters.pages.map((page) => page.items[0].key), ['角色:CHAR-001']);
  await characters.savePageResult(
    characters.pages[0], validatedSelection(characters, characters.pages[0], [characterModule.id])
  );
  await characters.commit();

  const scenes = await createSession('classification-category-0002', ['场景']);
  assert.equal(scenes.completedPageCount, 0);
  await scenes.savePageResult(
    scenes.pages[0], validatedSelection(scenes, scenes.pages[0], [sceneModule.id])
  );
  await scenes.commit();
  assert.equal((await readJson(checkpointPath(root))).items.length, 2);

  const charactersAgain = await createSession('classification-category-0003', ['角色']);
  assert.equal(charactersAgain.completedPageCount, 1);
  assert.deepEqual(charactersAgain.pendingPages, []);
  await charactersAgain.rollback();
});

test('a new incremental batch revision reuses unchanged semantic classification results', async (context) => {
  const root = await makeProjectRoot();
  context.after(() => rm(root, { recursive: true, force: true }));
  const module = makeModule();
  const firstQueue = makeBaseQueue();
  firstQueue.builtinPromptBatch.confirmedAt = '2026-08-20T08:00:00.000Z';
  firstQueue.preparationScope.batchConfirmedAt = firstQueue.builtinPromptBatch.confirmedAt;
  firstQueue.builtinPromptBatch.generationLimit = 5;
  const first = await createPromptBranchClassificationSession(root, {
    createToken: () => 'classification-incremental-0001',
    loadCatalog: async () => makeCatalogApi([module]),
    runBuildQueue: makeBuildQueue({ baseQueue: firstQueue })
  });
  await first.savePageResult(first.pages[0], validatedSelection(first, first.pages[0], [module.id]));
  await first.commit();

  const nextQueue = structuredClone(firstQueue);
  nextQueue.builtinPromptBatch.confirmedAt = '2026-08-20T09:00:00.000Z';
  nextQueue.preparationScope.batchConfirmedAt = nextQueue.builtinPromptBatch.confirmedAt;
  nextQueue.builtinPromptBatch.generationLimit = 10;
  const next = await createPromptBranchClassificationSession(root, {
    createToken: () => 'classification-incremental-0002',
    loadCatalog: async () => makeCatalogApi([module]),
    runBuildQueue: makeBuildQueue({ baseQueue: nextQueue })
  });
  assert.equal(next.completedPageCount, 1);
  assert.deepEqual(next.pendingPages, []);
  await next.rollback();
});

test('one SHA reference set is visually analyzed once and its neutral observations are reused by multiple assets', async (context) => {
  const root = await makeProjectRoot();
  context.after(() => rm(root, { recursive: true, force: true }));
  const bytes = Buffer.from('immutable reference image fixture');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const relativeReferencePath = `cache/内置参考图/${sha256}.png`;
  await mkdir(path.dirname(path.join(root, relativeReferencePath)), { recursive: true });
  await writeFile(path.join(root, relativeReferencePath), bytes);
  const baseQueue = makeBaseQueue([
    { key: '场景:SCENE-001', sheetName: '场景', assetName: '公路', productionNotes: '夜间公路。' },
    { key: '场景:SCENE-002', sheetName: '场景', assetName: '高架桥', productionNotes: '夜间高架桥。' }
  ]);
  baseQueue.builtinPromptBatch.referencesBySheet.场景 = [{
    path: relativeReferencePath, sourceName: 'style.png', size: bytes.length, sha256
  }];
  const module = makeModule({ referenceMode: 'style' });
  const createSession = (token) => createPromptBranchClassificationSession(root, {
    createToken: () => token,
    loadCatalog: async () => makeCatalogApi([module]),
    runBuildQueue: makeBuildQueue({ baseQueue })
  });

  const first = await createSession('classification-reference-0001');
  assert.equal(first.pendingReferenceAnalyses.length, 1);
  assert.equal(first.pendingReferenceAnalyses[0].localImagePaths.length, 1);
  await first.saveReferenceAnalysis(first.pendingReferenceAnalyses[0], {
    completed: true,
    action: 'analyze-prompt-references',
    summary: 'neutral observations cached',
    observations: ['低饱和冷色照明占主导。', '透视线条集中指向画面纵深。']
  });
  assert.deepEqual(first.referenceObservationsForPage(first.pages[0]), [
    '低饱和冷色照明占主导。', '透视线条集中指向画面纵深。'
  ]);
  await first.rollback();

  const second = await createSession('classification-reference-0002');
  assert.equal(second.pendingReferenceAnalyses.length, 0);
  assert.deepEqual(second.referenceObservationsForPage(second.pages[1]), [
    '低饱和冷色照明占主导。', '透视线条集中指向画面纵深。'
  ]);
  const cache = await readJson(referenceAnalysisPath(root));
  assert.equal(cache.entries.length, 1);
  assert.deepEqual(cache.entries[0].referenceSha256, [sha256]);
  await second.rollback();
});

test('an empty condition registry writes one empty selection for every queue key without Agent pages', async (context) => {
  const root = await makeProjectRoot();
  context.after(() => rm(root, { recursive: true, force: true }));
  const baseQueue = makeBaseQueue([
    {
      key: '场景:SCENE-001', sheetName: '场景', assetName: '树林',
      productionNotes: '茂密树林中的林间空地。'
    },
    {
      key: '道具:PROP-001', sheetName: '道具', assetName: '手电筒',
      productionNotes: '便携式金属手电筒。'
    }
  ]);
  const session = await createPromptBranchClassificationSession(root, {
    createToken: () => 'classification-empty-0001',
    loadCatalog: async () => makeCatalogApi([]),
    runBuildQueue: makeBuildQueue({ baseQueue })
  });

  assert.equal(session.totalItems, 2);
  assert.equal(session.automaticCount, 2);
  assert.equal(session.pages.length, 0);
  const receipt = await session.commit([]);
  assert.deepEqual(receipt, {
    processedCount: 2,
    semanticPageCount: 0,
    classificationFailureCount: 0
  });
  const matching = await readJson(matchingPath(root));
  assert.deepEqual(Object.keys(matching.items), ['场景:SCENE-001', '道具:PROP-001']);
  for (const item of Object.values(matching.items)) {
    assert.deepEqual(item, { selectedConditionModuleIds: [], placeholderValues: [] });
  }
  await assertSessionArtifactsRemoved(root);
});

test('an item without condition candidates still uses Agent for declared Prompt placeholders', async (context) => {
  const root = await makeProjectRoot();
  context.after(() => rm(root, { recursive: true, force: true }));
  const marker = '【由 Agent 根据 Excel“制作说明”原文填写】';
  const productionNotes = '雨夜山道，青灰色调，路面有强烈积水反光。';
  const baseQueue = makeBaseQueue([{
    key: '场景:SCENE-006-EP4',
    sheetName: '场景',
    assetName: '雨夜山道',
    productionNotes,
    promptPreparationPlan: {
      version: 1,
      items: [{
        field: 'Primary request',
        occurrence: 1,
        mode: 'field',
        marker,
        instruction: '根据 Excel 制作说明填写'
      }]
    }
  }]);
  const session = await createPromptBranchClassificationSession(root, {
    createToken: () => 'classification-direct-placeholder-0001',
    loadCatalog: async () => makeCatalogApi([]),
    runBuildQueue: makeBuildQueue({ baseQueue })
  });

  assert.equal(session.totalItems, 1);
  assert.equal(session.automaticCount, 0);
  assert.equal(session.pages.length, 1);
  const assignmentSchema = session.pages[0].outputSchema.properties.assignments.items;
  assert.equal(assignmentSchema.properties.selectedConditionModuleIds.minItems, 0);
  assert.equal(assignmentSchema.properties.selectedConditionModuleIds.maxItems, 0);
  assert.equal(assignmentSchema.properties.placeholderValues.minItems, 1);
  assert.equal(assignmentSchema.properties.placeholderValues.maxItems, 1);

  assert.throws(
    () => session.validatePageResult(session.pages[0], {
      completed: true,
      action: 'classify-prompt-branches',
      summary: 'invalid invented branch',
      assignments: [{
        key: '场景:SCENE-006-EP4',
        selectedConditionModuleIds: ['invented.branch'],
        placeholderValues: [{
          field: 'Primary request', occurrence: 1, marker, value: '强调湿冷山路与积水倒影。'
        }]
      }]
    }),
    (error) => error instanceof PromptBranchClassificationError
      && error.code === 'INVALID_CLASSIFICATION_RESULT'
  );

  const analyzedValue = '聚焦湿冷雨夜山道，并以青灰色环境光和积水镜面反射建立纵深。';
  const validated = session.validatePageResult(session.pages[0], {
    completed: true,
    action: 'classify-prompt-branches',
    summary: 'fill the declared Prompt field without selecting a branch',
    assignments: [{
      key: '场景:SCENE-006-EP4',
      selectedConditionModuleIds: [],
      placeholderValues: [{
        field: 'Primary request', occurrence: 1, marker, value: analyzedValue
      }]
    }]
  });
  assert.deepEqual(await session.commit([validated]), {
    processedCount: 1,
    semanticPageCount: 1,
    classificationFailureCount: 0
  });
  assert.deepEqual((await readJson(matchingPath(root))).items['场景:SCENE-006-EP4'], {
    selectedConditionModuleIds: [],
    placeholderValues: [{
      field: 'Primary request',
      occurrence: 1,
      marker,
      value: analyzedValue
    }]
  });
  assert.notEqual(analyzedValue, productionNotes);
});

test('a failed final queue build restores matching, queue and progress byte-for-byte', async (context) => {
  const root = await makeProjectRoot();
  context.after(() => rm(root, { recursive: true, force: true }));
  const oldState = {
    matching: '{"old":"matching"}\r\n',
    queue: '{"old":"queue"}\r\n',
    progress: '{"old":"progress"}\r\n'
  };
  await Promise.all([
    writeFile(matchingPath(root), oldState.matching, 'utf8'),
    writeFile(queuePath(root), oldState.queue, 'utf8'),
    writeFile(progressPath(root), oldState.progress, 'utf8')
  ]);
  const baseQueue = makeBaseQueue();
  const module = makeModule();
  const session = await createPromptBranchClassificationSession(root, {
    createToken: () => 'classification-rollback-0001',
    loadCatalog: async () => makeCatalogApi([module]),
    runBuildQueue: makeBuildQueue({ baseQueue, failFinal: true })
  });
  const validated = session.validatePageResult(session.pages[0], {
    completed: true,
    action: 'classify-prompt-branches',
    summary: 'select highway',
    assignments: [{
      key: '场景:SCENE-001',
      selectedConditionModuleIds: [module.id]
    }]
  });

  await assert.rejects(
    () => session.commit([validated]),
    /formal final queue validation failed/u
  );
  assert.equal(await readFile(matchingPath(root), 'utf8'), oldState.matching);
  assert.equal(await readFile(queuePath(root), 'utf8'), oldState.queue);
  assert.equal(await readFile(progressPath(root), 'utf8'), oldState.progress);
  assert.equal(session.committed, false);
  await assertSessionArtifactsRemoved(root);
});

test('a failed rollback preserves its journal, snapshots, and lock for an idempotent retry', async (context) => {
  const root = await makeProjectRoot();
  context.after(() => rm(root, { recursive: true, force: true }));
  const token = 'classification-restore-fault-0001';
  const cache = screenplayRoot(root);
  const stage = path.join(cache, `.提示词分支分类-${token}`);
  const lock = path.join(cache, '.提示词分支分类.lock');
  const oldState = {
    matching: '{"old":"matching"}\n',
    queue: '{"old":"queue"}\n',
    progress: '{"old":"progress"}\n'
  };
  await Promise.all([
    writeFile(matchingPath(root), oldState.matching, 'utf8'),
    writeFile(queuePath(root), oldState.queue, 'utf8'),
    writeFile(progressPath(root), oldState.progress, 'utf8')
  ]);
  const session = await createPromptBranchClassificationSession(root, {
    createToken: () => token,
    loadCatalog: async () => makeCatalogApi([]),
    runBuildQueue: makeBuildQueue({ baseQueue: makeBaseQueue() })
  });
  const unsafeRestoreTemporary = `${matchingPath(root)}.restore-${token}`;
  await mkdir(unsafeRestoreTemporary);

  await assert.rejects(session.rollback(), AggregateError);
  assert.deepEqual((await readdir(stage)).sort(), [
    'matching.backup.json', 'progress.backup.json', 'queue.backup.json', 'transaction.json'
  ]);
  assert.equal((await readdir(cache)).includes(path.basename(lock)), true);

  await rm(unsafeRestoreTemporary, { recursive: true, force: true });
  await session.rollback();
  assert.equal(await readFile(matchingPath(root), 'utf8'), oldState.matching);
  assert.equal(await readFile(queuePath(root), 'utf8'), oldState.queue);
  assert.equal(await readFile(progressPath(root), 'utf8'), oldState.progress);
  await assertSessionArtifactsRemoved(root);
});

test('a stale concurrent classification reader cannot clean the active owner stage', async (context) => {
  const root = await makeProjectRoot();
  context.after(() => rm(root, { recursive: true, force: true }));
  const cacheRoot = screenplayRoot(root);
  const lockPath = path.join(cacheRoot, '.提示词分支分类.lock');
  const activeStage = path.join(cacheRoot, '.提示词分支分类-active-owner-0001');
  let acquireCalls = 0;
  const acquireOptions = [];
  let cleanupCalls = 0;
  let signalSecondAcquire;
  const secondAcquireEntered = new Promise((resolve) => { signalSecondAcquire = resolve; });
  let allowSecondCheck;
  const secondMayCheck = new Promise((resolve) => { allowSecondCheck = resolve; });
  const acquireLock = async (_target, payload, options) => {
    acquireCalls += 1;
    acquireOptions.push(options);
    if (acquireCalls === 1) {
      await secondAcquireEntered;
      return { ...payload, token: 'active-owner-lock-token' };
    }
    signalSecondAcquire();
    await secondMayCheck;
    throw Object.assign(new Error('held'), { code: 'PIPELINE_LOCKED' });
  };
  const cleanupStages = async (selectedCacheRoot) => {
    cleanupCalls += 1;
    for (const name of await readdir(selectedCacheRoot)) {
      if (name.startsWith('.提示词分支分类-')) {
        await rm(path.join(selectedCacheRoot, name), { recursive: true, force: true });
      }
    }
  };
  const prepare = (sessionToken) => prepareClassificationOperation({
    projectRoot: root,
    cacheRoot,
    lockPath,
    paths: {
      matching: matchingPath(root), queue: queuePath(root), progress: progressPath(root)
    },
    sessionToken,
    onProgress: () => {},
    readLock: async () => null,
    acquireLock,
    releaseLock: async () => {},
    cleanupStages
  });

  const first = prepare('classification-owner-0001');
  const second = prepare('classification-contender-0001');
  await first;
  await mkdir(activeStage);
  await writeFile(path.join(activeStage, 'keep.txt'), 'active transaction\n', 'utf8');
  allowSecondCheck();

  await assert.rejects(second, (error) => (
    error instanceof PromptBranchClassificationError && error.code === 'CLASSIFICATION_BUSY'
  ));
  assert.equal(cleanupCalls, 1);
  assert.deepEqual(acquireOptions, [{ recoverStale: false }, { recoverStale: false }]);
  assert.equal(await readFile(path.join(activeStage, 'keep.txt'), 'utf8'), 'active transaction\n');
});

test('a dead classification process restores its journaled snapshots before a new session', async (context) => {
  const root = await makeProjectRoot();
  context.after(() => rm(root, { recursive: true, force: true }));
  const cache = screenplayRoot(root);
  const staleSessionToken = 'classification-stale-0001';
  const staleStage = path.join(cache, `.提示词分支分类-${staleSessionToken}`);
  const oldState = {
    matching: '{"old":"matching"}\n',
    queue: '{"old":"queue"}\n',
    progress: '{"old":"progress"}\n'
  };
  await mkdir(staleStage, { recursive: true });
  await Promise.all([
    writeFile(path.join(staleStage, 'matching.backup.json'), oldState.matching, 'utf8'),
    writeFile(path.join(staleStage, 'queue.backup.json'), oldState.queue, 'utf8'),
    writeFile(path.join(staleStage, 'progress.backup.json'), oldState.progress, 'utf8'),
    writeJson(path.join(staleStage, 'transaction.json'), {
      version: 1,
      sessionToken: staleSessionToken,
      snapshots: {
        matching: { existed: true, backup: 'matching.backup.json' },
        queue: { existed: true, backup: 'queue.backup.json' },
        progress: { existed: true, backup: 'progress.backup.json' }
      }
    }),
    writeJson(matchingPath(root), { interrupted: 'matching' }),
    writeJson(queuePath(root), { interrupted: 'queue' }),
    writeJson(progressPath(root), { interrupted: 'progress' }),
    writeFile(`${matchingPath(root)}.restore-${staleSessionToken}`, 'stale restore temp', 'utf8'),
    writeJson(path.join(cache, '.提示词分支分类.lock'), {
      kind: 'prompt_branch_classification',
      key: 'prompt_routes',
      protocolVersion: 2,
      leaseMode: 'transient',
      processId: 2_147_483_647,
      processStartTime: '2026-08-09T00:00:00.000Z',
      host: os.hostname(),
      token: 'classification-dead-lock-token',
      createdAt: '2026-08-09T00:00:00.000Z',
      updatedAt: '2026-08-09T00:00:00.000Z',
      stageToken: staleSessionToken,
      transactionVersion: 1
    })
  ]);
  const progressEvents = [];
  const session = await createPromptBranchClassificationSession(root, {
    createToken: () => 'classification-recovery-0001',
    loadCatalog: async () => makeCatalogApi([]),
    runBuildQueue: makeBuildQueue({ baseQueue: makeBaseQueue() }),
    onProgress: (message) => progressEvents.push(message)
  });

  await session.rollback();
  assert.equal(await readFile(matchingPath(root), 'utf8'), oldState.matching);
  assert.equal(await readFile(queuePath(root), 'utf8'), oldState.queue);
  assert.equal(await readFile(progressPath(root), 'utf8'), oldState.progress);
  assert.equal(
    (await readdir(cache)).includes(`提示词分支匹配.json.restore-${staleSessionToken}`),
    false
  );
  assert.equal(progressEvents.some((message) => message.includes('自动恢复')), true);
  await assertSessionArtifactsRemoved(root);
});
