import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildBuiltinBatchConfiguration } from '../src/ui/features/generation/configuration/batch-configuration.mjs';
import {
  generationDraftIsPrepared,
  generationDraftIsSaved,
  generationDraftReducer,
  initialGenerationDraftState,
} from '../src/ui/features/generation/configuration/generation-draft-reducer.mjs';
import {
  deriveGenerationCommandState,
  preparedSnapshotIsCurrent,
  readyQueueCanRestorePreparedSnapshot,
} from '../src/ui/features/generation/controls/generation-command-state.mjs';
import {
  advancePendingPreparation,
  preparationTaskIsActive,
} from '../src/ui/features/generation/controls/preparation-task-state.mjs';
import { createTrailingPoller } from '../src/ui/features/generation/progress/trailing-poller.mjs';
import {
  imagegenStatusReducer,
  shouldPollImagegen,
} from '../src/ui/features/generation/progress/imagegen-status-state.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sheets = ['角色', '场景'];

test('generation draft revisions reject stale save and preparation receipts', () => {
  let state = initialGenerationDraftState({ projectId: 'project-a', promptRevisionKey: 'preset-a:1', sheets });
  state = generationDraftReducer(state, { type: 'EDIT', patch: { generationLimit: '10' } });
  const saveRevision = state.draftRevision;
  state = generationDraftReducer(state, { type: 'EDIT', patch: { style: 'cg' } });
  state = generationDraftReducer(state, { type: 'SAVE_CONFIRMED', projectId: 'project-a', revision: saveRevision });
  assert.equal(generationDraftIsSaved(state), false);
  assert.equal(state.savedRevision, null);

  state = generationDraftReducer(state, { type: 'SAVE_CONFIRMED', projectId: 'project-a', revision: state.draftRevision });
  assert.equal(generationDraftIsSaved(state), true);
  assert.equal(generationDraftIsPrepared(state), false);
  state = generationDraftReducer(state, { type: 'PREPARE_CONFIRMED', projectId: 'project-a', revision: state.draftRevision });
  assert.equal(generationDraftIsPrepared(state), true);
  state = generationDraftReducer(state, { type: 'QUEUE_DISCARDED', projectId: 'project-a' });
  assert.equal(generationDraftIsPrepared(state), false);
  assert.equal(generationDraftIsSaved(state), true);
  state = generationDraftReducer(state, { type: 'PREPARE_STARTED', projectId: 'project-a', revision: state.draftRevision });
  assert.equal(generationDraftIsPrepared(state), false);
  assert.equal(generationDraftIsSaved(state), true);
  state = generationDraftReducer(state, { type: 'PREPARE_CONFIRMED', projectId: 'project-a', revision: state.draftRevision });
  assert.equal(generationDraftIsPrepared(state), true);

  state = generationDraftReducer(state, { type: 'PROMPT_REVISION_CHANGED', value: 'preset-a:2' });
  assert.equal(generationDraftIsPrepared(state), false);
  assert.equal(state.promptRevisionKey, 'preset-a:2');
});

test('generation draft hydration restores controls conservatively and cannot overwrite a newer edit', () => {
  let state = initialGenerationDraftState({ projectId: 'project-a', sheets });
  state = generationDraftReducer(state, {
    type: 'HYDRATE_SAVED', projectId: 'project-a', expectedUserEditRevision: 0,
    snapshot: { style: 'cg', enabledSheets: ['角色'], referenceModeBySheet: { 角色: 'none', 场景: 'none' }, selectedReferenceIdsBySheet: { 角色: [], 场景: [] } },
  });
  assert.equal(state.style, 'cg');
  assert.equal(generationDraftIsSaved(state), false);
  assert.equal(generationDraftIsPrepared(state), false);
  const hydrated = state;
  state = generationDraftReducer(state, { type: 'EDIT', patch: { generationLimit: '37' } });
  state = generationDraftReducer(state, {
    type: 'HYDRATE_SAVED', projectId: 'project-a', expectedUserEditRevision: hydrated.userEditRevision,
    snapshot: { generationLimit: '5' },
  });
  assert.equal(state.generationLimit, '37');
});

