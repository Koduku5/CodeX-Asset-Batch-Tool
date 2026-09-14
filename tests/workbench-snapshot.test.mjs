import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  acquirePipelineLock,
  acquireProjectExecutionLease,
  releasePipelineLock,
  releaseProjectExecutionLease
} from '../engine/scripts/lib/pipeline_runtime.mjs';
import { createCurrentFormalAssetsDocument } from '../engine/scripts/lib/formal-assets-contract.mjs';
import { screenplayStoragePaths } from '../engine/scripts/lib/project-storage-layout.mjs';
import { createWorkbookScopeReceipt } from '../engine/scripts/lib/workbook/scope-receipt.mjs';
import { IdentitySealStore } from '../src/server/screenplay-pipeline/identity-seal-store.mjs';
import { createEpisodeJsonDocument } from '../src/server/screenplay-pipeline/episode-json-service.mjs';
import { createWorkbenchSnapshotReader, getSnapshot, WORKBENCH_SNAPSHOT_SCHEMA_VERSION } from '../src/server/workbench-snapshot.mjs';
import {
  statusCounts,
  taskFromImageLock
} from '../src/server/workbench-snapshot/batch-status.mjs';
import { validateWorkbenchSnapshot } from '../src/ui/services/project-workspace.mjs';

const json = (value) => JSON.stringify(value, null, 2);
const writeJson = (root, relative, value) => writeFile(path.join(root, relative), json(value), 'utf8');
const makeRoot = async () => mkdtemp(path.join(os.tmpdir(), 'ka-workbench-snapshot-'));
const currentPipelineReading = (count, filename = '短剧本.txt') => {
  let normalizedText = '';
  const episodes = [];
  for (let episodeIndex = 1; episodeIndex <= count; episodeIndex += 1) {
    const startByte = Buffer.byteLength(normalizedText, 'utf8');
    const text = `第${episodeIndex}集\n第1场\n第${episodeIndex}集正文。\n`;
    normalizedText += text;
    const endByte = Buffer.byteLength(normalizedText, 'utf8');
    episodes.push({
      episodeIndex,
      originalLabel: `第${episodeIndex}集`,
      sourceSpan: { startByte, endByte },
      scenes: []
    });
  }
  return {
    owner: 'screenplay-pipeline',
    phase: 'frozen',
    sourceFingerprint: 'a'.repeat(64),
    sourceFilename: filename,
    sourceManifest: [{
      name: filename,
      size: Buffer.byteLength(normalizedText, 'utf8'),
      sha256: 'b'.repeat(64)
    }],
    normalizedText,
    episodes
  };
};
const mkdirs = async (root) => Promise.all([
  mkdir(path.join(root, 'cache', '累计记录'), { recursive: true }),
  mkdir(path.join(root, 'cache', '单集原文'), { recursive: true }),
  mkdir(path.join(root, 'cache', '单集分析'), { recursive: true }),
  mkdir(path.join(root, 'cache', '批量重绘'), { recursive: true }),
  mkdir(path.join(root, '输出'), { recursive: true })
]);

test('batch status counts only the frozen preparation or active window', () => {
  const confirmedAt = '2026-08-21T00:00:00.000Z';
  const queue = {
    version: 4,
    builtinPromptBatch: { confirmedAt, enabledSheets: ['角色'], generationLimit: 0 },
    preparationScope: {
      version: 1,
      batchConfirmedAt: confirmedAt,
      itemKeys: ['角色:CHAR-001-EP1'],
      hasMore: true,
      cursor: 1,
      candidateFingerprint: 'a'.repeat(64)
    },
    items: [
      {
        key: '角色:CHAR-001-EP1', sheetName: '角色', assetId: 'CHAR-001-EP1', assetName: '窗口内',
        assetFingerprint: 'a'.repeat(64), assetInputFingerprint: 'b'.repeat(64)
      },
      {
        key: '角色:CHAR-002-EP1', sheetName: '角色', assetId: 'CHAR-002-EP1', assetName: '窗口外',
        assetFingerprint: 'c'.repeat(64), assetInputFingerprint: 'd'.repeat(64)
      }
    ]
  };
  const progress = {
    items: {
      '角色:CHAR-002-EP1': { status: 'completed', backend: 'builtin' }
    }
  };
  const warnings = [];
  const prepared = statusCounts(queue, progress, 'main', warnings);
  assert.deepEqual(prepared.counts, {
    known: true,
    total: 1,
    completed: 0,
    active: 0,
    retryable: 0,
    failed: 0,
    pending: 1,
    finished: 0
  });
  assert.deepEqual(warnings, []);

  const activeQueue = {
    ...queue,
    version: 5,
    activeScope: { ...queue.preparationScope, version: 2 }
  };
  delete activeQueue.preparationScope;
  const active = statusCounts(activeQueue, progress, 'main', []);
  assert.equal(active.counts.total, 1);
  assert.equal(active.counts.completed, 0);
});

test('finite Workbench status treats a terminal failure as finished instead of phantom pending work', () => {
  const confirmedAt = '2026-08-21T00:00:00.000Z';
  const success = {
    key: '角色:CHAR-001-EP1', sheetName: '角色', assetId: 'CHAR-001-EP1', assetName: '成功',
    inputFingerprint: '1'.repeat(64), assetFingerprint: '2'.repeat(64),
    assetInputFingerprint: '3'.repeat(64)
  };
  const failed = {
    key: '角色:CHAR-002-EP1', sheetName: '角色', assetId: 'CHAR-002-EP1', assetName: '终止失败',
    inputFingerprint: '4'.repeat(64), assetFingerprint: '5'.repeat(64),
    assetInputFingerprint: '6'.repeat(64)
  };
  const queue = {
    version: 5,
    builtinPromptBatch: { confirmedAt, enabledSheets: ['角色'], generationLimit: 2 },
    activeScope: {
      version: 2,
      batchConfirmedAt: confirmedAt,
      itemKeys: [success.key, failed.key],
      hasMore: false,
      cursor: 2,
      candidateFingerprint: '7'.repeat(64)
    },
    items: [success, failed]
  };
  const progress = { items: {
    [success.key]: {
      status: 'completed', backend: 'builtin', builtinGenerationSession: confirmedAt,
      inputFingerprint: success.inputFingerprint,
      assetFingerprint: success.assetFingerprint,
      assetInputFingerprint: success.assetInputFingerprint
    },
    [failed.key]: {
      status: 'failed', backend: 'builtin', terminal: true,
      builtinGenerationSession: confirmedAt,
      inputFingerprint: failed.inputFingerprint,
      assetFingerprint: failed.assetFingerprint,
      assetInputFingerprint: failed.assetInputFingerprint
    }
  } };
  const result = statusCounts(queue, progress, 'main', []);
  assert.deepEqual(result.counts, {
    known: true,
    total: 2,
    completed: 1,
    active: 0,
    retryable: 0,
    failed: 1,
    pending: 0,
    finished: 2
  });
  assert.equal(result.mode, 'warning');
});

const durableLock = (overrides = {}) => ({
  protocolVersion: 2,
  kind: 'image_generation',
  key: 'asset-lock',
  leaseMode: 'durable',
  token: 'private-lock-token',
  processId: 4242,
  processStartTime: '2026-08-03T00:00:00.000Z',
  host: 'private-lock-host',
  createdAt: '2026-08-03T00:01:00.000Z',
  updatedAt: '2026-08-03T00:02:00.000Z',
  outputPath: 'D:\\private\\asset.png',
  ...overrides
});

test('v5 builtin locks outside the active scope are blocked instead of published', () => {
  const confirmedAt = '2026-08-21T00:00:00.000Z';
  const inside = {
    key: '角色:CHAR-001-EP1', sheetName: '角色', assetId: 'CHAR-001-EP1', assetName: '窗口内',
    assetFingerprint: 'a'.repeat(64), assetInputFingerprint: 'b'.repeat(64)
  };
  const outside = {
    key: '角色:CHAR-002-EP1', sheetName: '角色', assetId: 'CHAR-002-EP1', assetName: '窗口外',
    assetFingerprint: 'c'.repeat(64), assetInputFingerprint: 'd'.repeat(64)
  };
  const queue = {
    version: 5,
    builtinPromptBatch: { confirmedAt, enabledSheets: ['角色'], generationLimit: 0 },
    activeScope: {
      version: 2,
      batchConfirmedAt: confirmedAt,
      itemKeys: [inside.key],
      hasMore: true,
      cursor: 1,
      candidateFingerprint: 'e'.repeat(64)
    },
    items: [inside, outside]
  };
  const warnings = [];
  assert.equal(taskFromImageLock(durableLock({
    kind: 'image_generation',
    key: outside.key
  }), queue, warnings), null);
  assert.deepEqual(warnings, ['BATCH_BLOCKED_IMAGE_LOCK_OUTSIDE_ACTIVE_SCOPE:main']);

  const active = taskFromImageLock(durableLock({
    kind: 'image_generation',
    key: inside.key
  }), queue, []);
  assert.equal(active.taskId, inside.key);

  const unprovenWarnings = [];
  const unproven = statusCounts(queue, { items: {
    [inside.key]: {
      status: 'completed',
      backend: 'builtin',
      assetFingerprint: inside.assetFingerprint
    }
  } }, 'main', unprovenWarnings);
  assert.equal(unproven.counts.completed, 0);
  assert.equal(unproven.counts.pending, 1);
  assert.ok(unprovenWarnings.some((warning) => warning.startsWith(
    'BATCH_COMPLETED_IDENTITY_UNPROVEN:main:'
  )));

  const proven = statusCounts(queue, { items: {
    [inside.key]: {
      status: 'completed',
      backend: 'builtin',
      assetFingerprint: inside.assetFingerprint,
      assetInputFingerprint: inside.assetInputFingerprint
    }
  } }, 'main', []);
  assert.equal(proven.counts.completed, 1);
  assert.equal(proven.counts.pending, 0);
});

