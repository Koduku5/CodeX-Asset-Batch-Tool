import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isFrozenBuiltinPromptPreset,
  makeFrozenBuiltinPromptPreset
} from '../engine/scripts/lib/pipeline-runtime/frozen-builtin-preset-contract.mjs';
import { makeCustomFieldSchemaFingerprint } from '../engine/scripts/lib/pipeline-runtime/prompt-fields.mjs';
import {
  CodexImagegenHandoffError,
  validatePresetShape
} from '../src/server/codex-imagegen-handoff/contracts.mjs';

const SHEETS = ['角色', '生物', '群演', '场景', '道具'];
const hex = (character) => character.repeat(64);

const makePreset = () => ({
  version: 9,
  catalogFingerprint: hex('a'),
  routeFingerprintsBySheet: { 角色: hex('b') },
  confirmedAt: '2026-09-16T00:00:00.000Z',
  completionPolicy: 'incremental',
  promptPresetId: 'current-default',
  styleId: 'anime',
  generationLimit: 5,
  builtinConcurrency: 2,
  enabledSheets: ['角色'],
  referencesBySheet: Object.fromEntries(SHEETS.map((sheet) => [sheet, []])),
  referenceModeBySheet: Object.fromEntries(SHEETS.map((sheet) => [sheet, 'style'])),
  promptOverridesBySheet: Object.fromEntries(SHEETS.map((sheet) => [sheet, {
    routeMode: 'default',
    promptText: ''
  }])),
  customFieldSchemaFingerprintsBySheet: Object.fromEntries(SHEETS.map((sheet) => [
    sheet,
    makeCustomFieldSchemaFingerprint([])
  ]))
});

test('the frozen built-in preset contract accepts only the current v9 shape', () => {
  const preset = makePreset();
  assert.equal(isFrozenBuiltinPromptPreset(preset), true);
  assert.equal(validatePresetShape(preset), preset);

  const { version: _version, ...fields } = preset;
  const generated = makeFrozenBuiltinPromptPreset(fields);
  assert.equal(generated.version, 9);
  assert.equal(Object.isFrozen(generated), true);

  const legacy = structuredClone(preset);
  legacy.version = 8;
  delete legacy.completionPolicy;
  assert.equal(isFrozenBuiltinPromptPreset(legacy), false);
  assert.throws(
    () => validatePresetShape(legacy),
    (error) => error instanceof CodexImagegenHandoffError
      && error.code === 'STATE_INVALID'
      && /冻结的内置出图配置损坏或与当前格式不一致/u.test(error.message)
  );
});

test('the current preset contract fails closed for unsafe or inconsistent generated state', () => {
  const unsafeReference = structuredClone(makePreset());
  unsafeReference.referencesBySheet['角色'] = [{
    path: '../outside.png',
    sourceName: 'outside.png',
    size: 12,
    sha256: hex('c')
  }];
  unsafeReference.referenceModeBySheet['角色'] = 'custom';
  assert.equal(isFrozenBuiltinPromptPreset(unsafeReference), false);

  const staleSchema = structuredClone(makePreset());
  staleSchema.promptOverridesBySheet['角色'].customFieldLabels = ['镜头语言'];
  assert.equal(isFrozenBuiltinPromptPreset(staleSchema), false);

  const unknownField = { ...makePreset(), legacyCompatibility: true };
  assert.equal(isFrozenBuiltinPromptPreset(unknownField), false);
});