test('saved hydration ignores background prompt revisions but never overwrites a user edit', () => {
  let state = initialGenerationDraftState({ projectId: 'project-a', promptRevisionKey: 'preset-a:1', sheets });
  const expectedUserEditRevision = state.userEditRevision;
  state = generationDraftReducer(state, { type: 'PROMPT_REVISION_CHANGED', value: 'preset-a:2' });
  state = generationDraftReducer(state, {
    type: 'HYDRATE_SAVED', projectId: 'project-a', expectedUserEditRevision,
    snapshot: { style: 'cg', generationLimit: '10' },
  });
  assert.equal(state.style, 'cg');
  assert.equal(state.generationLimit, '10');
  assert.equal(state.promptRevisionKey, 'preset-a:2');
  assert.equal(generationDraftIsSaved(state), false);
  assert.equal(generationDraftIsPrepared(state), false);

  const staleUserRevision = state.userEditRevision;
  state = generationDraftReducer(state, { type: 'EDIT', patch: { generationLimit: '37' } });
  state = generationDraftReducer(state, {
    type: 'HYDRATE_SAVED', projectId: 'project-a', expectedUserEditRevision: staleUserRevision,
    snapshot: { generationLimit: '5' },
  });
  assert.equal(state.generationLimit, '37');
});

test('custom-field hydration invalidates preparation only when persisted content changes', () => {
  let state = initialGenerationDraftState({ projectId: 'project-a', promptRevisionKey: 'preset-a:1', sheets });
  state = generationDraftReducer(state, {
    type: 'PREPARE_CONFIRMED',
    projectId: 'project-a',
    revision: state.draftRevision,
  });
  assert.equal(generationDraftIsPrepared(state), true);

  const unchanged = generationDraftReducer(state, {
    type: 'HYDRATE_CUSTOM_FIELDS',
    projectId: 'project-a',
    style: 'anime',
    value: structuredClone(state.customFieldsBySheet),
  });
  assert.equal(unchanged, state);
  assert.equal(unchanged.draftRevision, 0);
  assert.equal(generationDraftIsPrepared(unchanged), true);

  const changedFields = {
    ...unchanged.customFieldsBySheet,
    角色: { inputImages: '图像 1：角色正面', primaryRequest: '保持服装一致' },
  };
  const changed = generationDraftReducer(unchanged, {
    type: 'HYDRATE_CUSTOM_FIELDS',
    projectId: 'project-a',
    style: 'anime',
    value: changedFields,
  });
  assert.equal(changed.draftRevision, unchanged.draftRevision + 1);
  assert.deepEqual(changed.customFieldsBySheet, changedFields);
  assert.equal(generationDraftIsPrepared(changed), false);

  const repeated = generationDraftReducer(changed, {
    type: 'HYDRATE_CUSTOM_FIELDS',
    projectId: 'project-a',
    style: 'anime',
    value: structuredClone(changedFields),
  });
  assert.equal(repeated, changed);
  assert.equal(repeated.draftRevision, changed.draftRevision);
});

test('generation command state distinguishes start, resume, pending handoff, active and orphan recovery', () => {
  const ready = deriveGenerationCommandState({ projectId: 'project-a', enabledSheetCount: 1, prepared: true, handoff: { status: 'ready', counts: { pending: 1, completed: 0 }, quota: { claimed: 0 } } });
  assert.equal(ready.primaryLabel, '开始内置出图');
  assert.equal(ready.primaryDisabled, false);
  const resume = deriveGenerationCommandState({ projectId: 'project-a', enabledSheetCount: 1, prepared: true, handoff: { status: 'ready', counts: { pending: 3, completed: 2 }, quota: { claimed: 2 } } });
  assert.equal(resume.primaryLabel, '继续内置出图');
  const retry = deriveGenerationCommandState({ projectId: 'project-a', enabledSheetCount: 1, prepared: true, handoff: { status: 'ready', counts: { pending: 2, completed: 0, failed: 1, active: 0 }, quota: { claimed: 0 } } });
  assert.equal(retry.primaryLabel, '继续内置出图');
  const terminal = deriveGenerationCommandState({ projectId: 'project-a', enabledSheetCount: 1, prepared: true, handoff: { status: 'completed', queueEstablished: true, counts: { pending: 0, completed: 2, failed: 1 }, quota: { claimed: 0 } } });
  assert.equal(terminal.primaryLabel, '本批次已完成');
  assert.equal(terminal.primaryDisabled, true);
  assert.equal(terminal.showDiscardQueue, true);
  assert.equal(terminal.discardQueueDisabled, false);
  const cancelled = deriveGenerationCommandState({ projectId: 'project-a', enabledSheetCount: 1, prepared: true, handoff: { status: 'cancelled', reasonCode: 'QUEUE_CANCELLED', queueEstablished: true, counts: { pending: 0 } } });
  assert.equal(cancelled.primaryLabel, '当前队列已取消');
  assert.equal(cancelled.showDiscardQueue, false);
  const active = deriveGenerationCommandState({ projectId: 'project-a', handoff: { status: 'active', activeBackend: 'builtin' } });
  assert.equal(active.showQueueControls, true);
  assert.equal(active.pauseDisabled, false);
  const pending = deriveGenerationCommandState({ projectId: 'project-a', handoff: { status: 'blocked', reasonCode: 'HANDOFF_PENDING', activeBackend: 'builtin', queueEstablished: true } });
  assert.equal(pending.handoffPending, true);
  assert.equal(pending.showQueueControls, true);
  assert.equal(pending.cancelDisabled, false);
  assert.equal(pending.pauseDisabled, true);
  assert.equal(pending.discardQueueDisabled, false);
  const orphaned = deriveGenerationCommandState({ projectId: 'project-a', handoff: { status: 'blocked', reasonCode: 'ACTIVE_STATE_UNOWNED' } });
  assert.equal(orphaned.recoverOrphaned, true);
  assert.equal(orphaned.cancelDisabled, false);
});

