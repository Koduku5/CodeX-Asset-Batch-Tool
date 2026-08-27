import assert from 'node:assert/strict';
import test from 'node:test';

import {
  acceptFormalConflict,
  createFormalModuleBaseline,
  reconcileFormalModuleDraft,
} from '../src/ui/services/formal-module-draft.mjs';
import { createLatestRequestGate } from '../src/ui/services/latest-request-gate.mjs';
import {
  createProjectSelectionCoordinator,
  firstSelectableProjectId,
  projectIsSelectable,
  projectSelectionBlock,
  resolveSelectableProjectId,
} from '../src/ui/features/workbench/project-selection-coordinator.mjs';
import {
  classifyApiBatchStatus,
  interruptedApiBatchStatus,
} from '../src/ui/services/api-batch-watch-state.mjs';
import { clampPage } from '../src/ui/services/list-model.mjs';
import {
  canConsumePresetImportRequest,
  createPresetImportState,
} from '../src/ui/services/preset-import-state.mjs';
import { createStageTimingClock } from '../src/ui/services/stage-timing-clock.mjs';
import {
  safeStorageGet,
  safeStorageSet,
} from '../src/ui/services/safe-web-storage.mjs';
import {
  areProjectCardsSemanticallyEqual,
  areWorkbenchSnapshotsSemanticallyEqual,
  createWorkbenchFreshnessStore,
} from '../src/ui/services/workbench-semantic-publication.mjs';

const fingerprint = (character) => character.repeat(64);
const makeModule = (revision = 1, value = 'base') => ({
  id: 'forest-highway',
  displayName: 'Forest highway',
  family: 'scene-environment',
  revision,
  scope: { styles: ['cg'], assets: ['scene'], referenceModes: ['none'] },
  classifier: {
    definition: 'Forest and highway control the main scene.',
    selectionPolicy: 'single-dominant',
    controlDimensions: ['main-spatial-structure'],
    tieBreak: 'Prefer the dominant road axis.',
    noDefault: true,
  },
  operations: [{ op: 'append', field: 'Scene/backdrop', value }],
  tests: [],
  origin: { kind: 'session-draft' },
});

test('latest request gate rejects responses from superseded or invalidated requests', () => {
  const gate = createLatestRequestGate();
  const first = gate.begin();
  const second = gate.begin();
  assert.equal(gate.isCurrent(first), false);
  assert.equal(gate.isCurrent(second), true);
  gate.invalidate(second);
  assert.equal(gate.isCurrent(second), false);
});

test('preset import state rejects an async plan after presets or selection changed', () => {
  const initial = [{ id: 'workspace' }];
  const state = createPresetImportState(initial, 'workspace');
  const first = state.snapshot();
  assert.equal(state.isCurrent(first.generation), true);

  const edited = [...initial, { id: 'new-preset' }];
  state.observe(edited, 'workspace');
  assert.equal(state.isCurrent(first.generation), false);
  assert.equal(state.current().presets, edited);

  const second = state.snapshot();
  state.commitActivePresetId('new-preset');
  assert.equal(state.isCurrent(second.generation), false);
});

test('preset shortcut import waits for recoverable desktop state before being consumed', () => {
  assert.equal(canConsumePresetImportRequest('loading'), false);
  assert.equal(canConsumePresetImportRequest('recovery-error'), false);
  assert.equal(canConsumePresetImportRequest('dirty'), true);
  assert.equal(canConsumePresetImportRequest('saving'), true);
  assert.equal(canConsumePresetImportRequest('saved'), true);
  assert.equal(canConsumePresetImportRequest('error'), true);
});