async function populateRecords(root) {
  await mkdirs(root);
  await Promise.all([
    writeJson(root, 'cache/累计记录/角色记录.json', [{ id: 'char-1' }]),
    writeJson(root, 'cache/累计记录/生物记录.json', [{ id: 'creature-1' }, { id: 'creature-2' }]),
    writeJson(root, 'cache/累计记录/群演记录.json', []),
    writeJson(root, 'cache/累计记录/场景记录.json', [{ id: 'scene-1' }]),
    writeJson(root, 'cache/累计记录/道具记录.json', [{ id: 'prop-1' }]),
    writeJson(root, 'cache/正式资产.json', createCurrentFormalAssetsDocument([
      { assetId: 'CHAR-001', category: 'characters', assetName: '角色一', scriptSetting: '', appearanceCount: 1, sourceOrder: 1 },
      { assetId: 'CREATURE-001', category: 'creatures', assetName: '生物一', scriptSetting: '', appearanceCount: 1, sourceOrder: 2 },
      { assetId: 'CREATURE-002', category: 'creatures', assetName: '生物二', scriptSetting: '', appearanceCount: 1, sourceOrder: 3 },
      { assetId: 'SCENE-001', category: 'scenes', assetName: '场景一', scriptSetting: '', appearanceCount: 1, sourceOrder: 4 },
      { assetId: 'PROP-001', category: 'props', assetName: '道具一', scriptSetting: '', appearanceCount: 1, sourceOrder: 5 }
    ])),
    writeJson(root, 'cache/累计记录/世界观记录.json', { records: [{ id: 'world-1' }] }),
    writeJson(root, 'cache/待确认记录.json', [{ id: 'pending-1' }]),
    writeJson(root, 'cache/世界观分页进度.json', { complete: false }),
    writeJson(root, 'cache/世界观总览.json', { content: '' })
  ]);
}

async function populateThroughVisualSpecs(root) {
  await populateRecords(root);
  await Promise.all([
    writeJson(root, 'cache/阅读进度.json', {
      status: 'complete', discoveredEpisodes: [1], completedEpisodes: [1]
    }),
    writeJson(root, 'cache/单集原文/第001集.json', {}),
    writeJson(root, 'cache/单集分析/第001集.json', {}),
    writeJson(root, 'cache/世界观分页进度.json', { complete: true }),
    writeJson(root, 'cache/世界观总览.json', { content: '完整世界观总览' }),
    writeJson(root, 'cache/视觉规格回填进度.json', {
      version: 1,
      status: 'complete',
      total: 5,
      completedAssetIds: ['CHAR-001', 'CREATURE-001', 'CREATURE-002', 'SCENE-001', 'PROP-001']
    }),
    writeJson(root, 'cache/待确认记录.json', [])
  ]);
}

const workbookReceipt = (workbookSha256, scope = null) => createWorkbookScopeReceipt({
  scope,
  sourceFingerprint: '1'.repeat(64),
  validationFingerprint: '2'.repeat(64),
  workbookSha256,
  updatedAt: '2026-08-03T00:00:00.000Z'
});

const sealApprovedAssets = async (root, assets = [{
  draftAssetId: 'draft-1',
  candidateIds: ['candidate-1'],
  assetId: 'CHAR-001-EP1',
  category: 'characters',
  assetName: '林默',
  scriptSetting: '',
  appearanceCount: 1,
  sourceOrder: 1
}]) => {
  await mkdir(path.join(root, 'cache', 'screenplay', '.runtime', 'transactions'), { recursive: true });
  return new IdentitySealStore(root).seal({
    sourceDraft: {
      revisionId: '00000000-0000-4000-8000-000000000001',
      draftHash: 'a'.repeat(64)
    },
    sourcePartition: {
      revisionId: '00000000-0000-4000-8000-000000000002',
      partitionHash: 'b'.repeat(64)
    },
    operationId: 'snapshot-approved-assets',
    planHash: 'c'.repeat(64),
    allocatePublication: () => ({ assets, occurrenceFacts: [] })
  });
};

const candidateProjection = (overrides = {}) => ({
  schemaVersion: 1,
  runId: 'AERUN-candidate-test',
  sourceSha256: 'a'.repeat(64),
  mode: 'candidate',
  phase: 'observation',
  byType: { characters: 3, creatures: 2, extras: 1, scenes: 4, props: 5 },
  total: 15,
  updatedAt: '2026-08-03T00:00:00.000Z',
  ...overrides
});

async function fixtureDigest(root) {
  const entries = [];
  const visit = async (directory, prefix = '') => {
    for (const entry of await (await import('node:fs/promises')).readdir(directory, { withFileTypes: true })) {
      const relative = `${prefix}${entry.name}`;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(absolute, `${relative}/`);
      else entries.push(`${relative}:${createHash('sha256').update(await readFile(absolute)).digest('hex')}`);
    }
  };
  await visit(root);
  return entries.sort();
}

test('empty project produces an explicit unknown snapshot without invented counts', async (context) => {
  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await getSnapshot(root, { now: () => new Date('2026-08-03T00:00:00.000Z') });
  assert.equal(snapshot.schemaVersion, WORKBENCH_SNAPSHOT_SCHEMA_VERSION);
  assert.equal(snapshot.observedAt, '2026-08-03T00:00:00.000Z');
  assert.deepEqual(snapshot.assetCounts, {
    known: false, mode: 'unavailable', phase: null, byType: {}, total: null,
    worldFacts: null, runId: null, updatedAt: null
  });
  assert.equal(snapshot.batch.mode, 'none');
  assert.equal(snapshot.batch.counts.known, false);
  assert.equal(snapshot.pipeline.currentTask, null);
  assert.deepEqual(snapshot.pipeline.execution, {
    liveness: 'stopped', resumable: false, owner: null, stageId: null, taskId: null, startedAt: null
  });
  assert.deepEqual(snapshot.pipeline.control, {
    canStart: false, canPause: false, nextAction: null, intent: 'none', reason: 'screenplay-required'
  });
  assert.equal(snapshot.pipeline.stages.some((stage) => stage.state === 'active'), false);
  const validated = validateWorkbenchSnapshot(snapshot);
  assert.equal(validated.pipeline.stages[0].action, 'run-split-stage');
  assert.equal(validated.pipeline.stages[5].interaction, 'configure-generation');
  assert.deepEqual(snapshot.screenplay, {
    known: true,
    state: 'empty',
    count: 0,
    files: [],
    filename: null,
    label: '尚未导入剧本',
    truncated: false
  });
  assert.equal(snapshot.source.mode, 'read-only-cache');
  assert.equal(snapshot.source.files.screenplays.state, 'missing');
});

test('external asset registration marks unrun pipeline stages as skipped and waits for output configuration', async (context) => {
  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  await mkdirs(root);
  await Promise.all([
    writeJson(root, 'cache/阅读进度.json', {
      status: 'complete', discoveredEpisodes: [1], completedEpisodes: [1]
    }),
    writeJson(root, 'cache/单集原文/第01集.json', {}),
    writeJson(root, 'cache/单集分析/第01集.json', {}),
    writeJson(root, 'cache/世界观分页进度.json', { complete: true }),
    writeJson(root, 'cache/世界观总览.json', { content: '已完成世界观总览' }),
    writeJson(root, 'cache/待确认记录.json', []),
    writeJson(root, 'cache/出图队列.json', {
      version: 4,
      items: [],
      assetRegistration: {
        version: 1,
        source: 'external-workbook',
        filename: '导演修订资产表.xlsx',
        sha256: 'a'.repeat(64),
        registeredAt: '2026-08-12T00:00:00.000Z',
        assetCount: 1,
        assets: { 角色: [], 生物: [], 群演: [], 场景: [], 道具: [] }
      },
      registrationPendingBuild: true
    })
  ]);

  const snapshot = await getSnapshot(root);
  assert.equal(snapshot.pipeline.phase, 'waiting-generation');
  assert.deepEqual(snapshot.pipeline.stages.map(({ id, state }) => [id, state]), [
    ['split', 'skipped'],
    ['analysis', 'skipped'],
    ['world-overview', 'skipped'],
    ['asset-visual-specs', 'skipped'],
    ['excel', 'waiting'],
    ['generation', 'waiting']
  ]);
  assert.deepEqual(snapshot.pipeline.externalAssetRegistration, {
    filename: '导演修订资产表.xlsx', registeredAt: '2026-08-12T00:00:00.000Z',
    assetCount: 1, pendingConfiguration: true
  });
  assert.equal(snapshot.batch.mode, 'idle');
  assert.deepEqual(validateWorkbenchSnapshot(snapshot).pipeline.externalAssetRegistration, {
    filename: snapshot.pipeline.externalAssetRegistration.filename,
    registeredAt: '2026-08-12T00:00:00.000Z',
    assetCount: 1,
    pendingConfiguration: true
  });
});

