import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  CodexImagegenHandoffError,
  createCodexImagegenHandoffService
} from '../src/server/codex-imagegen-handoff.mjs';
import { quotaSummary } from '../src/server/codex-imagegen-handoff/contracts.mjs';
import { screenplayStoragePaths } from '../engine/scripts/lib/project-storage-layout.mjs';
import { imagegenPoolStatePath } from '../engine/scripts/lib/imagegen-pool-state.mjs';
import { canonicalSha256 } from '../engine/scripts/lib/pipeline_runtime.mjs';

const SHEETS = ['角色', '生物', '群演', '场景', '道具'];
const hex = (character) => character.repeat(64);
const writeJson = (filename, value) => writeFile(filename, `${JSON.stringify(value, null, 2)}\n`, 'utf8');

const makePreset = () => ({
  version: 8,
  catalogFingerprint: hex('a'),
  routeFingerprintsBySheet: { 角色: hex('b') },
  confirmedAt: '2026-08-04T01:02:03.000Z',
  promptPresetId: 'cg-default',
  styleId: 'cg',
  generationLimit: 5,
  builtinConcurrency: 3,
  enabledSheets: ['角色'],
  referencesBySheet: Object.fromEntries(SHEETS.map((sheet) => [sheet, []])),
  referenceModeBySheet: Object.fromEntries(SHEETS.map((sheet) => [sheet, 'style'])),
  promptOverridesBySheet: Object.fromEntries(SHEETS.map((sheet) => [sheet, {
    routeMode: 'default', promptText: ''
  }])),
  customFieldSchemaFingerprintsBySheet: Object.fromEntries(SHEETS.map((sheet) => [sheet, hex('c')]))
});

const makeQueue = (preset) => {
  const selected = {
    key: '角色:CHAR-0001', sheetName: '角色', rowNumber: 2,
    assetId: 'CHAR-0001', assetName: 'PRIVATE ASSET NAME', productionNotes: 'PRIVATE NOTES',
    prompt: 'PRIVATE TEMPLATE', outputPath: '输出/资产图/角色/CHAR-0001_PRIVATE.png',
    assetFingerprint: hex('d'), inputFingerprint: hex('e'),
    builtinRequest: {
      version: 1, prompt: 'final prompt bytes only',
      promptFingerprint: canonicalSha256('final prompt bytes only'), referenceSnapshots: []
    }
  };
  const unselected = {
    key: '场景:SCENE-0001', sheetName: '场景', rowNumber: 2,
    assetId: 'SCENE-0001', assetName: 'PRIVATE SCENE', productionNotes: 'PRIVATE NOTES',
    prompt: 'PRIVATE TEMPLATE', outputPath: '输出/资产图/场景/SCENE-0001_PRIVATE.png',
    assetFingerprint: hex('f'), inputFingerprint: hex('1')
  };
  return {
    version: 5, builtAt: '2026-08-04T01:03:00.000Z',
    routingConfig: 'assets/图片生成/出图路由.json', routingFingerprint: hex('2'),
    routingResourceFingerprints: {}, eligibilityFingerprint: hex('3'),
    activeScope: { version: 1, enabledSheets: ['角色'], itemKeys: [selected.key] },
    items: [selected, unselected], builtinPromptBatch: structuredClone(preset)
  };
};

const makeFixture = async (context, { queueVersion = 5 } = {}) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-imagegen-handoff-v5-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const projectRoot = path.join(root, 'project-a');
  const cacheRoot = path.join(projectRoot, 'cache');
  await mkdir(cacheRoot, { recursive: true });
  const storage = screenplayStoragePaths(cacheRoot);
  const preset = makePreset();
  const queue = makeQueue(preset);
  if (queueVersion === 4) {
    delete queue.activeScope;
    queue.version = 4;
  }
  const progress = { version: 3, routingFingerprint: queue.routingFingerprint, items: {} };
  await Promise.all([
    writeJson(storage.builtinPromptPreset, preset),
    writeJson(storage.imageQueue, queue),
    writeJson(storage.imageProgress, progress)
  ]);
  const executions = [];
  const service = createCodexImagegenHandoffService({
    resolveProjectRoot: async (projectId) => ({
      rootPath: projectRoot,
      metadata: { projectId, storageMode: 'isolated-project', displayName: '雾都档案' }
    }),
    beginProjectExecution: async (input) => { executions.push(input); },
    releaseProjectExecution: async () => true,
    softwareScriptsRoot: path.resolve('engine', 'scripts')
  });
  return { projectRoot, storage, preset, queue, progress, executions, service };
};