test('API batch watcher treats idle and a newer valid job as recovery states', () => {
  const idle = { projectId: 'project-1', status: 'idle', jobId: null };
  assert.deepEqual(
    classifyApiBatchStatus(idle, { projectId: 'project-1', watchedJobId: 'api-batch-old' }),
    { phase: 'idle', relationship: 'idle', status: idle },
  );

  const replacement = { projectId: 'project-1', status: 'running', jobId: 'api-batch-new' };
  assert.deepEqual(
    classifyApiBatchStatus(replacement, { projectId: 'project-1', watchedJobId: 'api-batch-old' }),
    { phase: 'active', relationship: 'superseded', status: replacement },
  );
  assert.equal(interruptedApiBatchStatus(replacement).status, 'interrupted');
  assert.throws(
    () => classifyApiBatchStatus({ ...replacement, projectId: 'project-2' }, { projectId: 'project-1' }),
    /当前项目/u,
  );
});

test('formal draft reconciliation never attaches a new catalog fingerprint to a stale edited draft', () => {
  const formalV1 = makeModule(1, 'formal-v1');
  const initial = reconcileFormalModuleDraft({
    draft: formalV1,
    registered: formalV1,
    catalogFingerprint: fingerprint('a'),
  });
  assert.equal(initial.conflict, null);

  const localDraft = makeModule(1, 'local-edit');
  const formalV2 = makeModule(2, 'formal-v2');
  const conflict = reconcileFormalModuleDraft({
    draft: localDraft,
    registered: formalV2,
    baseline: initial.baseline,
    catalogFingerprint: fingerprint('b'),
  });
  assert.equal(conflict.conflict.kind, 'concurrent-update');
  assert.equal(conflict.baseline.catalogFingerprint, fingerprint('a'));
  assert.equal(conflict.draft.operations[0].value, 'local-edit');

  const rebased = acceptFormalConflict({
    conflict: conflict.conflict,
    keepLocalDraft: true,
    localDraft: conflict.draft,
  });
  assert.equal(rebased.draft.operations[0].value, 'local-edit');
  assert.equal(rebased.baseline.revision, 2);
  assert.equal(rebased.baseline.catalogFingerprint, fingerprint('b'));
});

test('formal reconciliation fast-forwards untouched drafts and flags revision mismatch or deletion', () => {
  const formalV1 = makeModule(1, 'formal-v1');
  const baseline = createFormalModuleBaseline(formalV1, fingerprint('a'));
  const formalV2 = makeModule(2, 'formal-v2');
  const advanced = reconcileFormalModuleDraft({
    draft: formalV1,
    registered: formalV2,
    baseline,
    catalogFingerprint: fingerprint('b'),
  });
  assert.equal(advanced.conflict, null);
  assert.equal(advanced.draft.revision, 2);

  const mismatched = reconcileFormalModuleDraft({
    draft: makeModule(1, 'old-local'),
    registered: formalV2,
    catalogFingerprint: fingerprint('b'),
  });
  assert.equal(mismatched.conflict.kind, 'revision-mismatch');

  const deleted = reconcileFormalModuleDraft({
    draft: formalV1,
    registered: null,
    baseline,
    catalogFingerprint: fingerprint('c'),
  });
  assert.equal(deleted.conflict.kind, 'deleted');
});

test('safe web storage tolerates denied storage', () => {
  const denied = {
    getItem() { throw new Error('denied'); },
    setItem() { throw new Error('denied'); },
  };
  assert.equal(safeStorageGet('key', denied), null);
  assert.equal(safeStorageSet('key', 'value', denied), false);
  const inaccessible = new Proxy({}, { get() { throw new Error('storage getter denied'); } });
  assert.equal(safeStorageGet('key', inaccessible), null);
  assert.equal(safeStorageSet('key', 'value', inaccessible), false);
});

test('project selection serializes host changes and settles on the latest user intent', async () => {
  const pending = [];
  const coordinator = createProjectSelectionCoordinator({
    selectProject: (input) => new Promise((resolve) => pending.push({ input, resolve })),
  });
  coordinator.synchronize('project-a', 4);

  const selectB = coordinator.request('project-b');
  const selectA = coordinator.request('project-a');
  assert.deepEqual(pending.map(({ input }) => input), [{ projectId: 'project-b', expectedRevision: 4 }]);

  pending[0].resolve({ projectId: 'project-b', selectionRevision: 5 });
  await Promise.resolve();
  assert.deepEqual(pending.map(({ input }) => input), [
    { projectId: 'project-b', expectedRevision: 4 },
    { projectId: 'project-a', expectedRevision: 5 },
  ]);
  pending[1].resolve({ projectId: 'project-a', selectionRevision: 6 });

  const [firstResult, latestResult] = await Promise.all([selectB, selectA]);
  assert.deepEqual(firstResult, latestResult);
  assert.deepEqual(latestResult, { projectId: 'project-a', selectionRevision: 6, changed: true, error: null });
  assert.equal(coordinator.isRunning(), false);
});