test('reimported external Excel hides the older generated queue and waits for rebuilding', async (context) => {
  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  await mkdirs(root);
  await mkdir(path.join(root, 'cache', '.runtime'), { recursive: true });
  await Promise.all([
    writeJson(root, 'cache/出图队列.json', {
      version: 4,
      builtAt: '2026-08-11T23:59:00.000Z',
      eligibilityFingerprint: `formal:${'b'.repeat(64)}`,
      items: [{
        key: '角色:CHAR-001-EP1', sheetName: '角色',
        assetFingerprint: 'c'.repeat(64), assetInputFingerprint: 'd'.repeat(64)
      }]
    }),
    writeJson(root, 'cache/出图进度.json', { version: 3, items: {
      '角色:CHAR-001-EP1': {
        status: 'completed', backend: 'builtin',
        assetFingerprint: 'c'.repeat(64), assetInputFingerprint: 'd'.repeat(64)
      }
    } }),
    writeJson(root, 'cache/外部资产注册.json', {
      version: 1,
      source: 'external-workbook',
      filename: '用户选择.xlsx',
      sha256: 'a'.repeat(64),
      registeredAt: '2026-08-12T00:00:00.000Z',
      assetCount: 1
    }),
    writeJson(root, 'cache/.runtime/external-asset-publication.json', {
      obsolete: true
    })
  ]);

  const snapshot = await getSnapshot(root);

  assert.equal(snapshot.pipeline.externalAssetRegistration.filename, '用户选择.xlsx');
  assert.equal(snapshot.pipeline.externalAssetRegistration.pendingConfiguration, true);
  assert.deepEqual(snapshot.batch.counts, {
    known: true, total: 0, completed: 0, active: 0,
    retryable: 0, failed: 0, pending: 0, finished: 0
  });
  assert.equal(snapshot.batch.mode, 'idle');
  assert.equal(snapshot.warnings.includes('EXTERNAL_ASSET_PUBLICATION_RECOVERY_REQUIRED'), false);
});

test('external v5 queue projects registered asset counts and the configured generation quota', async (context) => {
  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  await mkdirs(root);
  const confirmedAt = '2026-08-12T00:01:00.000Z';
  await writeJson(root, 'cache/正式资产.json', createCurrentFormalAssetsDocument([
    { assetId: 'CHAR-001-EP1', category: 'characters', assetName: '角色', scriptSetting: '', appearanceCount: null, sourceOrder: 1, productionNotes: '角色制作说明' },
    { assetId: 'SCENE-001-EP1', category: 'scenes', assetName: '场景', scriptSetting: '', appearanceCount: null, sourceOrder: 2, productionNotes: '场景制作说明' }
  ]));
  await writeJson(root, 'cache/出图队列.json', {
    version: 5,
    items: [
      {
        key: '角色:CHAR-001-EP1', sheetName: '角色',
        assetFingerprint: 'd'.repeat(64), assetInputFingerprint: 'e'.repeat(64)
      },
      {
        key: '场景:SCENE-001-EP1', sheetName: '场景',
        assetFingerprint: 'f'.repeat(64), assetInputFingerprint: '1'.repeat(64)
      }
    ],
    assetRegistration: {
      version: 1,
      source: 'external-workbook',
      filename: '导演资产表.xlsx',
      sha256: 'b'.repeat(64),
      registeredAt: '2026-08-12T00:00:00.000Z',
      assetCount: 2
    },
    builtinPromptBatch: {
      generationLimit: 1,
      confirmedAt,
      enabledSheets: ['角色', '场景']
    },
    activeScope: {
      version: 2,
      batchConfirmedAt: confirmedAt,
      itemKeys: ['角色:CHAR-001-EP1', '场景:SCENE-001-EP1'],
      hasMore: false,
      cursor: 2,
      candidateFingerprint: 'c'.repeat(64)
    }
  });
  await writeJson(root, 'cache/出图进度.json', { version: 3, items: {
    '角色:CHAR-001-EP1': {
      status: 'completed',
      backend: 'builtin',
      builtinGenerationSession: confirmedAt,
      assetFingerprint: 'd'.repeat(64),
      assetInputFingerprint: 'e'.repeat(64)
    }
  } });

  const snapshot = await getSnapshot(root);
  assert.deepEqual({ ...snapshot.assetCounts, updatedAt: null }, {
    known: true, mode: 'formal', phase: 'current',
    byType: { characters: 1, creatures: 0, crowds: 0, scenes: 1, props: 0 },
    total: 2, worldFacts: null, runId: null, updatedAt: null
  });
  assert.equal(Number.isFinite(Date.parse(snapshot.assetCounts.updatedAt)), true);
  assert.deepEqual(snapshot.batch.counts, {
    known: true, total: 1, completed: 1, active: 0,
    retryable: 0, failed: 0, pending: 0, finished: 1
  });
  assert.equal(snapshot.batch.mode, 'complete');
  assert.equal(snapshot.pipeline.phase, 'complete');
  assert.equal(snapshot.pipeline.state, 'complete');
});

test('screenplay source lists only direct TXT, Markdown, and DOCX names and follows safe reading-source order', async (context) => {
  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, '剧本'), { recursive: true });
  await mkdir(path.join(root, 'cache'), { recursive: true });
  await Promise.all([
    writeFile(path.join(root, '剧本', '第一部.txt'), 'private screenplay body one', 'utf8'),
    writeFile(path.join(root, '剧本', '第二部.docx'), 'private screenplay body two', 'utf8'),
    writeFile(path.join(root, '剧本', '第三部.md'), 'private screenplay body three', 'utf8'),
    writeFile(path.join(root, '剧本', '说明.pdf'), 'not a screenplay', 'utf8'),
    mkdir(path.join(root, '剧本', '假文件.txt')),
    writeJson(root, 'cache/阅读进度.json', {
      status: 'not_started',
      sources: ['../outside.txt', '第二部.docx'],
      sourceFingerprint: 'must-not-be-exposed'
    })
  ]);

  const snapshot = await getSnapshot(root);
  assert.deepEqual(snapshot.screenplay, {
    known: true,
    state: 'multiple',
    count: 3,
    files: ['第二部.docx', '第三部.md', '第一部.txt'],
    filename: '第二部.docx',
    label: '第二部.docx 等 3 个文件',
    truncated: false
  });
  assert.equal(snapshot.source.files.screenplays.state, 'directory');
  const serialized = JSON.stringify(snapshot);
  for (const secret of ['private screenplay body one', 'private screenplay body two', 'private screenplay body three', 'must-not-be-exposed', '../outside.txt']) {
    assert.equal(serialized.includes(secret), false);
  }
});

test('screenplay source rejects an escaping symlink without reading its target', async (context) => {
  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  const outside = await makeRoot(); context.after(() => rm(outside, { recursive: true, force: true }));
  await mkdir(path.join(root, '剧本'), { recursive: true });
  await writeFile(path.join(root, '剧本', '安全剧本.txt'), 'safe body', 'utf8');
  const target = path.join(outside, '越界剧本.txt');
  await writeFile(target, 'outside secret body', 'utf8');
  try {
    await symlink(target, path.join(root, '剧本', '链接剧本.txt'), 'file');
  } catch (error) {
    if (['EPERM', 'EACCES', 'EINVAL', 'ENOTSUP', 'UNKNOWN'].includes(error?.code)) {
      context.skip(`symbolic links unavailable: ${error.code}`);
      return;
    }
    throw error;
  }

  const snapshot = await getSnapshot(root);
  assert.deepEqual(snapshot.screenplay.files, ['安全剧本.txt']);
  assert.equal(snapshot.screenplay.count, 1);
  assert.equal(snapshot.screenplay.known, true);
  assert.ok(snapshot.warnings.includes('SOURCE_LINK_REJECTED:screenplays'));
  const serialized = JSON.stringify(snapshot);
  for (const secret of ['链接剧本.txt', '越界剧本.txt', 'outside secret body', outside]) {
    assert.equal(serialized.includes(secret), false);
  }
});

