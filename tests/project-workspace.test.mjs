import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import {
  PROJECT_DIRECTORY_KINDS,
  ProjectWorkspaceAdapter,
  validateProjectListDto,
  validateWorkbenchSnapshot
} from '../src/ui/services/project-workspace.mjs';

const summary = ({
  observedAt = '2026-08-04T00:00:00.000Z',
  phase = 'waiting-generation',
  state = 'waiting',
  batchMode = 'idle',
  backend = 'none',
  completed = 0,
  total = 3,
  failed = 0
} = {}) => ({
  observedAt,
  phase,
  state,
  currentTaskLabel: batchMode === 'active' ? '角色 A' : null,
  progress: { mode: 'none', done: null, total: null },
  assetTotal: 5,
  batch: { mode: batchMode, backend, completed, total, failed },
  warningCount: 0
});

const project = (projectId, options = {}) => ({
  projectId,
  displayName: options.displayName ?? `项目 ${projectId}`,
  storageMode: options.storageMode ?? 'isolated-project',
  availability: options.availability ?? 'available',
  statusSummary: options.statusSummary === undefined ? summary() : options.statusSummary
});

const identity = ({ projectId, displayName, storageMode }) => ({ projectId, displayName, storageMode });

const task = (backend = 'builtin') => ({
  taskId: '角色:CHAR-001',
  label: 'CHAR-001 角色 A',
  scope: 'main',
  backend,
  startedAt: '2026-08-04T00:00:00.000Z',
  progress: { mode: 'indeterminate' },
  assetId: 'CHAR-001',
  assetName: '角色 A',
  sheetName: '角色',
  remoteStatus: null,
  queuePosition: null
});

const snapshot = ({ active = false, warning = false, observedAt = '2026-08-04T00:00:00.000Z', assetTotal = 5 } = {}) => {
  const activeTask = active ? task() : null;
  const batchActiveTask = activeTask === null
    ? null
    : Object.fromEntries(Object.entries(activeTask).filter(([key]) => key !== 'scope'));
  return {
    schemaVersion: 3,
    observedAt,
    pollAfterMs: 1000,
    pipeline: {
      phase: active ? 'generation' : 'waiting-generation',
      state: active ? 'active' : 'waiting',
      startedAt: null,
      elapsedSeconds: null,
      stages: [
        { id: 'split', label: '剧本切分', state: 'complete', progress: { mode: 'determinate', done: 2, total: 2 } },
        { id: 'analysis', label: '分析与累计', state: 'complete', progress: { mode: 'determinate', done: 2, total: 2 }, currentEpisode: null },
        { id: 'world-overview', label: '世界观总览', state: 'complete', progress: { mode: 'none' } },
        { id: 'asset-visual-specs', label: '资产设定', state: 'complete', progress: { mode: 'determinate', done: 5, total: 5 } },
        { id: 'excel', label: 'Excel 制表', state: 'complete', progress: { mode: 'none' } },
        { id: 'generation', label: '资产出图', state: active ? 'active' : 'waiting', progress: { mode: active ? 'indeterminate' : 'none' } }
      ],
      currentTask: activeTask,
      execution: {
        liveness: active ? 'live' : 'stopped',
        resumable: false,
        owner: active ? 'builtin-imagegen' : null,
        stageId: active ? 'generation' : null,
        taskId: null,
        startedAt: active ? '2026-08-04T00:00:00.000Z' : null
      },
      control: {
        canStart: false,
        canPause: false,
        nextAction: null,
        intent: 'none',
        reason: active ? 'execution-active' : 'generation-ready'
      }
    },
    assetCounts: {
      known: true,
      mode: 'formal',
      phase: 'published',
      total: assetTotal,
      byType: { characters: 1, creatures: 1, crowds: 1, scenes: 1, props: 1 },
      worldFacts: 2,
      runId: null,
      updatedAt: '2026-08-04T00:00:00.000Z'
    },
    screenplay: {
      known: true,
      state: 'ready',
      count: 1,
      files: ['测试剧本.md'],
      filename: '测试剧本.md',
      label: '测试剧本.md',
      truncated: false
    },
    batch: {
      scope: 'main',
      operation: 'generate',
      mode: warning ? 'warning' : active ? 'active' : 'idle',
      integrity: 'status-only',
      counts: { known: true, total: 3, completed: active ? 1 : 0, active: active ? 1 : 0, retryable: 0, failed: 0, pending: active ? 1 : 3, finished: active ? 1 : 0 },
      activeTask: batchActiveTask,
      backend: warning ? 'multiple' : active ? 'builtin' : 'none',
      backendCounts: active ? { builtin: 3 } : {}
    },
    pending: { known: true, count: 0 },
    warnings: warning ? ['MULTIPLE_ACTIVE_BACKENDS'] : [],
    source: { mode: 'read-only-cache', lockPresent: active, files: {} }
  };
};

const envelope = (data) => ({ ok: true, data });
const response = (payload, ok = true) => ({ ok, json: async () => payload });