test('project selection never chooses legacy or unavailable projects', () => {
  const projects = [
    { projectId: 'legacy', availability: 'legacy-unsupported' },
    { projectId: 'unavailable', availability: 'unavailable' },
    { projectId: 'current', availability: 'available' },
  ];
  assert.equal(projectIsSelectable(projects[0]), false);
  assert.equal(projectIsSelectable(projects[2]), true);
  assert.equal(projectSelectionBlock(projects[2]), null);
  assert.match(projectSelectionBlock(projects[0]).message, /旧版项目/);
  assert.match(projectSelectionBlock(projects[1]).message, /当前不可用/);
  assert.match(projectSelectionBlock(undefined).message, /当前列表/);
  assert.notEqual(projectSelectionBlock(projects[0]).message, projectSelectionBlock(projects[1]).message);
  assert.equal(firstSelectableProjectId(projects), 'current');
  assert.equal(resolveSelectableProjectId(projects, 'legacy'), 'current');
  assert.equal(resolveSelectableProjectId(projects, 'current'), 'current');
  assert.equal(resolveSelectableProjectId(projects.slice(0, 2), 'legacy'), null);
});

test('project selection exposes the actual host project when a compensating switch fails', async () => {
  const pending = [];
  const coordinator = createProjectSelectionCoordinator({
    selectProject: (input) => new Promise((resolve, reject) => pending.push({ input, resolve, reject })),
  });
  coordinator.synchronize('project-a', 4);

  void coordinator.request('project-b');
  const latest = coordinator.request('project-a');
  pending[0].resolve({ projectId: 'project-b', selectionRevision: 5 });
  await Promise.resolve();

  const failure = new Error('project-a is unavailable');
  pending[1].reject(failure);
  assert.deepEqual(await latest, {
    projectId: 'project-b',
    selectionRevision: 5,
    changed: true,
    error: failure,
  });
  assert.equal(coordinator.isRunning(), false);
});

test('workbench snapshot publication ignores freshness metadata but detects nested content changes', () => {
  const base = {
    observedAt: '2026-08-10T00:00:00.000Z',
    pollAfterMs: 1500,
    pipeline: { phase: 'analysis', elapsedSeconds: 3, stages: [{ id: 'analysis', state: 'active' }] },
    assetCounts: { mode: 'candidate', phase: 'observation', byType: { scenes: 1 }, updatedAt: '2026-08-10T00:00:00.000Z' },
    source: { files: { screenplay: { state: 'ready', observedAt: '2026-08-10T00:00:00.000Z' } } },
  };
  const timingOnly = {
    ...base,
    observedAt: '2026-08-10T00:00:05.000Z',
    pollAfterMs: 3000,
    pipeline: { ...base.pipeline, elapsedSeconds: 8 },
    assetCounts: { ...base.assetCounts, updatedAt: '2026-08-10T00:00:05.000Z' },
  };
  assert.equal(areWorkbenchSnapshotsSemanticallyEqual(base, timingOnly), true);
  assert.equal(areWorkbenchSnapshotsSemanticallyEqual(base, {
    ...timingOnly,
    source: { files: { screenplay: { ...base.source.files.screenplay, state: 'stale' } } },
  }), false);
  assert.equal(areWorkbenchSnapshotsSemanticallyEqual(base, {
    ...timingOnly,
    assetCounts: { ...timingOnly.assetCounts, phase: 'identity' },
  }), false);
});

