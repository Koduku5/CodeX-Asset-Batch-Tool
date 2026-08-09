import assert from 'node:assert/strict';
import test from 'node:test';

import {
  followAgentSession,
  forgetAgentSession,
  readStoredAgentSessions,
  rememberAgentSession,
  shouldReplaceAgentSession,
} from '../src/ui/services/agent-chat-session-state.mjs';
import {
  acceptFormalConflict,
  createFormalModuleBaseline,
  reconcileFormalModuleDraft,
} from '../src/ui/services/formal-module-draft.mjs';
import { createLatestRequestGate } from '../src/ui/services/latest-request-gate.mjs';
import {
  classifyApiBatchStatus,
  interruptedApiBatchStatus,
} from '../src/ui/services/api-batch-watch-state.mjs';
import { clampPage } from '../src/ui/services/list-model.mjs';
import { createPresetImportState } from '../src/ui/services/preset-import-state.mjs';
import {
  safeStorageGet,
  safeStorageSet,
} from '../src/ui/services/safe-web-storage.mjs';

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

test('safe web storage and Agent session persistence tolerate denied storage', () => {
  const denied = {
    getItem() { throw new Error('denied'); },
    setItem() { throw new Error('denied'); },
  };
  assert.equal(safeStorageGet('key', denied), null);
  assert.equal(safeStorageSet('key', 'value', denied), false);
  assert.deepEqual(readStoredAgentSessions(denied), {});
  const inaccessible = new Proxy({}, { get() { throw new Error('storage getter denied'); } });
  assert.equal(safeStorageGet('key', inaccessible), null);
  assert.equal(safeStorageSet('key', 'value', inaccessible), false);

  const records = new Map();
  const storage = {
    getItem: (key) => records.get(key) ?? null,
    setItem: (key, value) => records.set(key, value),
  };
  const sessionId = 'chat-00000000-0000-4000-8000-000000000000';
  assert.equal(rememberAgentSession('project-1', sessionId, storage), true);
  assert.deepEqual(readStoredAgentSessions(storage), { 'project-1': sessionId });
  assert.equal(forgetAgentSession('project-1', storage), true);
  assert.deepEqual(readStoredAgentSessions(storage), {});
});

test('Agent session follower retries transient reads and preserves terminal state ordering', async () => {
  const base = {
    sessionId: 'chat-00000000-0000-4000-8000-000000000000',
    status: 'running',
    updatedAt: '2026-08-09T00:00:00.000Z',
  };
  let calls = 0;
  const observed = [];
  const result = await followAgentSession({
    projectId: 'project-1',
    initialSession: base,
    wait: async () => {},
    getSession: async () => {
      calls += 1;
      if (calls < 3) throw new Error('temporary disconnect');
      if (calls === 3) return { ...base, updatedAt: '2026-08-09T00:00:01.000Z' };
      return { ...base, status: 'idle', updatedAt: '2026-08-09T00:00:02.000Z' };
    },
    onSession: (session) => observed.push(session.status),
  });
  assert.equal(calls, 4);
  assert.deepEqual(observed, ['running', 'idle']);
  assert.equal(result.status, 'idle');
  assert.equal(shouldReplaceAgentSession(result, { ...base, updatedAt: '2026-08-09T00:00:01.000Z' }), false);
  assert.equal(shouldReplaceAgentSession(result, { ...base, status: 'running', updatedAt: result.updatedAt }), false);
  assert.equal(shouldReplaceAgentSession(result, { ...base, status: 'running', updatedAt: '2026-08-09T00:01:00.000Z' }), false);
  assert.equal(shouldReplaceAgentSession(base, { ...base, status: 'failed', updatedAt: '2026-08-08T23:59:00.000Z' }), true);
});

test('page clamping keeps filtered lists on an existing page', () => {
  assert.equal(clampPage(7, 21, 10), 2);
  assert.equal(clampPage(-3, 21, 10), 0);
  assert.equal(clampPage(3, 0, 10), 0);
});