test('real active batch shape may omit scope while pipeline.currentTask still requires it', () => {
  const active = snapshot({ active: true });
  assert.equal(Object.hasOwn(active.batch.activeTask, 'scope'), false);
  const validated = validateWorkbenchSnapshot(active);
  assert.equal(validated.batch.activeTask.scope, 'main');
  assert.equal(validated.pipeline.currentTask.scope, 'main');

  const invalidPipelineTask = structuredClone(active);
  delete invalidPipelineTask.pipeline.currentTask.scope;
  assert.throws(() => validateWorkbenchSnapshot(invalidPipelineTask), { code: 'INVALID_RESPONSE' });
});

test('snapshot v2 keeps execution stage separate from durable phase and rejects semantic drift', () => {
  const operation = snapshot({ active: true });
  operation.pipeline.execution.owner = 'server-operation';
  operation.pipeline.execution.stageId = null;
  operation.pipeline.execution.taskId = null;
  assert.equal(validateWorkbenchSnapshot(operation).pipeline.execution.stageId, null);

  const advancing = snapshot({ active: true });
  advancing.pipeline.phase = 'waiting-generation';
  advancing.pipeline.execution.owner = 'pipeline';
  advancing.pipeline.execution.stageId = 'excel';
  advancing.pipeline.execution.taskId = 'task-excel-1';
  advancing.pipeline.control.canPause = true;
  const validated = validateWorkbenchSnapshot(advancing);
  assert.equal(validated.pipeline.phase, 'waiting-generation');
  assert.equal(validated.pipeline.execution.stageId, 'excel');

  const badStages = structuredClone(snapshot());
  [badStages.pipeline.stages[0], badStages.pipeline.stages[1]] = [
    badStages.pipeline.stages[1], badStages.pipeline.stages[0]
  ];
  assert.throws(() => validateWorkbenchSnapshot(badStages), { code: 'INVALID_RESPONSE' });

  const badControl = structuredClone(snapshot());
  badControl.pipeline.control = {
    canStart: true,
    canPause: false,
    nextAction: 'run-full-pipeline',
    intent: 'resume',
    reason: 'ready'
  };
  assert.throws(() => validateWorkbenchSnapshot(badControl), { code: 'INVALID_RESPONSE' });
});

test('screenplay snapshot exposes only bounded safe source names and rejects inconsistent metadata', () => {
  const validated = validateWorkbenchSnapshot(snapshot());
  assert.deepEqual(validated.screenplay, {
    known: true,
    state: 'ready',
    count: 1,
    files: ['测试剧本.md'],
    filename: '测试剧本.md',
    label: '测试剧本.md',
    truncated: false
  });

  const unsafe = structuredClone(snapshot());
  unsafe.screenplay.files = ['../越界剧本.txt'];
  unsafe.screenplay.filename = '../越界剧本.txt';
  assert.throws(() => validateWorkbenchSnapshot(unsafe), { code: 'INVALID_RESPONSE' });

  const mismatched = structuredClone(snapshot());
  mismatched.screenplay.count = 2;
  assert.throws(() => validateWorkbenchSnapshot(mismatched), { code: 'INVALID_RESPONSE' });
});

test('bridge methods take priority and all adapter results are validated envelopes', async () => {
  const alpha = project('alpha');
  const calls = [];
  const bridge = {
    listProjects: async () => { calls.push(['list']); return envelope({ schemaVersion: 1, projects: [alpha] }); },
    getWorkbenchSnapshot: async (request) => { calls.push(['snapshot', request]); return envelope({ project: identity(alpha), snapshot: snapshot({ active: true }) }); },
    selectProject: async (request) => { calls.push(['select', request]); return envelope({ projectId: request.projectId, selectionRevision: request.expectedRevision + 1 }); },
    openProjectDirectory: async (request) => { calls.push(['open', request]); return envelope({ ...request, opened: true }); }
  };
  const adapter = new ProjectWorkspaceAdapter({ bridge, fetchImpl: async () => { throw new Error('HTTP must not be used'); } });

  assert.equal((await adapter.listProjects()).source, 'desktop-bridge');
  const activeResult = await adapter.getSnapshot({ projectId: 'alpha', selectionRevision: 3 });
  assert.equal(activeResult.snapshot.assetCounts.total, 5);
  assert.equal(activeResult.snapshot.batch.activeTask.scope, 'main');
  assert.deepEqual(await adapter.selectProject({ projectId: 'alpha', expectedRevision: 3 }), {
    projectId: 'alpha', selectionRevision: 4, source: 'desktop-bridge'
  });
  assert.deepEqual(await adapter.openProjectDirectory({ projectId: 'alpha', kind: 'output' }), {
    projectId: 'alpha', kind: 'output', opened: true, source: 'desktop-bridge'
  });
  assert.deepEqual(calls, [
    ['list'],
    ['snapshot', { projectId: 'alpha', selectionRevision: 3 }],
    ['select', { projectId: 'alpha', expectedRevision: 3 }],
    ['open', { projectId: 'alpha', kind: 'output' }]
  ]);
});

