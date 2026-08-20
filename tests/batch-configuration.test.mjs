import assert from 'node:assert/strict';
import test from 'node:test';

import { buildBuiltinBatchConfiguration } from '../src/ui/features/generation/configuration/batch-configuration.mjs';
import {
  readTemplateDraft,
  withTemplateDraft,
} from '../src/ui/features/prompt-studio/templates/template-drafts.mjs';
import { normalizeTemplateFieldOrder } from '../src/ui/features/prompt-studio/fields/template-field-order.mjs';

const makePromptSource = (templates = {}) => ({
  presetId: 'workspace',
  revisionKey: 'workspace:1',
  hasTemplateFields: ({ assetId, referenceMode, styleId }) =>
    Boolean(readTemplateDraft(templates, styleId, assetId, referenceMode)),
  mergeTemplateFields: ({ assetId, formalFields, referenceMode, styleId }) => {
    const draft = readTemplateDraft(templates, styleId, assetId, referenceMode);
    if (!draft) return null;
    const formalLabels = new Set(formalFields.map(({ label }) => String(label)));
    const promptFields = normalizeTemplateFieldOrder(formalFields, draft.promptFields);
    return {
      promptFields,
      customFieldLabels: promptFields
        .filter(({ label }) => !formalLabels.has(String(label)))
        .map(({ label }) => String(label)),
    };
  },
});

const baseOptions = {
  assets: [{ id: 'character', label: '角色' }],
  builtinConcurrency: '3',
  enabledSheets: ['角色'],
  generationLimit: '5',
  promptSource: makePromptSource(),
  references: [{ referenceId: 'ref-1', sheetName: '角色', styleId: 'anime' }],
  selectedReferenceIdsBySheet: { 角色: ['ref-1'] },
  sheets: ['角色'],
  style: 'anime',
};

test('builtin batch configuration injects validated custom reference fields', async () => {
  const configuration = await buildBuiltinBatchConfiguration({
    ...baseOptions,
    customFieldsBySheet: { 角色: { inputImages: '图像 1：正面参考', primaryRequest: '保持服装一致' } },
    referenceModeBySheet: { 角色: 'custom' },
    resolvePrompt: async () => ({ promptFields: [
      { label: 'Input images', value: '' },
      { label: 'Primary request', value: '' },
    ] }),
  });

  assert.deepEqual(configuration.referenceIdsBySheet, { 角色: ['ref-1'] });
  assert.equal(configuration.promptOverridesBySheet.角色.routeMode, 'reference');
  assert.match(configuration.promptOverridesBySheet.角色.promptText, /Input images: 图像 1：正面参考/u);
  assert.match(configuration.promptOverridesBySheet.角色.promptText, /Primary request: 保持服装一致/u);
});

test('builtin batch configuration preserves a user-defined positive generation limit', async () => {
  const configuration = await buildBuiltinBatchConfiguration({
    ...baseOptions,
    generationLimit: '37',
    customFieldsBySheet: {},
    referenceModeBySheet: { 角色: 'none' },
    resolvePrompt: async () => ({ promptFields: [] }),
  });
  assert.equal(configuration.generationLimit, 37);
  await assert.rejects(() => buildBuiltinBatchConfiguration({
    ...baseOptions,
    generationLimit: '',
    customFieldsBySheet: {},
    referenceModeBySheet: { 角色: 'none' },
    resolvePrompt: async () => ({ promptFields: [] }),
  }), /出图限制数量/u);
});

test('builtin batch configuration rejects weak visual consistency before resolving prompts', async () => {
  let resolveCalls = 0;
  await assert.rejects(() => buildBuiltinBatchConfiguration({
    ...baseOptions,
    customFieldsBySheet: {},
    referenceModeBySheet: { 角色: 'visual-consistency' },
    resolvePrompt: async () => { resolveCalls += 1; return { promptFields: [] }; },
  }), /视觉一致至少需要选择两张参考图/u);
  assert.equal(resolveCalls, 0);
});

test('saved custom-field deletion removes the field from later batch configurations', async () => {
  const formalFields = [
    { label: 'Use case', value: 'image generation' },
    { label: 'Asset type', value: 'character' },
    { label: 'Primary request', value: 'portrait' },
  ];
  const withCustomField = withTemplateDraft(
    {},
    'anime',
    'character',
    'none',
    [...formalFields, { label: 'Camera language', value: '85mm close-up' }],
    '2026-08-13T00:00:00.000Z',
  );
  const afterDeletion = withTemplateDraft(
    withCustomField,
    'anime',
    'character',
    'none',
    formalFields,
    '2026-08-13T00:01:00.000Z',
  );
  const build = (promptTemplates) => buildBuiltinBatchConfiguration({
    ...baseOptions,
    customFieldsBySheet: {},
    promptSource: makePromptSource(promptTemplates),
    referenceModeBySheet: { 角色: 'none' },
    resolvePrompt: async () => ({ promptFields: formalFields }),
  });

  const before = await build(withCustomField);
  assert.deepEqual(before.promptOverridesBySheet.角色.customFieldLabels, ['Camera language']);
  assert.match(before.promptOverridesBySheet.角色.promptText, /Camera language: 85mm close-up/u);

  const after = await build(afterDeletion);
  assert.equal(after.promptOverridesBySheet.角色.customFieldLabels, undefined);
  assert.doesNotMatch(after.promptOverridesBySheet.角色.promptText, /Camera language/u);
});