test('v5 handoff counts only the prepared active scope and creates bounded command workers', async (context) => {
  const fixture = await makeFixture(context);
  const summary = await fixture.service.getStatus({ projectId: 'project-a' });
  assert.equal(summary.version, 2);
  assert.equal(summary.status, 'ready');
  assert.deepEqual(summary.enabledSheets, ['角色']);
  assert.deepEqual(summary.counts, {
    total: 1, selected: 1, unselected: 0, pending: 1, completed: 0, failed: 0, active: 0
  });
  assert.deepEqual(summary.concurrency, { configured: 3, effective: 3 });

  const handoff = await fixture.service.createNativeBridgeHandoffText({ projectId: 'project-a' });
  assert.equal(fixture.executions.length, 1);
  assert.match(handoff, /出图｜雾都档案｜准备中｜1\/3/u);
  assert.match(handoff, /出图｜雾都档案｜<assetName>｜1\/3/u);
  assert.doesNotMatch(handoff, /｜项目名称｜/u);
  assert.match(handoff, /projectId \+ businessType\(generation\) \+ slot 持久化维护 threadId\/hostId/u);
  assert.match(handoff, /不能依据用户可见标题复用/u);
  assert.equal((handoff.match(/模式：imagegen-worker/gu) ?? []).length, 3);
  assert.match(handoff, /imagegen_worker\.mjs/u);
  assert.match(handoff, /complete-and-next/u);
  assert.match(handoff, /fail-and-next/u);
  assert.match(handoff, /不得读取项目资料、拼装字段或改写 Prompt/u);
  assert.doesNotMatch(handoff, /builtin-imagegen|PRIVATE ASSET NAME|PRIVATE TEMPLATE|PRIVATE NOTES/u);
});

test('v5 cancellation revokes an orphaned worker claim without waiting for fail-and-next', async (context) => {
  const fixture = await makeFixture(context);
  const key = '角色:CHAR-0001';
  const progress = {
    ...fixture.progress,
    items: {
      [key]: {
        status: 'generating', backend: 'builtin', attempts: 1,
        workerClaimId: 'claim-that-will-never-return',
        workerExecutionId: 'execution-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        workerSlot: 2,
        attemptLedger: { builtin: { attempts: 1, updatedAt: '2026-08-04T01:05:00.000Z' } }
      }
    }
  };
  await writeJson(fixture.storage.imageProgress, progress);

  const orphaned = await fixture.service.getStatus({ projectId: 'project-a' });
  assert.equal(orphaned.status, 'blocked');
  assert.equal(orphaned.reasonCode, 'ACTIVE_STATE_UNOWNED');

  const cancelled = await fixture.service.cancelCurrent({ projectId: 'project-a' });
  assert.deepEqual(cancelled, { projectId: 'project-a', cancelled: true });

  const saved = JSON.parse(await readFile(fixture.storage.imageProgress, 'utf8'));
  assert.deepEqual(saved.items[key], {
    attemptLedger: { builtin: { attempts: 1, updatedAt: '2026-08-04T01:05:00.000Z' } }
  });
  assert.equal(saved.paused, undefined);
  const summary = await fixture.service.getStatus({ projectId: 'project-a' });
  assert.equal(summary.status, 'ready');
  assert.deepEqual(summary.counts, {
    total: 1, selected: 1, unselected: 0, pending: 1, completed: 0, failed: 0, active: 0
  });
});

test('v4 queues are rejected until the selected categories are prepared as v5', async (context) => {
  const fixture = await makeFixture(context, { queueVersion: 4 });
  const summary = await fixture.service.getStatus({ projectId: 'project-a' });
  assert.equal(summary.status, 'blocked');
  assert.equal(summary.reasonCode, 'QUEUE_PREPARATION_REQUIRED');
  await assert.rejects(
    fixture.service.createNativeBridgeHandoffText({ projectId: 'project-a' }),
    (error) => error instanceof CodexImagegenHandoffError && error.code === 'HANDOFF_NOT_READY'
  );
});

test('handoff reports the persisted effective concurrency without overwriting the configured maximum', async (context) => {
  const fixture = await makeFixture(context);
  const poolStatePath = imagegenPoolStatePath(fixture.storage.builtinGeneration);
  await mkdir(path.dirname(poolStatePath), { recursive: true });
  await writeJson(poolStatePath, {
    version: 1,
    configuredConcurrency: 3,
    effectiveConcurrency: 1,
    successStreak: 2,
    throttledAt: '2026-08-04T01:04:00.000Z',
    updatedAt: '2026-08-04T01:04:00.000Z'
  });
  const summary = await fixture.service.getStatus({ projectId: 'project-a' });
  assert.deepEqual(summary.concurrency, { configured: 3, effective: 1 });
});

test('scope-aware quotas ignore completed work outside the current category batch', () => {
  const batch = { presetFields: { confirmedAt: 'batch', generationLimit: 5 } };
  const queueInfo = { scopedKeys: new Set(['角色:CHAR-0001']), keys: new Set(['角色:CHAR-0001', '场景:SCENE-0001']) };
  const progress = { items: {
    '场景:SCENE-0001': { backend: 'builtin', status: 'completed', builtinGenerationSession: 'execution-now' }
  } };
  assert.deepEqual(quotaSummary(batch, progress, queueInfo, 'execution-now'), { limit: 5, claimed: 0, remaining: 5 });
});

test('status fails closed for an invalid project id without resolving project storage', async (context) => {
  const fixture = await makeFixture(context);
  await assert.rejects(
    fixture.service.getStatus({ projectId: '../project-a' }),
    (error) => error instanceof CodexImagegenHandoffError && error.code === 'INVALID_PROJECT_ID'
  );
});
