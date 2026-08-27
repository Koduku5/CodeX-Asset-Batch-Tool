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
} from '../src/ui/features/generation/controls/generation-command-state.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sheets = ['角色', '场景'];

test('new generation drafts default to four ImageGen windows', () => {
  assert.equal(initialGenerationDraftState({ projectId: 'project-a', sheets }).builtinConcurrency, '4');
});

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

test('generation command state exposes one primary intent and keeps manual pause distinct', () => {
  const start = deriveGenerationCommandState({ projectId: 'project-a', enabledSheetCount: 1 });
  assert.equal(start.primaryLabel, '保存配置并开始首批');
  assert.equal(start.primaryAction, 'start');

  const paused = deriveGenerationCommandState({
    projectId: 'project-a', enabledSheetCount: 1,
    run: { phase: 'paused', canContinue: true, canReclassify: true, canCancel: true },
  });
  assert.equal(paused.primaryLabel, '继续当前批次');
  assert.equal(paused.primaryAction, 'continue');
  assert.equal(paused.showDiscardQueue, true);

  const dirtyPaused = deriveGenerationCommandState({
    projectId: 'project-a', enabledSheetCount: 1, dirty: true,
    run: { phase: 'paused', canContinue: true, canReclassify: true, canCancel: true },
  });
  assert.equal(dirtyPaused.primaryLabel, '继续当前批次');
  assert.equal(dirtyPaused.primaryAction, 'continue');
  assert.equal(dirtyPaused.reclassifyDisabled, false);

  const active = deriveGenerationCommandState({
    projectId: 'project-a', enabledSheetCount: 1,
    run: { phase: 'generating', canPause: true, canReclassify: true, canCancel: true },
  });
  assert.equal(active.primaryLabel, '暂停任务');
  assert.equal(active.primaryAction, 'pause');
  assert.equal(active.primaryDisabled, false);
  assert.equal(active.showPause, false);

  const activeWithNewPrompt = deriveGenerationCommandState({
    projectId: 'project-a', enabledSheetCount: 1, dirty: true,
    run: { phase: 'generating', canPause: true, canReclassify: true, canCancel: true },
  });
  assert.equal(activeWithNewPrompt.showReclassify, true);
  assert.equal(activeWithNewPrompt.reclassifyDisabled, false);

  const pausing = deriveGenerationCommandState({
    projectId: 'project-a', enabledSheetCount: 1,
    run: { phase: 'pausing', canPause: false, canReclassify: true, canCancel: true },
  });
  assert.equal(pausing.primaryLabel, '正在暂停…');
  assert.equal(pausing.primaryDisabled, true);
  assert.equal(pausing.reclassifyLabel, '取消并从头重建');
  assert.equal(pausing.showDiscardQueue, true);
  assert.equal(pausing.discardQueueDisabled, false);
  assert.equal(pausing.reclassifyDisabled, false);

  const resuming = deriveGenerationCommandState({
    projectId: 'project-a', enabledSheetCount: 1,
    run: { phase: 'recovering', canPause: true, canReclassify: true, canCancel: true },
  });
  assert.equal(resuming.primaryLabel, '正在继续…');
  assert.equal(resuming.primaryDisabled, true);

  const blockedRecovery = deriveGenerationCommandState({
    projectId: 'project-a', enabledSheetCount: 1,
    run: {
      phase: 'attention-required', canContinue: true, canReclassify: true, canCancel: true,
      recovery: { state: 'blocked' }
    },
  });
  assert.equal(blockedRecovery.primaryLabel, '重新检查恢复状态');
  assert.equal(blockedRecovery.showAbandonRecovery, true);
  assert.equal(blockedRecovery.abandonRecoveryDisabled, false);

  const completed = deriveGenerationCommandState({
    projectId: 'project-a', enabledSheetCount: 1,
    run: { phase: 'completed', canReclassify: true },
  });
  assert.equal(completed.primaryLabel, '开始下一批');
  assert.equal(completed.primaryAction, 'start');

  const changedCompleted = deriveGenerationCommandState({
    projectId: 'project-a', enabledSheetCount: 1,
    dirty: true,
    run: {
      runId: `builtin-run-${'a'.repeat(32)}`,
      phase: 'completed', canStart: true, canReclassify: true
    },
  });
  assert.equal(changedCompleted.primaryLabel, '重新判断并从头重建');
  assert.equal(changedCompleted.primaryAction, 'reclassify');
  assert.equal(changedCompleted.reclassifyLabel, '重新判断并从头重建');

  const cancellingRebuild = deriveGenerationCommandState({
    projectId: 'project-a', enabledSheetCount: 1,
    run: {
      phase: 'cancelling_rebuild', postCancelIntent: 'rebuild', canReclassify: true,
      canCancelPendingRebuild: true
    },
  });
  assert.equal(cancellingRebuild.primaryLabel, '正在安全收尾，完成后自动重建…');
  assert.equal(cancellingRebuild.primaryDisabled, true);
  assert.equal(cancellingRebuild.showCancelPendingRebuild, true);
  assert.equal(cancellingRebuild.cancelPendingRebuildDisabled, false);

  const ordinaryCancellation = deriveGenerationCommandState({
    projectId: 'project-a', enabledSheetCount: 1,
    run: { phase: 'cancelling', canCancelPendingRebuild: true },
  });
  assert.equal(ordinaryCancellation.showCancelPendingRebuild, false);
  assert.equal(ordinaryCancellation.cancelPendingRebuildDisabled, true);

  const staleRebuildCapability = deriveGenerationCommandState({
    projectId: 'project-a', enabledSheetCount: 1,
    run: { phase: 'cancelled', canCancelPendingRebuild: true },
  });
  assert.equal(staleRebuildCapability.showCancelPendingRebuild, false);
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
  assert.equal(configuration.version, 3);
  assert.equal(configuration.completionPolicy, 'incremental');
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