test('analysis snapshot reports real episode and registry counts without a fabricated per-item percentage', async (context) => {
  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  await populateRecords(root);
  await writeJson(root, 'cache/阅读进度.json', {
    status: 'in_progress', discoveredEpisodes: [1, 2, 3], completedEpisodes: [1, 2],
    currentEpisode: 3, currentStartedAt: '2026-08-03T00:00:00.000Z', currentSessionToken: 'do-not-expose'
  });
  await Promise.all([1, 2, 3].map((episode) => writeJson(root, `cache/单集原文/${String(episode).padStart(3, '0')}.json`, {})));
  await Promise.all([1, 2].map((episode) => writeJson(root, `cache/单集分析/${String(episode).padStart(3, '0')}.json`, {})));
  const snapshot = await getSnapshot(root);
  assert.equal(snapshot.assetCounts.known, true);
  assert.equal(snapshot.assetCounts.mode, 'formal');
  assert.equal(snapshot.assetCounts.phase, 'current');
  assert.equal(snapshot.assetCounts.total, 5);
  assert.deepEqual(snapshot.assetCounts.byType, { characters: 1, creatures: 2, crowds: 0, scenes: 1, props: 1 });
  assert.equal(snapshot.assetCounts.worldFacts, 1);
  assert.equal(snapshot.assetCounts.runId, null);
  assert.ok(Number.isFinite(Date.parse(snapshot.assetCounts.updatedAt)));
  assert.equal(snapshot.pending.count, 1);
  assert.deepEqual(snapshot.pipeline.stages.map((stage) => stage.id), ['split', 'analysis', 'world-overview', 'asset-visual-specs', 'excel', 'generation']);
  assert.deepEqual(snapshot.pipeline.stages.find((stage) => stage.id === 'split').progress, { mode: 'determinate', done: 3, total: 3 });
  assert.equal(snapshot.pipeline.stages.find((stage) => stage.id === 'analysis').state, 'active');
  assert.deepEqual(snapshot.pipeline.stages.find((stage) => stage.id === 'analysis').progress, { mode: 'determinate', done: 2, total: 3 });
  assert.equal(snapshot.pipeline.currentTask.label, '第 3 集分析');
  assert.equal(snapshot.pipeline.state, 'waiting');
  assert.deepEqual(snapshot.pipeline.execution, {
    liveness: 'stopped', resumable: true, owner: null, stageId: 'analysis', taskId: null, startedAt: null
  });
  assert.deepEqual(snapshot.pipeline.control, {
    canStart: true, canPause: false, nextAction: 'run-full-pipeline', intent: 'resume', reason: 'ready'
  });
  assert.deepEqual(snapshot.pipeline.currentTask.progress, { mode: 'indeterminate' });
  assert.equal(JSON.stringify(snapshot).includes('do-not-expose'), false);
  assert.equal(JSON.stringify(snapshot).includes('percent'), false);
});

test('active asset-engine run exposes its run-bound candidate counts ahead of formal records', async (context) => {
  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  await populateRecords(root);
  await Promise.all([
    writeJson(root, 'cache/阅读进度.json', {
      status: 'ready',
      assetEngineProtocolVersion: 1,
      assetEngineRunId: 'AERUN-candidate-test',
      sourceSha256: 'a'.repeat(64),
      discoveredEpisodes: [1],
      completedEpisodes: []
    }),
    writeJson(root, 'cache/资产拆分概览.json', candidateProjection())
  ]);

  const snapshot = await getSnapshot(root);
  assert.deepEqual(snapshot.assetCounts, {
    known: true,
    mode: 'candidate',
    phase: 'observation',
    byType: { characters: 3, creatures: 2, crowds: 1, scenes: 4, props: 5 },
    total: 15,
    worldFacts: null,
    runId: 'AERUN-candidate-test',
    updatedAt: '2026-08-03T00:00:00.000Z'
  });
  assert.deepEqual(validateWorkbenchSnapshot(snapshot).assetCounts, snapshot.assetCounts);
});

test('stale candidate projection is rejected without exposing a previous formal run', async (context) => {
  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  await populateRecords(root);
  await Promise.all([
    writeJson(root, 'cache/阅读进度.json', {
      status: 'ready',
      assetEngineProtocolVersion: 1,
      assetEngineRunId: 'AERUN-current-test',
      sourceSha256: 'b'.repeat(64),
      discoveredEpisodes: [1],
      completedEpisodes: []
    }),
    writeJson(root, 'cache/资产拆分概览.json', candidateProjection())
  ]);

  const snapshot = await getSnapshot(root);
  assert.equal(snapshot.assetCounts.mode, 'unavailable');
  assert.equal(snapshot.assetCounts.total, null);
  assert.deepEqual(snapshot.assetCounts.byType, {});
  assert.ok(snapshot.warnings.includes('ASSET_COUNT_PROJECTION_STALE'));
});

test('invalid current-run projections fail closed instead of exposing previous formal counts', async (context) => {
  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  await populateRecords(root);
  await writeJson(root, 'cache/阅读进度.json', {
    status: 'ready',
    assetEngineProtocolVersion: 1,
    assetEngineRunId: 'AERUN-candidate-test',
    sourceSha256: 'a'.repeat(64),
    discoveredEpisodes: [1],
    completedEpisodes: []
  });
  const malformed = candidateProjection({
    byType: { characters: -1, creatures: 2, extras: 1, scenes: 4, props: 5 },
    unexpected: true
  });
  await writeJson(root, 'cache/资产拆分概览.json', malformed);

  const snapshot = await getSnapshot(root);
  assert.equal(snapshot.assetCounts.mode, 'unavailable');
  assert.deepEqual(snapshot.assetCounts.byType, {});
  assert.ok(snapshot.warnings.includes('ASSET_COUNT_PROJECTION_INVALID'));
});

test('missing current formal assets cannot fall back to cumulative records', async (context) => {
  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  await populateRecords(root);
  await rm(path.join(root, 'cache', '正式资产.json'));

  const snapshot = await getSnapshot(root);
  assert.deepEqual(snapshot.assetCounts.byType, {});
  assert.equal(snapshot.assetCounts.known, false);
  assert.equal(snapshot.assetCounts.mode, 'unavailable');
  assert.equal(snapshot.assetCounts.phase, null);
  assert.equal(snapshot.assetCounts.total, null);
  assert.equal(snapshot.assetCounts.worldFacts, null);
  assert.deepEqual(validateWorkbenchSnapshot(snapshot).assetCounts, snapshot.assetCounts);
});

test('damaged current formal assets fail closed instead of reading cumulative records', async (context) => {
  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  await populateRecords(root);
  await writeFile(path.join(root, 'cache', '正式资产.json'), '{broken', 'utf8');

  const snapshot = await getSnapshot(root);
  assert.equal(snapshot.assetCounts.mode, 'unavailable');
  assert.deepEqual(snapshot.assetCounts.byType, {});
  assert.ok(snapshot.warnings.some((warning) => warning.startsWith('SOURCE_INVALID_JSON:')));
});

