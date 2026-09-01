import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  CodexImagegenHandoffError,
  createCodexImagegenHandoffService
} from '../src/server/codex-imagegen-handoff.mjs';
import {
  makeHandoffText,
  quotaSummary,
  validateLock,
  validateQueue
} from '../src/server/codex-imagegen-handoff/contracts.mjs';
import { screenplayStoragePaths } from '../engine/scripts/lib/project-storage-layout.mjs';
import { imagegenPoolStatePath } from '../engine/scripts/lib/imagegen-pool-state.mjs';
import {
  acquireProjectExecutionLease,
  canonicalSha256,
  getBuiltinGenerationQuotaState
} from '../engine/scripts/lib/pipeline_runtime.mjs';
import { IMAGEGEN_MANAGED_POOL_GENERATION } from '../src/server/imagegen-orchestrator-ticket.mjs';

const SHEETS = ['角色', '生物', '群演', '场景', '道具'];
const hex = (character) => character.repeat(64);
const BUILTIN_RUN_ID = `builtin-run-${'1'.repeat(32)}`;
const BATCH_FINGERPRINT = hex('7');
const CANDIDATE_FINGERPRINT = hex('6');
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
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
    key: '角色:CHAR-0001-EP1', sheetName: '角色', rowNumber: 2,
    assetId: 'CHAR-0001-EP1', assetName: 'PRIVATE ASSET NAME', productionNotes: 'PRIVATE NOTES',
    prompt: 'PRIVATE TEMPLATE', outputPath: '输出/资产图/角色/CHAR-0001-EP1_PRIVATE.png',
    assetFingerprint: hex('d'), assetInputFingerprint: hex('4'), inputFingerprint: hex('e'),
    selectedConditionModuleIds: [],
    builtinRequest: {
      version: 1, prompt: 'final prompt bytes only',
      promptFingerprint: canonicalSha256('final prompt bytes only'), referenceSnapshots: []
    }
  };
  const unselected = {
    key: '场景:SCENE-0001-EP1', sheetName: '场景', rowNumber: 2,
    assetId: 'SCENE-0001-EP1', assetName: 'PRIVATE SCENE', productionNotes: 'PRIVATE NOTES',
    prompt: 'PRIVATE TEMPLATE', outputPath: '输出/资产图/场景/SCENE-0001-EP1_PRIVATE.png',
    assetFingerprint: hex('f'), assetInputFingerprint: hex('5'), inputFingerprint: hex('1')
  };
  return {
    version: 5, builtAt: '2026-08-04T01:03:00.000Z',
    routingConfig: 'assets/图片生成/出图路由.json', routingFingerprint: hex('2'),
    routingResourceFingerprints: {}, eligibilityFingerprint: hex('3'),
    activeScope: {
      version: 2,
      batchConfirmedAt: preset.confirmedAt,
      itemKeys: [selected.key],
      hasMore: true,
      cursor: 1,
      candidateFingerprint: CANDIDATE_FINGERPRINT
    },
    candidateSnapshot: {
      version: 1,
      runId: BUILTIN_RUN_ID,
      batchFingerprint: BATCH_FINGERPRINT,
      candidateFingerprint: CANDIDATE_FINGERPRINT
    },
    conditionMatching: {
      version: 2,
      owner: 'screenplay-pipeline',
      catalogFingerprint: preset.catalogFingerprint,
      conditionRegistryFingerprint: hex('8')
    },
    classificationFailures: [],
    items: [selected, unselected], builtinPromptBatch: structuredClone(preset)
  };
};

const makeFixture = async (context, {
  queueVersion = 5,
  beginProjectExecution = null,
  releaseProjectExecution = null
} = {}) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-imagegen-handoff-v5-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const projectRoot = path.join(root, 'project-a');
  const cacheRoot = path.join(projectRoot, 'cache');
  await mkdir(cacheRoot, { recursive: true });
  const storage = screenplayStoragePaths(cacheRoot);
  const preset = makePreset();
  const queue = makeQueue(preset);
  if (queueVersion === 4) {
    queue.preparationScope = { ...queue.activeScope, version: 1 };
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
  const releases = [];
  const service = createCodexImagegenHandoffService({
    resolveProjectRoot: async (projectId) => ({
      rootPath: projectRoot,
      metadata: { projectId, storageMode: 'isolated-project', displayName: '雾都档案' }
    }),
    beginProjectExecution: beginProjectExecution ?? (async (input) => { executions.push(input); }),
    releaseProjectExecution: releaseProjectExecution
      ?? (async (execution) => { releases.push(execution); return true; }),
    softwareScriptsRoot: path.resolve('engine', 'scripts')
  });
  return { projectRoot, storage, preset, queue, progress, executions, releases, service };
};