test('HTTP fallback only performs the two documented GET requests and never emulates writes or directory access', async () => {
  const alpha = project('alpha');
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push([url, options]);
    if (url === 'http://127.0.0.1:4174/api/projects') return response(envelope({ schemaVersion: 1, projects: [alpha] }));
    if (url === 'http://127.0.0.1:4174/api/projects/alpha/workbench/snapshot') {
      return response(envelope({ project: identity(alpha), snapshot: snapshot() }));
    }
    throw new Error(`unexpected URL: ${url}`);
  };
  const adapter = new ProjectWorkspaceAdapter({ bridge: null, fetchImpl, baseUrl: 'http://127.0.0.1:4174/' });
  assert.equal((await adapter.listProjects()).source, 'http');
  assert.equal((await adapter.getSnapshot({ projectId: 'alpha' })).source, 'http');
  await assert.rejects(adapter.selectProject({ projectId: 'alpha', expectedRevision: 0 }), { code: 'CAPABILITY_UNAVAILABLE' });
  await assert.rejects(adapter.openProjectDirectory({ projectId: 'alpha', kind: 'project' }), { code: 'CAPABILITY_UNAVAILABLE' });
  assert.equal(calls.length, 2);
  for (const [, options] of calls) {
    assert.equal(options.method, 'GET');
    assert.deepEqual(options.headers, { accept: 'application/json' });
    assert.equal(Object.hasOwn(options, 'body'), false);
  }
});

test('IDs, DTOs, envelopes, project binding, revision results, and directory kinds reject invalid input', async () => {
  const alpha = project('alpha');
  assert.throws(() => validateProjectListDto({ schemaVersion: 1, projects: [{ ...alpha, rootPath: 'D:/secret' }] }), { code: 'INVALID_RESPONSE' });
  assert.throws(() => validateProjectListDto({ schemaVersion: 1, projects: [project('../escape')] }), { code: 'INVALID_PROJECT_ID' });
  assert.throws(() => validateProjectListDto({ schemaVersion: 1, projects: [project('offline', { availability: 'unavailable', statusSummary: null })] }), { code: 'INVALID_RESPONSE' });
  assert.throws(() => validateProjectListDto({ schemaVersion: 1, projects: [project('alpha', { statusSummary: { ...summary(), phase: 'invented' } })] }), { code: 'INVALID_RESPONSE' });
  assert.throws(() => validateWorkbenchSnapshot({ ...snapshot(), prompt: 'never expose this' }), { code: 'INVALID_RESPONSE' });

  const badEnvelope = new ProjectWorkspaceAdapter({
    bridge: { listProjects: async () => ({ ok: true, data: { schemaVersion: 1, projects: [alpha] }, extra: true }) }
  });
  await assert.rejects(badEnvelope.listProjects(), { code: 'INVALID_RESPONSE' });

  const mismatch = new ProjectWorkspaceAdapter({
    bridge: { getWorkbenchSnapshot: async () => envelope({ project: identity(project('beta')), snapshot: snapshot() }) }
  });
  await assert.rejects(mismatch.getSnapshot({ projectId: 'alpha' }), { code: 'PROJECT_MISMATCH' });

  const badRevision = new ProjectWorkspaceAdapter({
    bridge: { selectProject: async () => envelope({ projectId: 'alpha', selectionRevision: 9 }) }
  });
  await assert.rejects(badRevision.selectProject({ projectId: 'alpha', expectedRevision: 2 }), { code: 'INVALID_RESPONSE' });

  const opener = new ProjectWorkspaceAdapter({ bridge: { openProjectDirectory: async () => envelope({}) } });
  assert.deepEqual(PROJECT_DIRECTORY_KINDS, ['project', 'output']);
  await assert.rejects(opener.openProjectDirectory({ projectId: 'alpha', kind: 'cache' }), { code: 'INVALID_DIRECTORY_KIND' });

  let fetched = false;
  const safeHttp = new ProjectWorkspaceAdapter({ bridge: null, fetchImpl: async () => { fetched = true; return response(envelope({})); } });
  await assert.rejects(safeHttp.getSnapshot({ projectId: '../escape' }), { code: 'INVALID_PROJECT_ID' });
  assert.equal(fetched, false);
});

test('the workspace module has no persistence, queue, prompt, credential, path, or object-URL storage channel', async () => {
  const modulePaths = [
    '../src/ui/services/project-workspace.mjs',
    '../src/ui/services/project-workspace-contracts.mjs',
    '../src/ui/services/project-workspace-contract-primitives.mjs',
    '../src/ui/services/project-workspace-pipeline-contracts.mjs',
    '../src/ui/services/project-workspace-adapter.mjs',
  ];
  const source = (await Promise.all(
    modulePaths.map((modulePath) => readFile(new URL(modulePath, import.meta.url), 'utf8')),
  )).join('\n');
  for (const forbidden of ['localStorage', 'sessionStorage', 'createObjectURL', 'revokeObjectURL', 'writeFile', 'queuePath', 'credential', 'apiToken']) {
    assert.equal(source.includes(forbidden), false, `unexpected persistence capability: ${forbidden}`);
  }
});