test('parallel analysis snapshot exposes readable candidate and coreference progress', async (context) => {
  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  await populateRecords(root);
  await writeJson(root, 'cache/阅读进度.json', {
    status: 'in_progress', analysisProtocolVersion: 2,
    analysisPhase: 'candidate_extraction',
    discoveredEpisodes: [1, 2, 3], completedEpisodes: [],
    candidateCompletedEpisodes: [1], activeEpisodes: [2, 3],
    coreferenceStatus: 'not_started', coreferenceCaseTotal: 0,
    coreferenceCompletedCaseCount: 0,
    pipelineStartedAt: '2026-08-03T00:00:00.000Z', currentEpisode: null
  });
  await Promise.all([1, 2, 3].map((episode) => (
    writeJson(root, `cache/单集原文/第${String(episode).padStart(3, '0')}集.json`, {})
  )));

  const candidateSnapshot = await getSnapshot(root);
  const validatedCandidate = validateWorkbenchSnapshot(candidateSnapshot);
  const candidateStage = validatedCandidate.pipeline.stages.find((stage) => stage.id === 'analysis');
  assert.deepEqual(candidateStage.progress, { mode: 'determinate', done: 1, total: 3 });
  assert.deepEqual(candidateStage.analysisDetail, {
    phase: 'candidate_extraction',
    candidate: { completed: 1, total: 3 },
    activeEpisodes: [2, 3],
    coreference: { status: 'not_started', completed: 0, total: 0 },
    residual: { status: 'not_started', completed: 0, total: 0 }
  });
  assert.equal(candidateStage.currentEpisode, null);
  assert.equal(candidateSnapshot.pipeline.currentTask.label, '候选提取 1/3 集');

  await writeJson(root, 'cache/阅读进度.json', {
    status: 'in_progress', analysisProtocolVersion: 2,
    analysisPhase: 'coreference_resolution',
    discoveredEpisodes: [1, 2, 3], completedEpisodes: [],
    candidateCompletedEpisodes: [1, 2, 3], activeEpisodes: [],
    coreferenceStatus: 'in_progress', coreferenceCaseTotal: 7,
    coreferenceCompletedCaseCount: 3,
    pipelineStartedAt: '2026-08-03T00:00:00.000Z', currentEpisode: null
  });
  const resolverSnapshot = await getSnapshot(root);
  const resolverStage = resolverSnapshot.pipeline.stages.find((stage) => stage.id === 'analysis');
  assert.deepEqual(resolverStage.progress, { mode: 'determinate', done: 3, total: 7 });
  assert.equal(resolverSnapshot.pipeline.currentTask.label, '身份与视觉形态 3/7 案件');

  await writeJson(root, 'cache/阅读进度.json', {
    status: 'in_progress', analysisProtocolVersion: 2,
    analysisPhase: 'residual_review',
    discoveredEpisodes: [1, 2, 3], completedEpisodes: [],
    candidateCompletedEpisodes: [1, 2, 3], activeEpisodes: [],
    coreferenceStatus: 'ready_to_finalize', coreferenceCaseTotal: 7,
    coreferenceCompletedCaseCount: 7,
    residualStatus: 'preparing', residualCaseTotal: 0,
    residualCompletedCaseCount: 0,
    pipelineStartedAt: '2026-08-03T00:00:00.000Z', currentEpisode: null
  });
  const legacyResidualTargetingSnapshot = validateWorkbenchSnapshot(await getSnapshot(root));
  const residualTargetingStage = legacyResidualTargetingSnapshot.pipeline.stages.find(
    (stage) => stage.id === 'analysis'
  );
  assert.equal(residualTargetingStage.analysisDetail.phase, 'residual_targeting');
  assert.deepEqual(residualTargetingStage.progress, { mode: 'indeterminate' });
  assert.equal(legacyResidualTargetingSnapshot.pipeline.currentTask.label, '残余目标生成');

  await writeJson(root, 'cache/阅读进度.json', {
    status: 'in_progress', analysisProtocolVersion: 2,
    analysisPhase: 'residual_resolution',
    discoveredEpisodes: [1, 2, 3], completedEpisodes: [],
    candidateCompletedEpisodes: [1, 2, 3], activeEpisodes: [],
    coreferenceStatus: 'ready_to_finalize', coreferenceCaseTotal: 7,
    coreferenceCompletedCaseCount: 7,
    residualStatus: 'in_progress', residualCaseTotal: 4,
    residualCompletedCaseCount: 2,
    pipelineStartedAt: '2026-08-03T00:00:00.000Z', currentEpisode: null
  });
  const residualResolverSnapshot = await getSnapshot(root);
  const residualResolverStage = residualResolverSnapshot.pipeline.stages.find((stage) => stage.id === 'analysis');
  assert.deepEqual(residualResolverStage.progress, { mode: 'determinate', done: 2, total: 4 });
  assert.equal(residualResolverSnapshot.pipeline.currentTask.label, '残余身份与视觉形态 2/4 案件');

  await writeJson(root, 'cache/阅读进度.json', {
    status: 'complete', analysisProtocolVersion: 2,
    analysisPhase: 'complete',
    discoveredEpisodes: [1, 2, 3], completedEpisodes: [1, 2, 3],
    candidateCompletedEpisodes: [1, 2, 3], activeEpisodes: [],
    coreferenceStatus: 'pending_review', coreferenceCaseTotal: 7,
    coreferenceCompletedCaseCount: 7,
    residualStatus: 'complete', residualCaseTotal: 4,
    residualCompletedCaseCount: 4,
    pipelineStartedAt: '2026-08-03T00:00:00.000Z', currentEpisode: null
  });
  const completedSnapshot = validateWorkbenchSnapshot(await getSnapshot(root));
  const completedAnalysisStage = completedSnapshot.pipeline.stages.find(
    (stage) => stage.id === 'analysis'
  );
  assert.equal(completedAnalysisStage.analysisDetail.residual.status, 'complete');
});

test('a live pipeline lease is distinct from resumable progress and supplies server controls', async (context) => {
  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  await populateRecords(root);
  await writeJson(root, 'cache/阅读进度.json', {
    status: 'in_progress', discoveredEpisodes: [1], completedEpisodes: [],
    currentEpisode: 1, currentStartedAt: '2026-08-03T00:00:00.000Z'
  });
  await writeJson(root, 'cache/单集原文/第001集.json', {});
  const lease = await acquireProjectExecutionLease(path.join(root, 'cache'), {
    executionId: `execution-${'f'.repeat(32)}`,
    owner: 'pipeline',
    state: 'running',
    phase: 'world-overview',
    label: '本地流水线任务',
    action: 'run-full-pipeline',
    taskId: 'task-analysis-live'
  });
  context.after(() => releaseProjectExecutionLease(path.join(root, 'cache'), {
    executionId: lease.executionId, owner: lease.owner, token: lease.token
  }).catch(() => {}));

  const snapshot = await getSnapshot(root);
  assert.deepEqual(snapshot.pipeline.execution, {
    liveness: 'live',
    resumable: false,
    owner: 'pipeline',
    stageId: 'world-overview',
    taskId: 'task-analysis-live',
    startedAt: lease.startedAt
  });
  assert.deepEqual(snapshot.pipeline.control, {
    canStart: false,
    canPause: true,
    nextAction: null,
    intent: 'none',
    reason: 'execution-active'
  });
  assert.equal(snapshot.pipeline.currentTask.taskId, 'task-analysis-live');
  assert.equal(JSON.stringify(snapshot).includes(lease.executionId), false);
});

test('visual specification progress exposes only the current asset identity below total progress', async (context) => {
  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  await populateRecords(root);
  await writeJson(root, 'cache/阅读进度.json', {
    status: 'complete', discoveredEpisodes: [1], completedEpisodes: [1], currentEpisode: null,
    pipelineStartedAt: '2026-08-03T00:00:00.000Z'
  });
  await writeJson(root, 'cache/单集原文/第001集.json', {});
  await writeJson(root, 'cache/单集分析/第001集.json', {});
  await writeJson(root, 'cache/世界观分页进度.json', { complete: true });
  await writeJson(root, 'cache/世界观总览.json', { content: '完整世界观总览' });
  await writeJson(root, 'cache/视觉规格回填进度.json', {
    version: 1,
    status: 'in_progress',
    overviewFingerprint: 'private-overview-fingerprint',
    assetFactsFingerprint: 'private-asset-fingerprint',
    total: 5,
    completedAssetIds: ['CHAR-001-EP1', 'CREATURE-001-EP1'],
    current: {
      category: 'characters', categoryLabel: '角色', assetId: 'CHAR-008-EP3',
      assetName: '不可公开到日志的角色名', requestToken: 'private-request-token',
      startedAt: '2026-08-03T00:02:00.000Z'
    },
    startedAt: '2026-08-03T00:01:00.000Z',
    updatedAt: '2026-08-03T00:02:00.000Z',
    completedAt: null
  });

  const snapshot = await getSnapshot(root);
  const stage = snapshot.pipeline.stages.find((item) => item.id === 'asset-visual-specs');
  assert.equal(snapshot.pipeline.phase, 'asset-visual-specs');
  assert.equal(stage.state, 'active');
  assert.deepEqual(stage.progress, { mode: 'determinate', done: 2, total: 5 });
  assert.equal(snapshot.pipeline.currentTask.label, '角色 CHAR-008-EP3');
  assert.equal(snapshot.pipeline.currentTask.assetId, 'CHAR-008-EP3');
  assert.equal(snapshot.pipeline.currentTask.sheetName, '角色');
  assert.equal(snapshot.pipeline.execution.liveness, 'stopped');
  assert.equal(snapshot.pipeline.execution.resumable, true);
  assert.equal(snapshot.pipeline.control.nextAction, null);
  assert.equal(snapshot.pipeline.control.canStart, false);
  assert.equal(snapshot.pipeline.control.reason, 'pending-assets');
  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes('private-request-token'), false);
  assert.equal(serialized.includes('private-overview-fingerprint'), false);
  assert.equal(serialized.includes('private-asset-fingerprint'), false);
});