test('v2 active scope is strict, subset-safe, and fences claims outside its item keys', () => {
  const preset = makePreset();
  const queue = makeQueue(preset);
  const outside = {
    ...structuredClone(queue.items[0]),
    key: '角色:CHAR-0002-EP1',
    assetId: 'CHAR-0002-EP1',
    assetName: 'OUTSIDE WINDOW',
    outputPath: '输出/资产图/角色/CHAR-0002-EP1_OUTSIDE.png',
    assetFingerprint: hex('7'),
    assetInputFingerprint: hex('8'),
    inputFingerprint: hex('9')
  };
  delete outside.builtinRequest;
  queue.items.splice(1, 0, outside);

  const info = validateQueue(queue);
  assert.deepEqual([...info.scopedKeys], [queue.items[0].key]);
  assert.equal(info.keys.has(outside.key), true);
  assert.throws(
    () => validateLock({
      protocolVersion: 2,
      leaseMode: 'durable',
      kind: 'image_generation',
      key: outside.key,
      token: 'lock-token',
      processId: 1,
      host: 'test-host',
      createdAt: '2026-08-04T01:04:00.000Z',
      updatedAt: '2026-08-04T01:04:00.000Z'
    }, info),
    (error) => error instanceof CodexImagegenHandoffError && error.code === 'STATE_INVALID'
  );

  const invalidScopes = [
    { ...queue.activeScope, version: 1 },
    { ...queue.activeScope, batchConfirmedAt: '2026-08-04T01:02:04.000Z' },
    { ...queue.activeScope, batchConfirmedAt: 42 },
    { ...queue.activeScope, batchConfirmedAt: '2026-08-04T01:02:03Z' },
    { ...queue.activeScope, cursor: -1 },
    { ...queue.activeScope, cursor: '1' },
    { ...queue.activeScope, candidateFingerprint: 42 },
    { ...queue.activeScope, extra: true },
    { ...queue.activeScope, itemKeys: [outside.key], cursor: 1 },
    { ...queue.activeScope, itemKeys: ['场景:SCENE-0001-EP1'] },
    { ...queue.activeScope, itemKeys: ['角色:UNKNOWN'] }
  ];
  for (const activeScope of invalidScopes) {
    assert.throws(
      () => validateQueue({ ...queue, activeScope }),
      (error) => error instanceof CodexImagegenHandoffError && error.code === 'STATE_INVALID'
    );
  }
});

test('scoped queues fail closed when the frozen candidate snapshot reference is missing or tampered', () => {
  const queue = makeQueue(makePreset());
  const withoutSnapshot = structuredClone(queue);
  delete withoutSnapshot.candidateSnapshot;

  for (const candidateSnapshot of [
    undefined,
    { ...queue.candidateSnapshot, runId: 'builtin-run-not-strict' },
    { ...queue.candidateSnapshot, batchFingerprint: 'not-a-sha256' },
    { ...queue.candidateSnapshot, candidateFingerprint: hex('8') },
    { ...queue.candidateSnapshot, extra: true }
  ]) {
    const candidate = candidateSnapshot === undefined
      ? withoutSnapshot
      : { ...queue, candidateSnapshot };
    assert.throws(
      () => validateQueue(candidate),
      (error) => error instanceof CodexImagegenHandoffError && error.code === 'STATE_INVALID'
    );
  }
});

test('v5 handoff creates a compact Skill ticket without exposing the worker protocol', async (context) => {
  const fixture = await makeFixture(context);
  const summary = await fixture.service.getStatus({ projectId: 'project-a' });
  assert.equal(summary.version, 3);
  assert.equal(summary.status, 'ready');
  assert.deepEqual(summary.enabledSheets, ['角色']);
  assert.deepEqual(summary.counts, {
    total: 1, selected: 1, unselected: 0, pending: 1, completed: 0, failed: 0, active: 0
  });
  assert.deepEqual(summary.concurrency, { configured: 3, effective: 3 });

  const handoff = await fixture.service.createNativeBridgeHandoff({ projectId: 'project-a' });
  assert.equal(fixture.executions.length, 1);
  assert.equal(handoff.workingDirectory, await realpath(path.resolve('skills')));
  const prefix = '$ka-imagegen-orchestrator supervisor --ticket ';
  assert.equal(handoff.handoffText.startsWith(prefix), true);
  assert.equal(handoff.handoffText.includes('\\\\'), false);
  assert.doesNotMatch(
    handoff.handoffText,
    /KA_IMAGEGEN_WORKER_PAYLOAD|imagegen_worker|complete-and-next|fail-and-next|雾都档案|PRIVATE/u
  );
  const ticketPath = JSON.parse(handoff.handoffText.slice(prefix.length));
  const ticket = JSON.parse(await readFile(ticketPath, 'utf8'));
  assert.deepEqual(Object.keys(ticket), [
    'version', 'kind', 'lane', 'projectId', 'projectName', 'dispatcherTitle', 'projectRoot',
    'softwareScriptsRoot', 'executionId', 'concurrency', 'poolGeneration', 'controllerKey',
    'dispatchAttemptId', 'poolCapacity', 'workerCount'
  ]);
  assert.equal(ticket.version, 3);
  assert.equal(ticket.kind, 'ka-imagegen-orchestrator');
  assert.equal(ticket.projectId, 'project-a');
  assert.equal(ticket.projectName, '雾都档案');
  assert.equal(ticket.lane, 'generation');
  assert.equal(ticket.dispatcherTitle, '出图调度｜雾都档案｜运行中');
  assert.equal(ticket.projectRoot, await realpath(fixture.projectRoot));
  assert.equal(ticket.concurrency, 3);
  assert.equal(ticket.poolGeneration, IMAGEGEN_MANAGED_POOL_GENERATION);
  assert.equal(ticket.poolCapacity, 4);
  assert.equal(ticket.workerCount, 1);
  assert.match(ticket.controllerKey, /^[a-f0-9]{32}$/u);
  assert.match(ticket.dispatchAttemptId, /^[a-f0-9]{32}$/u);
  assert.match(ticket.executionId, /^execution-[a-f0-9]{32}$/u);
});