test('prepared snapshot guard rejects edits that happen while waiting for handoff readiness', () => {
  const preparedState = { projectId: 'project-a', draftRevision: 4, preparedRevision: 4 };
  assert.equal(preparedSnapshotIsCurrent({ projectId: 'project-a', revision: 4, state: preparedState }), true);
  assert.equal(preparedSnapshotIsCurrent({
    projectId: 'project-a', revision: 4, state: { ...preparedState, draftRevision: 5 },
  }), false);
  assert.equal(preparedSnapshotIsCurrent({
    projectId: 'project-a', revision: 4, state: { ...preparedState, preparedRevision: null },
  }), false);
  assert.equal(preparedSnapshotIsCurrent({ projectId: 'project-b', revision: 4, state: preparedState }), false);
});

test('ready formal queue restores preparation only for an untouched matching hydrated draft', () => {
  const state = {
    projectId: 'project-a', userEditRevision: 0, generationLimit: '0', builtinConcurrency: '4',
    enabledSheets: ['角色'],
  };
  const handoff = {
    projectId: 'project-a', status: 'ready', reasonCode: 'READY', queueEstablished: true,
    presetConfigured: true, enabledSheets: ['角色'], counts: { selected: 121, pending: 48, completed: 73 },
    quota: { limit: 0 }, concurrency: { configured: 4 },
  };
  assert.equal(readyQueueCanRestorePreparedSnapshot({ configurationReady: true, handoff, state }), true);
  const restored = generationDraftReducer({
    ...state, draftRevision: 3, savedRevision: null, preparedRevision: null,
  }, { type: 'PREPARE_CONFIRMED', projectId: 'project-a', revision: 3 });
  const command = deriveGenerationCommandState({
    projectId: 'project-a', enabledSheetCount: 1,
    prepared: generationDraftIsPrepared(restored), handoff,
  });
  assert.equal(command.primaryLabel, '继续内置出图');
  assert.equal(command.primaryDisabled, false);
  assert.equal(readyQueueCanRestorePreparedSnapshot({ configurationReady: false, handoff, state }), false);
  assert.equal(readyQueueCanRestorePreparedSnapshot({ configurationReady: true, handoff, state: { ...state, userEditRevision: 1 } }), false);
  assert.equal(readyQueueCanRestorePreparedSnapshot({ configurationReady: true, handoff: { ...handoff, enabledSheets: ['场景'] }, state }), false);
  assert.equal(readyQueueCanRestorePreparedSnapshot({ configurationReady: true, handoff: { ...handoff, quota: { limit: 5 } }, state }), false);
});

test('hidden active handoff retains trusted status after a transient failure and remains pollable', () => {
  const activeHandoff = { projectId: 'project-a', status: 'active', activeBackend: 'builtin' };
  const afterFailure = imagegenStatusReducer(activeHandoff, { type: 'STATUS_FAILED' });
  assert.equal(afterFailure, activeHandoff);
  assert.equal(shouldPollImagegen({ active: false, handoff: afterFailure, projectId: 'project-a' }), true);
  const idle = imagegenStatusReducer(afterFailure, {
    type: 'STATUS_RECEIVED', value: { projectId: 'project-a', status: 'ready', activeBackend: null },
  });
  assert.equal(shouldPollImagegen({ active: false, handoff: idle, projectId: 'project-a' }), false);
});