test('generation progress remains visible without inventing a live project execution', async (context) => {
  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  await populateRecords(root);
  await writeJson(root, 'cache/出图队列.json', { version: 4, operation: 'generate', items: [
    { key: 'asset-001', assetFingerprint: 'a'.repeat(64), assetInputFingerprint: 'b'.repeat(64) },
    { key: 'asset-002', assetId: 'PROP-002', assetName: '折叠终端', sheetName: '道具' },
    { key: 'asset-003' }
  ] });
  await writeJson(root, 'cache/出图进度.json', { version: 3, items: {
    'asset-001': {
      status: 'completed', backend: 'builtin',
      assetFingerprint: 'a'.repeat(64), assetInputFingerprint: 'b'.repeat(64)
    },
    'asset-002': { status: 'generating', backend: 'api', token: 'secret-token', prompt: 'private prompt' },
    'asset-003': { status: 'failed', backend: 'api', terminal: true, error: 'secret failure details' }
  } });
  const snapshot = await getSnapshot(root);
  assert.equal(snapshot.batch.mode, 'active');
  assert.equal(snapshot.batch.integrity, 'status-only');
  assert.deepEqual(snapshot.batch.counts, { known: true, total: 3, completed: 1, active: 1, retryable: 0, failed: 1, pending: 0, finished: 2 });
  assert.equal(snapshot.batch.activeTask.label, 'PROP-002 折叠终端');
  assert.equal(snapshot.batch.activeTask.backend, 'api');
  assert.deepEqual(snapshot.batch.activeTask.progress, { mode: 'indeterminate' });
  assert.equal(snapshot.pipeline.stages.find((stage) => stage.id === 'generation').state, 'active');
  assert.equal(snapshot.pipeline.execution.liveness, 'stopped');
  assert.equal(snapshot.pipeline.execution.owner, null);
  assert.equal(snapshot.pipeline.state, 'waiting');
  assert.equal(snapshot.pipeline.control.canStart, false);
  assert.equal(snapshot.pipeline.control.reason, 'execution-active');
  const text = JSON.stringify(snapshot);
  for (const secret of ['secret-token', 'private prompt', 'secret failure details', root]) assert.equal(text.includes(secret), false);
});

test('generation transition markers remain active while claim or pause is settling', async (context) => {
  for (const transition of ['claim_pending', 'pause_pending']) {
    const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
    await mkdirs(root);
    await writeJson(root, 'cache/出图队列.json', { operation: 'generate', items: [
      { key: `asset-${transition}`, assetId: 'CHAR-001-EP1', assetName: '测试角色', sheetName: '角色' }
    ] });
    await writeJson(root, 'cache/出图进度.json', { items: {
      [`asset-${transition}`]: { transition, backend: 'builtin', updatedAt: '2026-08-03T00:03:00.000Z' }
    } });
    const snapshot = await getSnapshot(root);
    assert.equal(snapshot.batch.mode, 'active');
    assert.equal(snapshot.batch.counts.active, 1);
    assert.equal(snapshot.pipeline.phase, 'generation');
    assert.equal(snapshot.pipeline.currentTask.label, 'CHAR-001-EP1 测试角色');
    assert.equal(snapshot.pipeline.currentTask.backend, 'builtin');
  }
});

test('legal image locks project active generation while other lock kinds do not', async (context) => {
  for (const [kind, key, backend] of [
    ['image_generation', 'asset-lock', 'builtin'],
    ['image_generation_batch', 'api_batch', 'api']
  ]) {
    const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
    await mkdirs(root);
    await writeJson(root, 'cache/出图队列.json', { operation: 'generate', items: [
      { key: 'asset-lock', assetId: 'PROP-002', assetName: '折叠终端', sheetName: '道具' }
    ] });
    await writeJson(root, 'cache/出图进度.json', { items: {} });
    await writeJson(root, 'cache/.pipeline.lock', durableLock({ kind, key }));
    const snapshot = await getSnapshot(root);
    assert.equal(snapshot.batch.mode, 'active');
    assert.equal(snapshot.pipeline.phase, 'generation');
    assert.equal(snapshot.pipeline.currentTask.backend, backend);
    const serialized = JSON.stringify(snapshot);
    for (const secret of ['private-lock-token', 'private-lock-host', 'asset.png', 'processId']) {
      assert.equal(serialized.includes(secret), false);
    }
  }

  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  await mkdirs(root);
  await writeJson(root, 'cache/出图队列.json', { operation: 'generate', items: [] });
  await writeJson(root, 'cache/出图进度.json', { items: {} });
  await writeJson(root, 'cache/.pipeline.lock', durableLock({ kind: 'analysis_episode', key: 'episode:1' }));
  const snapshot = await getSnapshot(root);
  assert.notEqual(snapshot.batch.mode, 'active');
  assert.notEqual(snapshot.pipeline.phase, 'generation');
  assert.equal(snapshot.pipeline.currentTask, null);
});

test('unexpired builtin execution lease supplies stable task identity without changing the DTO', async (context) => {
  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  await mkdirs(root);
  await writeJson(root, 'cache/出图队列.json', { operation: 'generate', items: [
    { key: 'asset-lock', assetId: 'CHAR-001-EP1', assetName: '主角', sheetName: '角色' }
  ] });
  await writeJson(root, 'cache/出图进度.json', { items: {} });
  const executionId = `execution-${'a'.repeat(32)}`;
  await writeJson(root, 'cache/.pipeline.execution.lock', durableLock({
    kind: 'project_execution', key: executionId, executionId, executionVersion: 1,
    owner: 'builtin-imagegen', state: 'dispatching', phase: 'generation',
    label: '等待内置 ImageGen 接管', startedAt: '2026-08-03T00:01:30.000Z',
    expiresAt: '2026-08-03T00:10:00.000Z'
  }));

  const active = await getSnapshot(root, { now: () => new Date('2026-08-03T00:05:00.000Z') });
  assert.equal(active.pipeline.phase, 'generation');
  assert.equal(active.pipeline.currentTask.taskId, 'execution:builtin-imagegen:generation');
  assert.equal(active.pipeline.currentTask.label, '等待内置 ImageGen 接管');
  assert.equal(active.source.files.executionLock, undefined);
  const expired = await getSnapshot(root, { now: () => new Date('2026-08-03T00:11:00.000Z') });
  assert.notEqual(expired.batch.mode, 'active');

  await writeJson(root, 'cache/出图进度.json', { items: {
    'asset-lock': { status: 'generating', backend: 'builtin', startedAt: '2026-08-03T00:04:00.000Z' }
  } });
  const withItem = await getSnapshot(root, { now: () => new Date('2026-08-03T00:05:00.000Z') });
  assert.equal(withItem.pipeline.currentTask.taskId, 'execution:builtin-imagegen:generation');
  assert.equal(withItem.pipeline.currentTask.startedAt, '2026-08-03T00:01:30.000Z');
  assert.equal(withItem.pipeline.currentTask.label, 'CHAR-001-EP1 主角');
  assert.equal(withItem.pipeline.currentTask.assetId, 'CHAR-001-EP1');
  assert.equal(withItem.pipeline.currentTask.sheetName, '角色');
  const serialized = JSON.stringify(withItem);
  assert.equal(serialized.includes(executionId), false);
  for (const secret of ['private-lock-token', 'private-lock-host', 'asset.png', 'processId']) {
    assert.equal(serialized.includes(secret), false);
  }
});

test('invalid JSON is retried, redacted, and downgraded to a warning', async (context) => {
  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  await mkdirs(root);
  await writeFile(path.join(root, 'cache', '出图队列.json'), '{broken', 'utf8');
  await writeJson(root, 'cache/出图进度.json', { version: 3, items: {} });
  const snapshot = await createWorkbenchSnapshotReader(root, { retryDelayMs: 0 }).getSnapshot();
  assert.equal(snapshot.batch.mode, 'none');
  assert.ok(snapshot.warnings.includes('SOURCE_INVALID_JSON:mainQueue'));
  assert.equal(snapshot.source.files.mainQueue.state, 'invalid');
  assert.equal(JSON.stringify(snapshot).includes('出图队列.json'), false);
});

test('an unreadable execution lease fails controls closed instead of guessing liveness', async (context) => {
  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  await mkdirs(root);
  await writeFile(path.join(root, 'cache', '.pipeline.execution.lock'), '{broken', 'utf8');
  const snapshot = await createWorkbenchSnapshotReader(root, { retryDelayMs: 0 }).getSnapshot();
  assert.equal(snapshot.pipeline.execution.liveness, 'unknown');
  assert.equal(snapshot.pipeline.control.canStart, false);
  assert.equal(snapshot.pipeline.control.reason, 'execution-unknown');
  assert.equal(snapshot.pipeline.state, 'warning');
  assert.ok(snapshot.warnings.includes('SOURCE_INVALID_JSON:executionLock'));
});