test('handoff refuses a formal queue after current formal assets are replaced', async (context) => {
  const fixture = await makeFixture(context);
  fixture.queue.eligibilityFingerprint = `formal:${hex('9')}`;
  await Promise.all([
    writeJson(fixture.storage.imageQueue, fixture.queue),
    writeJson(fixture.storage.formalAssets, {
      version: 1,
      kind: 'formal-assets-current',
      assets: [{ assetId: 'CHAR-NEW-001' }]
    })
  ]);

  const summary = await fixture.service.getStatus({ projectId: 'project-a' });
  assert.equal(summary.status, 'blocked');
  assert.equal(summary.reasonCode, 'QUEUE_PREPARATION_REQUIRED');
  assert.equal(summary.queueEstablished, false);
});

test('handoff refuses an old external queue after a same-content registration replacement', async (context) => {
  const fixture = await makeFixture(context);
  const formal = { version: 1, kind: 'formal-assets-current', assets: [] };
  const formalText = `${JSON.stringify(formal, null, 2)}\n`;
  const oldRegistration = {
    version: 1,
    source: 'external-workbook',
    filename: '第一版.xlsx',
    sha256: hex('7'),
    registeredAt: '2026-09-01T01:00:00.000Z',
    assetCount: 1
  };
  fixture.queue.eligibilityFingerprint = `formal:${createHash('sha256').update(formalText).digest('hex')}`;
  fixture.queue.assetRegistration = oldRegistration;
  await Promise.all([
    writeFile(fixture.storage.formalAssets, formalText, 'utf8'),
    writeJson(fixture.storage.externalAssetRegistration, {
      ...oldRegistration,
      filename: '第二版.xlsx',
      sha256: hex('8'),
      registeredAt: '2026-09-01T02:00:00.000Z'
    }),
    writeJson(fixture.storage.imageQueue, fixture.queue)
  ]);

  const summary = await fixture.service.getStatus({ projectId: 'project-a' });

  assert.equal(summary.status, 'blocked');
  assert.equal(summary.reasonCode, 'QUEUE_PREPARATION_REQUIRED');
  assert.equal(summary.queueEstablished, false);
});

test('managed execution serializes the inspected project-root identity for the production fence', async (context) => {
  let lease = null;
  const fixture = await makeFixture(context, {
    beginProjectExecution: async ({ projectId, executionId }) => {
      lease = {
        projectId,
        executionId,
        owner: 'builtin-imagegen',
        token: 'lease-token-a'
      };
      return lease;
    }
  });

  const execution = await fixture.service.createManagedImagegenExecution({ projectId: 'project-a' });
  const info = await lstat(fixture.projectRoot);
  assert.equal(execution.projectRoot, await realpath(fixture.projectRoot));
  assert.equal(
    execution.projectRootIdentity,
    `${info.dev}:${info.ino}:${info.birthtimeMs}`
  );
  assert.equal(execution.executionLease, lease);
});

test('maximum worker pool handoff remains below the desktop deep-link limit', () => {
  const handoff = makeHandoffText({
    ticketPath: `D:/${'ticket-root-segment/'.repeat(10)}execution-${'a'.repeat(32)}.json`
  });
  const deepLink = `codex://threads/new?prompt=${encodeURIComponent(handoff)}`;
  assert.ok(deepLink.length < 28 * 1024, `deep link is ${deepLink.length} characters`);
});

test('handoff removes its dispatch ticket when the execution lease cannot be established', async (context) => {
  const fixture = await makeFixture(context, {
    beginProjectExecution: async () => { throw new Error('injected lease failure'); }
  });
  await assert.rejects(
    fixture.service.createNativeBridgeHandoff({ projectId: 'project-a' }),
    (error) => error instanceof CodexImagegenHandoffError
      && error.code === 'HANDOFF_PREPARATION_FAILED'
  );
  const ticketRoot = path.join(fixture.storage.builtinGeneration, '调度票据');
  assert.deepEqual(await readdir(ticketRoot), []);
});