test('queue preparation confirms only a new matching classification task that succeeds', () => {
  const initial = { baselineTaskId: 'task-old', projectId: 'project-a', revision: 3, taskId: null };
  assert.deepEqual(
    advancePendingPreparation(initial, { taskId: 'task-old', action: 'classify-prompt-branches', status: 'succeeded' }),
    { pending: initial, outcome: null },
  );
  const running = advancePendingPreparation(initial, { taskId: 'task-new', action: 'classify-prompt-branches', status: 'running' });
  assert.equal(running.pending.taskId, 'task-new');
  assert.equal(running.outcome, null);
  const succeeded = advancePendingPreparation(running.pending, { taskId: 'task-new', action: 'classify-prompt-branches', status: 'succeeded' });
  assert.deepEqual(succeeded, { pending: null, outcome: 'succeeded' });
  const failed = advancePendingPreparation({ ...initial, taskId: 'task-failed' }, { taskId: 'task-failed', action: 'classify-prompt-branches', status: 'failed' });
  assert.deepEqual(failed, { pending: null, outcome: 'failed' });
  assert.equal(preparationTaskIsActive({ action: 'classify-prompt-branches', status: 'running' }), true);
  assert.equal(preparationTaskIsActive({ action: 'classify-prompt-branches', status: 'succeeded' }), false);
  assert.equal(preparationTaskIsActive({ action: 'split', status: 'running' }), false);
});

test('handoff polling never overlaps and stopping suppresses trailing work', async () => {
  let release;
  let calls = 0;
  const scheduled = [];
  const poller = createTrailingPoller({
    run: async () => { calls += 1; await new Promise((resolve) => { release = resolve; }); },
    schedule: (callback) => { scheduled.push(callback); return callback; },
    cancel: (callback) => { const index = scheduled.indexOf(callback); if (index >= 0) scheduled.splice(index, 1); },
  });
  poller.start();
  poller.start();
  await Promise.resolve();
  assert.equal(calls, 1);
  assert.equal(scheduled.length, 0);
  release();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(scheduled.length, 1);
  const next = scheduled.shift();
  next();
  await Promise.resolve();
  assert.equal(calls, 2);
  poller.stop();
  release();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(scheduled.length, 0);
});

test('batch builder skips disabled and template-free Catalog resolution while preserving complete wire keys', async () => {
  const calls = [];
  const configuration = await buildBuiltinBatchConfiguration({
    assets: [{ id: 'character', label: '角色' }, { id: 'scene', label: '场景' }],
    builtinConcurrency: '3', customFieldsBySheet: {}, enabledSheets: ['角色'], generationLimit: '5',
    promptSource: {
      presetId: 'workspace',
      hasTemplateFields: () => false,
      mergeTemplateFields: () => { throw new Error('merge should not run'); },
    },
    referenceModeBySheet: { 角色: 'none', 场景: 'none' }, references: [],
    resolvePrompt: async (input) => { calls.push(input); return { promptFields: [] }; },
    selectedReferenceIdsBySheet: { 角色: [], 场景: [] }, sheets, style: 'anime',
  });
  assert.deepEqual(calls, []);
  assert.deepEqual(configuration.promptOverridesBySheet, { 角色: null, 场景: null });
  assert.deepEqual(configuration.referenceIdsBySheet, { 角色: [], 场景: [] });
  assert.equal(configuration.version, 2);
});

test('batch builder injects custom reference fields through the prompt-source port', async () => {
  const configuration = await buildBuiltinBatchConfiguration({
    assets: [{ id: 'character', label: '角色' }], builtinConcurrency: '4',
    customFieldsBySheet: { 角色: { inputImages: '图像 1：正面参考', primaryRequest: '保持服装一致' } },
    enabledSheets: ['角色'], generationLimit: '37',
    promptSource: { presetId: 'preset-a', hasTemplateFields: () => false, mergeTemplateFields: () => null },
    referenceModeBySheet: { 角色: 'custom' },
    references: [{ referenceId: 'ref-1', sheetName: '角色', styleId: 'anime' }],
    resolvePrompt: async () => ({ promptFields: [{ label: 'Input images', value: '' }, { label: 'Primary request', value: '' }] }),
    selectedReferenceIdsBySheet: { 角色: ['ref-1'] }, sheets: ['角色'], style: 'anime',
  });
  assert.equal(configuration.promptPresetId, 'preset-a');
  assert.equal(configuration.generationLimit, 37);
  assert.match(configuration.promptOverridesBySheet.角色.promptText, /Input images: 图像 1：正面参考/u);
  assert.match(configuration.promptOverridesBySheet.角色.promptText, /Primary request: 保持服装一致/u);
});

test('generation domain has no implementation dependency on Prompt Studio or Workbench', async () => {
  const generationRoot = path.join(root, 'src/ui/features/generation');
  const files = [];
  const visit = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(absolute);
      else files.push(absolute);
    }
  };
  await visit(generationRoot);
  for (const file of files) {
    const source = await readFile(file, 'utf8');
    assert.doesNotMatch(source, /@\/features\/(?:prompt-studio|workbench)\//u, path.relative(root, file));
  }
});