test('directory and semantically invalid execution leases fail liveness closed', async (context) => {
  for (const fixture of ['directory', 'invalid-object']) {
    const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
    await mkdirs(root);
    const leasePath = path.join(root, 'cache', '.pipeline.execution.lock');
    if (fixture === 'directory') await mkdir(leasePath);
    else await writeJson(root, 'cache/.pipeline.execution.lock', { protocolVersion: 2 });

    const snapshot = await getSnapshot(root);
    assert.equal(snapshot.pipeline.execution.liveness, 'unknown', fixture);
    assert.equal(snapshot.pipeline.state, 'warning', fixture);
    assert.equal(snapshot.pipeline.control.reason, 'execution-unknown', fixture);
    assert.equal(snapshot.pipeline.control.canStart, false, fixture);
    assert.ok(snapshot.warnings.includes(
      fixture === 'directory' ? 'EXECUTION_LEASE_UNAVAILABLE' : 'EXECUTION_LEASE_INVALID'
    ));
  }
});

test('a rejected execution lease symlink cannot be treated as a missing lease', async (context) => {
  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  const outside = await makeRoot(); context.after(() => rm(outside, { recursive: true, force: true }));
  await mkdirs(root);
  const target = path.join(outside, 'execution-lock.json');
  await writeJson(outside, 'execution-lock.json', {});
  try {
    await symlink(target, path.join(root, 'cache', '.pipeline.execution.lock'), 'file');
  } catch (error) {
    if (['EPERM', 'EACCES', 'EINVAL', 'ENOTSUP', 'UNKNOWN'].includes(error?.code)) {
      context.skip(`symbolic links unavailable: ${error.code}`);
      return;
    }
    throw error;
  }
  const snapshot = await getSnapshot(root);
  assert.equal(snapshot.pipeline.execution.liveness, 'unknown');
  assert.equal(snapshot.pipeline.control.reason, 'execution-unknown');
  assert.ok(snapshot.warnings.includes('SOURCE_LINK_REJECTED:executionLock'));
});

test('an expired but valid execution lease is known and stopped', async (context) => {
  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  await mkdirs(root);
  const executionId = `execution-${'b'.repeat(32)}`;
  await writeJson(root, 'cache/.pipeline.execution.lock', durableLock({
    kind: 'project_execution', key: executionId, executionId, executionVersion: 1,
    owner: 'builtin-imagegen', state: 'dispatching', phase: 'generation',
    label: 'expired generation', startedAt: '2026-08-03T00:00:00.000Z',
    expiresAt: '2026-08-03T00:01:00.000Z'
  }));
  const snapshot = await getSnapshot(root, { now: () => new Date('2026-08-03T00:02:00.000Z') });
  assert.equal(snapshot.pipeline.execution.liveness, 'stopped');
  assert.equal(snapshot.pipeline.execution.owner, null);
  assert.equal(snapshot.pipeline.state, 'waiting');
  assert.equal(snapshot.pipeline.control.reason, 'screenplay-required');
});

test('server operation execution exposes no pipeline stage or execution id', async (context) => {
  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  await mkdirs(root);
  const lease = await acquireProjectExecutionLease(path.join(root, 'cache'), {
    executionId: `execution-${'c'.repeat(32)}`,
    owner: 'server-operation', state: 'running', phase: 'operation',
    label: 'server operation', action: 'test-operation'
  });
  context.after(() => releaseProjectExecutionLease(path.join(root, 'cache'), {
    executionId: lease.executionId, owner: lease.owner, token: lease.token
  }).catch(() => {}));

  const snapshot = await getSnapshot(root);
  assert.equal(snapshot.pipeline.execution.liveness, 'live');
  assert.equal(snapshot.pipeline.execution.stageId, null);
  assert.equal(snapshot.pipeline.currentTask.taskId, 'execution:server-operation:operation');
  assert.equal(snapshot.pipeline.currentTask.scope, 'operation');
  assert.equal(JSON.stringify(snapshot).includes(lease.executionId), false);
});

test('external registration mutation admission never appears as a pipeline current task', async (context) => {
  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  await mkdirs(root);
  const cacheDir = path.join(root, 'cache');
  const operationLockPath = screenplayStoragePaths(cacheDir).operationLock;
  const guard = await acquirePipelineLock(operationLockPath, {
    kind: 'external_asset_registration',
    key: 'project-a',
    leaseMode: 'transient'
  });
  context.after(() => releasePipelineLock(operationLockPath, { token: guard.token }).catch(() => {}));

  const snapshot = await getSnapshot(root);
  assert.equal(snapshot.pipeline.currentTask, null);
  assert.deepEqual(snapshot.pipeline.execution, {
    liveness: 'stopped', resumable: false, owner: null, stageId: null, taskId: null, startedAt: null
  });
  assert.equal(JSON.stringify(snapshot).includes('external_asset_registration'), false);
});

test('only a full receipt matching the workbook SHA completes the Excel stage', async (context) => {
  const workbookBytes = Buffer.from('trusted workbook fixture');
  const sha256 = createHash('sha256').update(workbookBytes).digest('hex');
  const fixtures = [
    { name: 'missing', receipt: null, warning: 'WORKBOOK_RECEIPT_MISSING' },
    {
      name: 'scoped',
      receipt: workbookReceipt(sha256, { episodeStart: 1, episodeEnd: 1, assetTypes: ['characters'] }),
      warning: 'WORKBOOK_RECEIPT_SCOPED'
    },
    { name: 'mismatch', receipt: workbookReceipt('0'.repeat(64)), warning: 'WORKBOOK_RECEIPT_SHA_MISMATCH' }
  ];

  for (const fixture of fixtures) {
    const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
    await populateThroughVisualSpecs(root);
    await writeFile(path.join(root, '输出', '剧本资产制表.xlsx'), workbookBytes);
    if (fixture.receipt) await writeJson(root, 'cache/资产表范围.json', fixture.receipt);
    const snapshot = await getSnapshot(root);
    assert.equal(snapshot.pipeline.phase, 'excel', fixture.name);
    assert.equal(snapshot.pipeline.stages.find((stage) => stage.id === 'excel').state, 'waiting', fixture.name);
    assert.equal(snapshot.pipeline.control.canStart, true, fixture.name);
    assert.equal(snapshot.pipeline.control.nextAction, 'validate-and-build-workbook', fixture.name);
    assert.ok(snapshot.warnings.includes(fixture.warning), fixture.name);
  }

  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  await populateThroughVisualSpecs(root);
  await writeFile(path.join(root, '输出', '剧本资产制表.xlsx'), workbookBytes);
  await writeJson(root, 'cache/资产表范围.json', workbookReceipt(sha256));
  const snapshot = await getSnapshot(root);
  assert.equal(snapshot.pipeline.phase, 'waiting-generation');
  assert.equal(snapshot.pipeline.stages.find((stage) => stage.id === 'excel').state, 'complete');
  assert.equal(snapshot.warnings.some((warning) => warning.startsWith('WORKBOOK_')), false);
});

test('current screenplay-pipeline files drive the original six workbench stage cards after restart', async (context) => {
  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'cache', 'screenplay', '元数据'), { recursive: true });
  await mkdir(path.join(root, 'cache', 'screenplay', '单集原文'), { recursive: true });
  await mkdir(path.join(root, 'cache', 'screenplay', '世界观'), { recursive: true });
  await mkdir(path.join(root, 'cache', 'screenplay', '交付'), { recursive: true });
  await mkdir(path.join(root, '输出'), { recursive: true });
  await writeJson(root, 'cache/.layout.json', { owner: 'ka-project-storage', version: 4 });
  const reading = currentPipelineReading(3, '3集剧本测试.docx');
  await writeJson(root, 'cache/screenplay/元数据/阅读进度.json', reading);
  for (const episodeIndex of [1, 2, 3]) {
    await writeJson(
      root,
      `cache/screenplay/单集原文/第${String(episodeIndex).padStart(4, '0')}集.json`,
      createEpisodeJsonDocument(reading, reading.episodes[episodeIndex - 1])
    );
  }
  await sealApprovedAssets(root);
  await writeJson(root, 'cache/screenplay/正式资产.json', createCurrentFormalAssetsDocument([{
    assetId: 'CHAR-001-EP1', category: 'characters', assetName: '林默', scriptSetting: '',
    appearanceCount: 1, sourceOrder: 1, productionNotes: '保持银灰色常服'
  }]));
  await writeJson(root, 'cache/screenplay/世界观/总览.json', { genre: '都市', content: '完整世界观' });
  const workbookBytes = Buffer.from('current screenplay pipeline workbook');
  const workbookSha256 = createHash('sha256').update(workbookBytes).digest('hex');
  await writeFile(path.join(root, '输出', '剧本资产制表.xlsx'), workbookBytes);
  await writeJson(root, 'cache/screenplay/交付/资产表范围.json', workbookReceipt(workbookSha256));

  const snapshot = await getSnapshot(root);
  assert.deepEqual(snapshot.pipeline.stages.slice(0, 5).map(({ id, state }) => [id, state]), [
    ['split', 'complete'],
    ['analysis', 'complete'],
    ['world-overview', 'complete'],
    ['asset-visual-specs', 'complete'],
    ['excel', 'complete']
  ]);
  assert.equal(snapshot.pipeline.phase, 'waiting-generation');
});