test('v5 cancellation revokes an orphaned worker claim without waiting for fail-and-next', async (context) => {
  const fixture = await makeFixture(context);
  const key = '角色:CHAR-0001-EP1';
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

test('legacy recovery and cancellation retain a staged generation for the shared RecoveryPort', async (context) => {
  const fixture = await makeFixture(context);
  const key = fixture.queue.items[0].key;
  const executionId = `execution-${'a'.repeat(32)}`;
  const nonce = '11111111-1111-4111-8111-111111111111';
  const progress = {
    ...fixture.progress,
    items: {
      [key]: {
        status: 'generating',
        backend: 'builtin',
        attempts: 1,
        workerClaimId: '22222222-2222-4222-8222-222222222222',
        workerReceiptNonce: nonce,
        workerExecutionId: executionId,
        workerSlot: 1,
        attemptLedger: { builtin: { attempts: 1, updatedAt: '2026-08-04T01:05:00.000Z' } }
      }
    }
  };
  const claimRoot = path.join(fixture.storage.builtinGeneration, 'claims', nonce);
  const stagedPath = path.join(claimRoot, 'generated-output.png');
  await mkdir(claimRoot, { recursive: true });
  await Promise.all([
    writeJson(fixture.storage.imageProgress, progress),
    writeFile(stagedPath, PNG),
    acquireProjectExecutionLease(path.dirname(fixture.storage.imageQueue), {
      executionId,
      owner: 'builtin-imagegen',
      state: 'running',
      phase: 'generation',
      label: 'legacy staged recovery test',
      expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString()
    })
  ]);
  const beforeProgress = await readFile(fixture.storage.imageProgress, 'utf8');

  const recovered = await fixture.service.recoverCurrent({ projectId: 'project-a' });
  assert.equal(recovered.recoveryPending, true);
  assert.equal(recovered.publicationRequired, 1);
  assert.equal(recovered.retryQueuedDuringRecovery ?? 0, 0);
  assert.equal(await readFile(fixture.storage.imageProgress, 'utf8'), beforeProgress);
  assert.deepEqual(await readFile(stagedPath), PNG);
  assert.equal(fixture.releases.length, 0);
  assert.equal((await lstat(fixture.storage.executionLock)).isFile(), true);

  await assert.rejects(
    fixture.service.cancelCurrent({ projectId: 'project-a' }),
    (error) => error instanceof CodexImagegenHandoffError
      && error.code === 'IMAGEGEN_RECOVERY_PORT_REQUIRED'
  );
  assert.equal(await readFile(fixture.storage.imageProgress, 'utf8'), beforeProgress);
  assert.deepEqual(await readFile(stagedPath), PNG);
  assert.equal(fixture.releases.length, 0);
  assert.equal((await lstat(fixture.storage.executionLock)).isFile(), true);

  const abandoned = await fixture.service.abandonRecovery({ projectId: 'project-a' });
  assert.equal(abandoned.recoveryPending, true);
  assert.equal(abandoned.publicationRequired, 1);
  assert.equal(await readFile(fixture.storage.imageProgress, 'utf8'), beforeProgress);
  assert.deepEqual(await readFile(stagedPath), PNG);
  assert.equal(fixture.releases.length, 0);
  assert.equal((await lstat(fixture.storage.executionLock)).isFile(), true);
});

test('an empty running desktop lease is pending, not an active worker', async (context) => {
  const fixture = await makeFixture(context);
  await acquireProjectExecutionLease(path.dirname(fixture.storage.imageQueue), {
    executionId: `execution-${'8'.repeat(32)}`,
    owner: 'builtin-imagegen',
    state: 'running',
    phase: 'generation',
    label: '遗留的空 ImageGen 运行租约',
    expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString()
  });

  const summary = await fixture.service.getStatus({ projectId: 'project-a' });
  assert.equal(summary.status, 'blocked');
  assert.equal(summary.reasonCode, 'HANDOFF_PENDING');
  assert.equal(summary.activeBackend, 'builtin');
  assert.equal(summary.counts.active, 0);
  assert.match(summary.message, /等待 Codex 任务接管/u);
});

test('manual pause is a durable USER_PAUSED state and resume clears only that gate', async (context) => {
  const fixture = await makeFixture(context);
  assert.deepEqual(await fixture.service.pauseCurrent({ projectId: 'project-a' }), {
    projectId: 'project-a', paused: true
  });
  let summary = await fixture.service.getStatus({ projectId: 'project-a' });
  assert.equal(summary.version, 3);
  assert.equal(summary.status, 'blocked');
  assert.equal(summary.reasonCode, 'USER_PAUSED');

  assert.deepEqual(await fixture.service.resumeCurrent({ projectId: 'project-a' }), {
    projectId: 'project-a', resumed: true
  });
  summary = await fixture.service.getStatus({ projectId: 'project-a' });
  assert.equal(summary.status, 'ready');
  assert.equal(summary.reasonCode, 'READY');
});

test('a changed preset is never hidden by or resumed as an old paused queue', async (context) => {
  const fixture = await makeFixture(context);
  await fixture.service.pauseCurrent({ projectId: 'project-a' });
  await writeJson(fixture.storage.builtinPromptPreset, {
    ...fixture.preset,
    confirmedAt: '2026-08-20T09:00:00.000Z'
  });

  const summary = await fixture.service.getStatus({ projectId: 'project-a' });
  assert.equal(summary.status, 'blocked');
  assert.equal(summary.reasonCode, 'BATCH_OUT_OF_SYNC');
});

test('v4 queues are rejected until the selected categories are prepared as v5', async (context) => {
  const fixture = await makeFixture(context, { queueVersion: 4 });
  const summary = await fixture.service.getStatus({ projectId: 'project-a' });
  assert.equal(summary.status, 'blocked');
  assert.equal(summary.reasonCode, 'QUEUE_PREPARATION_REQUIRED');
  await assert.rejects(
    fixture.service.createNativeBridgeHandoff({ projectId: 'project-a' }),
    (error) => error instanceof CodexImagegenHandoffError && error.code === 'HANDOFF_NOT_READY'
  );
});

test('a prepared category without matching assets reports no selected items instead of corrupt state', async (context) => {
  const fixture = await makeFixture(context);
  const preset = {
    ...fixture.preset,
    routeFingerprintsBySheet: { 道具: hex('b') },
    enabledSheets: ['道具']
  };
  await Promise.all([
    writeJson(fixture.storage.builtinPromptPreset, preset),
    writeJson(fixture.storage.imageQueue, {
      ...fixture.queue,
      activeScope: {
        version: 2,
        batchConfirmedAt: preset.confirmedAt,
        itemKeys: [],
        hasMore: false,
        cursor: 0,
        candidateFingerprint: hex('6')
      },
      builtinPromptBatch: structuredClone(preset)
    })
  ]);

  const summary = await fixture.service.getStatus({ projectId: 'project-a' });
  assert.equal(summary.status, 'blocked');
  assert.equal(summary.reasonCode, 'NO_SELECTED_ITEMS');
  assert.deepEqual(summary.counts, {
    total: 0, selected: 0, unselected: 0, pending: 0, completed: 0, failed: 0, active: 0
  });
});

test('pending external workbook registration is a valid configuration state, not a corrupt queue', async (context) => {
  const fixture = await makeFixture(context);
  await writeJson(fixture.storage.imageQueue, {
    version: 4,
    items: [],
    assetRegistration: {
      version: 1,
      source: 'external-workbook',
      filename: '最终制作资产表.xlsx',
      sha256: hex('a'),
      registeredAt: '2026-08-21T01:02:03.000Z',
      assetCount: 1,
      assets: { 角色: [], 生物: [], 群演: [], 场景: [], 道具: [] }
    },
    registrationPendingBuild: true
  });

  const summary = await fixture.service.getStatus({ projectId: 'project-a' });
  assert.equal(summary.status, 'blocked');
  assert.equal(summary.reasonCode, 'PRESET_NOT_CONFIGURED');
  assert.equal(summary.queueEstablished, false);
  assert.equal(summary.presetConfigured, false);
  assert.deepEqual(summary.counts, {
    total: 0, selected: 0, unselected: 0, pending: 0, completed: 0, failed: 0, active: 0
  });
  await assert.rejects(
    fixture.service.createNativeBridgeHandoff({ projectId: 'project-a' }),
    (error) => error instanceof CodexImagegenHandoffError && error.code === 'HANDOFF_NOT_READY'
  );
});

test('malformed pending external workbook placeholders still fail closed', async (context) => {
  const fixture = await makeFixture(context);
  await writeJson(fixture.storage.imageQueue, {
    version: 4,
    items: null,
    assetRegistration: {
      version: 1,
      source: 'external-workbook',
      filename: '最终制作资产表.xlsx',
      sha256: hex('a'),
      registeredAt: '2026-08-21T01:02:03.000Z'
    },
    registrationPendingBuild: true
  });

  await assert.rejects(
    fixture.service.getStatus({ projectId: 'project-a' }),
    (error) => error instanceof CodexImagegenHandoffError && error.code === 'STATE_INVALID'
  );
});

test('handoff validates seasonal IDs only from current formal fields and rejects legacy external bindings', () => {
  const queue = makeQueue(makePreset());
  const selected = queue.items[0];
  selected.key = '角色:CHR-001-S07';
  selected.assetId = 'CHR-001-S07';
  selected.outputPath = '输出/资产图/角色/CHR-001-S07_PRIVATE.png';
  queue.activeScope.itemKeys = [selected.key];
  queue.eligibilityFingerprint = `formal:${hex('b')}`;
  assert.equal(validateQueue(queue).keys.has(selected.key), true);

  queue.assetRegistration = {
    version: 1,
    source: 'external-workbook',
    filename: '最终制作资产表.xlsx',
    sha256: hex('a'),
    registeredAt: '2026-08-21T01:02:03.000Z',
    assetCount: 1
  };
  queue.eligibilityFingerprint = `external:${queue.assetRegistration.sha256}`;
  assert.throws(
    () => validateQueue(queue),
    (error) => error instanceof CodexImagegenHandoffError && error.code === 'STATE_INVALID'
  );

  delete queue.assetRegistration;
  queue.eligibilityFingerprint = hex('3');
  assert.throws(
    () => validateQueue(queue),
    (error) => error instanceof CodexImagegenHandoffError && error.code === 'STATE_INVALID'
  );
});

test('handoff accepts a self-contained selected asset table queue without a formal registration binding', () => {
  const queue = makeQueue(makePreset());
  queue.eligibilityFingerprint = `asset-table:${hex('c')}`;
  queue.assetTableSource = {
    version: 1,
    source: 'selected-asset-workbook',
    filename: '本次出图资产.xlsx',
    sha256: hex('c'),
    importedAt: '2026-09-01T03:04:05.000Z',
    assetCount: queue.items.length
  };

  const validated = validateQueue(queue);
  assert.equal(validated.usesCurrentFormalAssets, false);
  assert.deepEqual(validated.assetTableSource, queue.assetTableSource);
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

test('success quota accumulates proven completions from prior lazy windows in the same batch', () => {
  const preset = makePreset();
  const queue = makeQueue(preset);
  const priorWindowItem = {
    ...structuredClone(queue.items[0]),
    key: '角色:CHAR-0002-EP1',
    assetId: 'CHAR-0002-EP1',
    assetName: 'PRIOR WINDOW ASSET',
    outputPath: '输出/资产图/角色/CHAR-0002-EP1_PRIOR.png',
    assetFingerprint: hex('7'),
    assetInputFingerprint: hex('8'),
    inputFingerprint: hex('9')
  };
  delete priorWindowItem.builtinRequest;
  queue.items.push(priorWindowItem);
  const queueInfo = validateQueue(queue);
  const progress = { items: {
    [priorWindowItem.key]: {
      backend: 'builtin',
      status: 'completed',
      builtinGenerationSession: preset.confirmedAt,
      inputFingerprint: priorWindowItem.inputFingerprint,
      assetFingerprint: priorWindowItem.assetFingerprint,
      assetInputFingerprint: priorWindowItem.assetInputFingerprint
    }
  } };
  assert.equal(queueInfo.scopedKeys.has(priorWindowItem.key), false);
  assert.deepEqual(quotaSummary(
    { presetFields: preset },
    progress,
    queueInfo,
    preset.confirmedAt
  ), { limit: 5, claimed: 1, remaining: 4 });
});

test('recovered historical completions do not consume a future execution quota', () => {
  const batch = { presetFields: { confirmedAt: 'batch', generationLimit: 5 } };
  const queueInfo = {
    keys: new Set(['角色:CHAR-0001-EP1']),
    batchCandidateKeys: new Set(['角色:CHAR-0001-EP1']),
    scopedKeys: new Set(['角色:CHAR-0001-EP1']),
    itemsByKey: new Map()
  };
  const progress = { items: {
    '角色:CHAR-0001-EP1': { backend: 'builtin', status: 'completed' }
  } };
  assert.deepEqual(quotaSummary(batch, progress, queueInfo, null), {
    limit: 5,
    claimed: 0,
    remaining: 5
  });
});

test('success quota ignores failures while active work only reserves concurrent admission', () => {
  const session = '2026-08-04T01:02:03.000Z';
  const batch = { generationLimit: 2, confirmedAt: session, enabledSheets: ['角色'] };
  const keys = new Set(['success', 'active', 'failed', 'blocked', 'quarantined']);
  const successItem = {
    key: 'success',
    sheetName: '角色',
    inputFingerprint: hex('1'),
    assetFingerprint: hex('2'),
    assetInputFingerprint: hex('3')
  };
  const itemByKey = new Map([
    ['success', successItem],
    ['active', { key: 'active', sheetName: '角色' }]
  ]);
  const progress = {
    success: {
      backend: 'builtin',
      status: 'completed',
      builtinGenerationSession: session,
      inputFingerprint: successItem.inputFingerprint,
      assetFingerprint: successItem.assetFingerprint,
      assetInputFingerprint: successItem.assetInputFingerprint
    },
    active: { backend: 'builtin', status: 'generating', builtinGenerationSession: session },
    failed: { backend: 'builtin', status: 'failed', terminal: true, builtinGenerationSession: session },
    blocked: { backend: 'builtin', status: 'completed', integrityState: 'integrity_blocked', builtinGenerationSession: session },
    quarantined: { backend: 'builtin', status: 'quarantined', builtinGenerationSession: session }
  };
  const quota = getBuiltinGenerationQuotaState(batch, progress, keys, session, itemByKey);

  assert.equal(quota.claimed, 1);
  assert.equal(quota.targetSuccessCount, 2);
  assert.equal(quota.successful, 1);
  assert.equal(quota.successfulCount, 1);
  assert.equal(quota.remaining, 1);
  assert.equal(quota.active, 1);
  assert.equal(quota.reserved, 2);
  assert.equal(quota.limitReached, true);
  assert.deepEqual([...quota.successfulKeys], ['success']);
  assert.deepEqual([...quota.claimedKeys], ['success', 'active']);

  const afterFailure = getBuiltinGenerationQuotaState(batch, {
    ...progress,
    active: { backend: 'builtin', status: 'failed', terminal: true, builtinGenerationSession: session }
  }, keys, session, itemByKey);
  assert.equal(afterFailure.claimed, 1);
  assert.equal(afterFailure.remaining, 1);
  assert.equal(afterFailure.reserved, 1);
  assert.equal(afterFailure.limitReached, false);
});

test('success quota gives every selected sheet its own finite allowance', () => {
  const session = '2026-08-04T01:02:03.000Z';
  const batch = {
    generationLimit: 2,
    confirmedAt: session,
    enabledSheets: ['角色', '场景']
  };
  const makeItem = (key, sheetName, fingerprint) => ({
    key,
    sheetName,
    inputFingerprint: hex(fingerprint),
    assetFingerprint: hex(String(Number(fingerprint) + 1)),
    assetInputFingerprint: hex(String(Number(fingerprint) + 2))
  });
  const items = [
    makeItem('角色:CHAR-001', '角色', '1'),
    makeItem('角色:CHAR-002', '角色', '4'),
    makeItem('场景:ENV-001', '场景', '7'),
    makeItem('场景:ENV-002', '场景', '2')
  ];
  const itemByKey = new Map(items.map((item) => [item.key, item]));
  const completed = (item) => ({
    backend: 'builtin', status: 'completed', builtinGenerationSession: session,
    inputFingerprint: item.inputFingerprint,
    assetFingerprint: item.assetFingerprint,
    assetInputFingerprint: item.assetInputFingerprint
  });
  const progress = {
    [items[0].key]: completed(items[0]),
    [items[1].key]: completed(items[1]),
    [items[2].key]: completed(items[2]),
    [items[3].key]: { backend: 'builtin', status: 'generating', builtinGenerationSession: session }
  };
  const quota = getBuiltinGenerationQuotaState(
    batch, progress, new Set(items.map(({ key }) => key)), session, itemByKey
  );

  assert.equal(quota.targetSuccessCount, 4);
  assert.equal(quota.successful, 3);
  assert.equal(quota.remaining, 1);
  assert.deepEqual(quota.reservedBySheet, { 角色: 2, 场景: 2 });
  assert.deepEqual(quota.limitReachedBySheet, { 角色: true, 场景: true });
  assert.equal(quota.limitReached, true);
});

test('success quota fails closed for a current-session state with no proven result', () => {
  const session = '2026-08-04T01:02:03.000Z';
  const batch = { generationLimit: 2, confirmedAt: session };
  const progress = {
    unknown: { backend: 'builtin', builtinGenerationSession: session }
  };
  assert.throws(
    () => getBuiltinGenerationQuotaState(batch, progress, new Set(['unknown']), session),
    /无法证明结果/u
  );
  assert.throws(
    () => quotaSummary(
      { presetFields: { generationLimit: 2, confirmedAt: session } },
      { items: progress },
      {
        keys: new Set(['unknown']),
        batchCandidateKeys: new Set(['unknown']),
        scopedKeys: new Set(['unknown']),
        itemsByKey: new Map([['unknown', {
          key: 'unknown',
          inputFingerprint: hex('1'),
          assetFingerprint: hex('2'),
          assetInputFingerprint: hex('3')
        }]])
      },
      session
    ),
    (error) => error instanceof CodexImagegenHandoffError && error.code === 'STATE_INVALID'
  );
});

test('handoff refuses to count a completed state without exact asset-input evidence', () => {
  const preset = makePreset();
  const queue = makeQueue(preset);
  const queueInfo = validateQueue(queue);
  const item = queue.items[0];
  assert.throws(
    () => quotaSummary(
      { presetFields: preset },
      { items: {
        [item.key]: {
          backend: 'builtin',
          status: 'completed',
          builtinGenerationSession: preset.confirmedAt,
          inputFingerprint: item.inputFingerprint,
          assetFingerprint: item.assetFingerprint
        }
      } },
      queueInfo
    ),
    (error) => error instanceof CodexImagegenHandoffError && error.code === 'STATE_INVALID'
  );
});

test('a terminal queue cannot be dispatched or reused as ready work', async (context) => {
  const fixture = await makeFixture(context);
  const item = fixture.queue.items[0];
  await Promise.all([
    writeJson(fixture.storage.imageQueue, {
      ...fixture.queue,
      activeScope: { ...fixture.queue.activeScope, hasMore: false }
    }),
    writeJson(fixture.storage.imageProgress, {
      ...fixture.progress,
      items: {
        [item.key]: {
          backend: 'builtin', status: 'failed', terminal: true,
          inputFingerprint: item.inputFingerprint,
          assetFingerprint: item.assetFingerprint,
          assetInputFingerprint: item.assetInputFingerprint,
          builtinPromptFingerprint: item.builtinRequest.promptFingerprint,
          attemptLedger: { builtin: { attempts: 2, updatedAt: '2026-08-04T01:05:00.000Z' } }
        }
      }
    })
  ]);

  const summary = await fixture.service.getStatus({ projectId: 'project-a' });
  assert.equal(summary.status, 'completed');
  assert.equal(summary.reasonCode, 'QUEUE_TERMINAL');
  assert.equal(summary.counts.pending, 0);
  await assert.rejects(
    fixture.service.createNativeBridgeHandoff({ projectId: 'project-a' }),
    (error) => error instanceof CodexImagegenHandoffError && error.code === 'HANDOFF_NOT_READY'
  );
});

test('a saved batch stops dispatching after its stable generation quota is exhausted', async (context) => {
  const fixture = await makeFixture(context);
  const preset = { ...fixture.preset, generationLimit: 1 };
  const item = fixture.queue.items[0];
  const pendingItem = {
    ...structuredClone(item),
    key: '角色:CHAR-0002-EP1',
    assetId: 'CHAR-0002-EP1',
    assetName: 'SECOND PRIVATE ASSET',
    outputPath: '输出/资产图/角色/CHAR-0002-EP1_PRIVATE.png',
    assetFingerprint: hex('4'),
    assetInputFingerprint: hex('7'),
    inputFingerprint: hex('5')
  };
  const queue = {
    ...fixture.queue,
    activeScope: {
      ...fixture.queue.activeScope,
      itemKeys: [item.key],
      cursor: 2
    },
    items: [item, pendingItem, ...fixture.queue.items.slice(1)],
    builtinPromptBatch: structuredClone(preset)
  };
  await Promise.all([
    writeJson(fixture.storage.builtinPromptPreset, preset),
    writeJson(fixture.storage.imageQueue, queue),
    writeJson(fixture.storage.imageProgress, {
      ...fixture.progress,
      items: {
        [item.key]: {
          backend: 'builtin',
          status: 'completed',
          builtinGenerationSession: preset.confirmedAt,
          inputFingerprint: item.inputFingerprint,
          assetFingerprint: item.assetFingerprint,
          assetInputFingerprint: item.assetInputFingerprint,
          builtinPromptFingerprint: item.builtinRequest.promptFingerprint
        }
      }
    })
  ]);

  const summary = await fixture.service.getStatus({ projectId: 'project-a' });
  assert.equal(summary.status, 'completed');
  assert.equal(summary.reasonCode, 'GENERATION_LIMIT_REACHED');
  assert.deepEqual(summary.quota, { limit: 1, claimed: 1, remaining: 0 });
  assert.deepEqual(summary.counts, {
    total: 1, selected: 1, unselected: 0, pending: 0, completed: 1, failed: 0, active: 0
  });
  await assert.rejects(
    fixture.service.createNativeBridgeHandoff({ projectId: 'project-a' }),
    (error) => error instanceof CodexImagegenHandoffError && error.code === 'HANDOFF_NOT_READY'
  );
});

test('a retryable built-in failure remains pending instead of making progress look complete', async (context) => {
  const fixture = await makeFixture(context);
  const preset = { ...fixture.preset, generationLimit: 1 };
  const queue = { ...fixture.queue, builtinPromptBatch: structuredClone(preset) };
  const item = queue.items[0];
  await Promise.all([
    writeJson(fixture.storage.builtinPromptPreset, preset),
    writeJson(fixture.storage.imageQueue, queue),
    writeJson(fixture.storage.imageProgress, {
      ...fixture.progress,
      items: {
        [item.key]: {
          backend: 'builtin',
          status: 'failed',
          terminal: false,
          retryable: true,
          builtinGenerationSession: preset.confirmedAt,
          inputFingerprint: item.inputFingerprint,
          assetFingerprint: item.assetFingerprint,
          assetInputFingerprint: item.assetInputFingerprint,
          builtinPromptFingerprint: item.builtinRequest.promptFingerprint,
          attemptLedger: { builtin: { attempts: 1, updatedAt: '2026-08-04T01:05:00.000Z' } }
        }
      }
    })
  ]);

  const summary = await fixture.service.getStatus({ projectId: 'project-a' });
  assert.equal(summary.status, 'ready');
  assert.equal(summary.reasonCode, 'READY');
  assert.deepEqual(summary.quota, { limit: 1, claimed: 0, remaining: 1 });
  assert.deepEqual(summary.counts, {
    total: 1, selected: 1, unselected: 0, pending: 1, completed: 0, failed: 0, active: 0
  });
});

test('discarding a queue preserves progress while preventing automatic reuse', async (context) => {
  const fixture = await makeFixture(context);
  const result = await fixture.service.discardQueue({ projectId: 'project-a' });
  assert.deepEqual(result, { projectId: 'project-a', discarded: true });

  const progress = JSON.parse(await readFile(fixture.storage.imageProgress, 'utf8'));
  assert.equal(progress.version, 3);
  assert.deepEqual(progress.items, {});
  assert.equal(progress.queueCancellation.version, 1);
  assert.equal(progress.queueCancellation.routingFingerprint, fixture.queue.routingFingerprint);
  assert.equal(Number.isFinite(Date.parse(progress.queueCancellation.cancelledAt)), true);

  const summary = await fixture.service.getStatus({ projectId: 'project-a' });
  assert.equal(summary.status, 'cancelled');
  assert.equal(summary.reasonCode, 'QUEUE_CANCELLED');
  await assert.rejects(
    fixture.service.createNativeBridgeHandoff({ projectId: 'project-a' }),
    (error) => error instanceof CodexImagegenHandoffError && error.code === 'HANDOFF_NOT_READY'
  );
});

test('status fails closed for an invalid project id without resolving project storage', async (context) => {
  const fixture = await makeFixture(context);
  await assert.rejects(
    fixture.service.getStatus({ projectId: '../project-a' }),
    (error) => error instanceof CodexImagegenHandoffError && error.code === 'INVALID_PROJECT_ID'
  );
});