test('project card publication ignores only summary observedAt', () => {
  const base = [{
    projectId: 'project-1', displayName: 'Project', availability: 'ready', storageMode: 'isolated-project',
    statusSummary: { observedAt: '2026-08-10T00:00:00.000Z', phase: 'analysis', progress: { done: 1 } },
  }];
  const timingOnly = [{ ...base[0], statusSummary: { ...base[0].statusSummary, observedAt: '2026-08-10T00:00:05.000Z' } }];
  assert.equal(areProjectCardsSemanticallyEqual(base, timingOnly), true);
  assert.equal(areProjectCardsSemanticallyEqual(base, [{
    ...timingOnly[0], statusSummary: { ...timingOnly[0].statusSummary, progress: { done: 2 } },
  }]), false);
});

test('workbench freshness is monotonic, notifies only changes, and clears missing projects', () => {
  const store = createWorkbenchFreshnessStore();
  let notifications = 0;
  const unsubscribe = store.subscribe('project-1', () => { notifications += 1; });
  store.publish('project-1', '2026-08-10T00:00:05.000Z');
  store.publish('project-1', '2026-08-10T00:00:05.000Z');
  store.publish('project-1', '2026-08-10T00:00:04.000Z');
  store.publish('project-1', null);
  store.publish('project-1', 'invalid');
  assert.equal(notifications, 1);
  store.reconcileProjects([{ projectId: 'project-1', statusSummary: { observedAt: '2026-08-10T00:00:06.000Z' } }]);
  store.reconcileProjects([{ projectId: 'project-1', statusSummary: { observedAt: '2026-08-10T00:00:03.000Z' } }]);
  assert.equal(store.getSnapshot('project-1'), '2026-08-10T00:00:06.000Z');
  assert.equal(notifications, 2);
  store.reconcileProjects([{ projectId: 'project-2', statusSummary: { observedAt: '2026-08-10T00:00:01.000Z' } }]);
  assert.equal(store.getSnapshot('project-1'), null);
  assert.equal(notifications, 3);
  unsubscribe();
  store.publish('project-1', '2026-08-10T00:00:02.000Z');
  assert.equal(notifications, 3);
});

test('stage timing clock shares one timer, snapshots listeners, and restarts safely', () => {
  let nowMs = 100;
  const timers = [];
  const cancelled = [];
  const clock = createStageTimingClock({
    now: () => nowMs,
    schedule: (listener, delayMs) => {
      timers.push({ listener, delayMs });
      return timers.length;
    },
    cancel: (timer) => cancelled.push(timer),
  });
  const snapshots = [];
  let unsubscribeB = () => {};
  const unsubscribeA = clock.subscribe(() => {
    snapshots.push(['a', clock.getSnapshot()]);
    unsubscribeB();
  });
  unsubscribeB = clock.subscribe(() => snapshots.push(['b', clock.getSnapshot()]));
  const unsubscribeC = clock.subscribe(() => snapshots.push(['c', clock.getSnapshot()]));
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delayMs, 1_000);

  nowMs = 1_100;
  assert.equal(clock.getSnapshot(), 100);
  timers[0].listener();
  assert.deepEqual(snapshots, [['a', 1_100], ['b', 1_100], ['c', 1_100]]);
  unsubscribeA();
  assert.deepEqual(cancelled, []);
  unsubscribeC();
  unsubscribeC();
  unsubscribeA();
  unsubscribeB();
  assert.deepEqual(cancelled, [1]);

  nowMs = 2_200;
  const unsubscribeD = clock.subscribe(() => {});
  assert.equal(clock.getSnapshot(), 2_200);
  assert.equal(timers.length, 2);
  unsubscribeD();
  unsubscribeD();
  assert.deepEqual(cancelled, [1, 2]);
});

test('page clamping keeps filtered lists on an existing page', () => {
  assert.equal(clampPage(7, 21, 10), 2);
  assert.equal(clampPage(-3, 21, 10), 0);
  assert.equal(clampPage(3, 0, 10), 0);
});