test('unrelated or legacy-named JSON files cannot mark screenplay split complete', async (context) => {
  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'cache', 'screenplay', '元数据'), { recursive: true });
  await mkdir(path.join(root, 'cache', 'screenplay', '单集原文'), { recursive: true });
  await writeJson(root, 'cache/.layout.json', { owner: 'ka-project-storage', version: 4 });
  await writeJson(root, 'cache/screenplay/元数据/阅读进度.json', {
    owner: 'screenplay-pipeline',
    phase: 'frozen',
    sourceFingerprint: 'a'.repeat(64),
    sourceManifest: [{ name: '短剧本.txt' }],
    episodes: [{ episodeIndex: 1 }, { episodeIndex: 2 }]
  });
  await writeJson(root, 'cache/screenplay/单集原文/第001集.json', { episodeIndex: 1 });
  await writeJson(root, 'cache/screenplay/单集原文/无关.json', { episodeIndex: 2 });

  const snapshot = await getSnapshot(root);

  assert.equal(snapshot.pipeline.stages.find(({ id }) => id === 'split').state, 'waiting');
  assert.equal(snapshot.pipeline.phase, 'split');
});

test('a truncated episode document cannot mark the screenplay split stage complete', async (context) => {
  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'cache', 'screenplay', '元数据'), { recursive: true });
  await mkdir(path.join(root, 'cache', 'screenplay', '单集原文'), { recursive: true });
  await writeJson(root, 'cache/.layout.json', { owner: 'ka-project-storage', version: 4 });
  const reading = currentPipelineReading(1);
  await writeJson(root, 'cache/screenplay/元数据/阅读进度.json', reading);
  const truncated = createEpisodeJsonDocument(reading, reading.episodes[0]);
  delete truncated.text;
  await writeJson(root, 'cache/screenplay/单集原文/第0001集.json', truncated);

  const snapshot = await getSnapshot(root);

  assert.equal(snapshot.pipeline.stages.find(({ id }) => id === 'split').state, 'waiting');
  assert.ok(snapshot.warnings.includes('SCREENPLAY_EPISODE_JSON_INVALID'));
});

test('internal screenplay authority ignores external workbook residue until production notes publish current formal assets', async (context) => {
  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'cache', 'screenplay', '元数据'), { recursive: true });
  await mkdir(path.join(root, 'cache', 'screenplay', '出图', '配置'), { recursive: true });
  await mkdir(path.join(root, 'cache', 'screenplay', '交付'), { recursive: true });
  await mkdir(path.join(root, '输出'), { recursive: true });
  await writeJson(root, 'cache/.layout.json', { owner: 'ka-project-storage', version: 4 });
  await writeJson(root, 'cache/screenplay/元数据/阅读进度.json', {
    owner: 'screenplay-pipeline',
    phase: 'ready',
    sourceFilename: '3集剧本测试.docx',
    sourceManifest: [{ name: '3集剧本测试.docx' }],
    episodes: [1, 2, 3].map((episodeIndex) => ({ episodeIndex }))
  });
  await writeJson(root, 'cache/screenplay/出图/配置/外部资产注册.json', {
    version: 1,
    source: 'external-workbook',
    filename: '错误导入.xlsx',
    sha256: 'b'.repeat(64),
    registeredAt: '2026-08-31T12:20:52.158Z',
    assetCount: 724
  });
  await writeJson(root, 'cache/screenplay/正式资产.json', createCurrentFormalAssetsDocument([{
    assetId: 'CHAR-001', category: 'characters', assetName: '错误外部资产', scriptSetting: '',
    appearanceCount: 1, sourceOrder: 1, productionNotes: '不属于内部剧本流程'
  }]));
  const staleWorkbook = Buffer.from('stale external workbook');
  const staleWorkbookSha256 = createHash('sha256').update(staleWorkbook).digest('hex');
  await writeFile(path.join(root, '输出', '剧本资产制表.xlsx'), staleWorkbook);
  await writeJson(
    root,
    'cache/screenplay/交付/资产表范围.json',
    workbookReceipt(staleWorkbookSha256)
  );

  const snapshot = await getSnapshot(root);
  assert.equal(snapshot.pipeline.externalAssetRegistration, undefined);
  assert.equal(snapshot.assetCounts.mode, 'unavailable');
  assert.deepEqual(snapshot.pipeline.stages.slice(0, 5).map(({ id, state }) => [id, state]), [
    ['split', 'waiting'],
    ['analysis', 'idle'],
    ['world-overview', 'idle'],
    ['asset-visual-specs', 'idle'],
    ['excel', 'idle']
  ]);
  assert.equal(snapshot.pipeline.phase, 'split');
});

test('an approved asset queue unlocks world overview but is not current formal JSON', async (context) => {
  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'cache', 'screenplay', '元数据'), { recursive: true });
  await mkdir(path.join(root, 'cache', 'screenplay', '单集原文'), { recursive: true });
  await mkdir(path.join(root, 'cache', 'screenplay', '单集正式结果'), { recursive: true });
  await writeJson(root, 'cache/.layout.json', { owner: 'ka-project-storage', version: 4 });
  const reading = currentPipelineReading(3, '3集剧本测试.docx');
  await writeJson(root, 'cache/screenplay/元数据/阅读进度.json', reading);
  for (const episodeIndex of [1, 2, 3]) {
    await writeJson(
      root,
      `cache/screenplay/单集原文/第${String(episodeIndex).padStart(4, '0')}集.json`,
      createEpisodeJsonDocument(reading, reading.episodes[episodeIndex - 1])
    );
    await writeJson(root, `cache/screenplay/单集正式结果/episode-${episodeIndex}.json`, { episodeIndex });
  }
  await sealApprovedAssets(root);

  const snapshot = await getSnapshot(root);

  assert.equal(snapshot.assetCounts.mode, 'unavailable');
  assert.deepEqual(snapshot.pipeline.stages.slice(0, 5).map(({ id, state }) => [id, state]), [
    ['split', 'complete'],
    ['analysis', 'complete'],
    ['world-overview', 'waiting'],
    ['asset-visual-specs', 'idle'],
    ['excel', 'idle']
  ]);
  assert.equal(snapshot.pipeline.phase, 'world-overview');
});

test('workbook digest cache is invalidated when source metadata changes', async (context) => {
  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  await populateThroughVisualSpecs(root);
  const workbookPath = path.join(root, '输出', '剧本资产制表.xlsx');
  const initial = Buffer.from('initial trusted workbook');
  const sha256 = createHash('sha256').update(initial).digest('hex');
  await writeFile(workbookPath, initial);
  await writeJson(root, 'cache/资产表范围.json', workbookReceipt(sha256));
  const reader = createWorkbenchSnapshotReader(root);
  assert.equal((await reader.getSnapshot()).pipeline.phase, 'waiting-generation');

  await writeFile(workbookPath, Buffer.from('changed workbook with a different size'));
  const changed = await reader.getSnapshot();
  assert.equal(changed.pipeline.phase, 'excel');
  assert.ok(changed.warnings.includes('WORKBOOK_RECEIPT_SHA_MISMATCH'));
});

test('reader never writes fixture files and reuses stable source state', async (context) => {
  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  await populateRecords(root);
  await writeJson(root, 'cache/阅读进度.json', { status: 'not_started' });
  await writeJson(root, 'cache/.pipeline.lock', { token: 'top-secret-lock-token', key: 'private-work-item' });
  const before = await fixtureDigest(root);
  const reader = createWorkbenchSnapshotReader(root);
  const first = await reader.getSnapshot();
  const second = await reader.getSnapshot();
  assert.deepEqual(await fixtureDigest(root), before);
  assert.equal(first.source.lockPresent, true);
  assert.equal(JSON.stringify(second).includes('top-secret-lock-token'), false);
  assert.equal(typeof reader.start, 'undefined');
  assert.equal(typeof reader.setQueue, 'undefined');
  assert.equal(typeof reader.write, 'undefined');
});

test('overlapping project-card and workbench polls share a capture and the next poll reads fresh state', async context => {
  const root = await makeRoot(); context.after(() => rm(root, { recursive: true, force: true }));
  await populateRecords(root);
  let captures = 0;
  const reader = createWorkbenchSnapshotReader(root, { now: () => {
    captures++;
    return new Date('2026-09-10T00:00:00.000Z');
  } });
  const results = await Promise.all(Array.from({ length: 8 }, () => reader.getSnapshot()));
  assert.equal(captures, 1, 'concurrent polls must not each acquire the transaction lock and recapture the project');
  for (const snapshot of results) assert.deepEqual(snapshot, results[0]);
  await reader.getSnapshot();
  assert.equal(captures, 2, 'completed captures must not become an indefinitely cached status');
});
