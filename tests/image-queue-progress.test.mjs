import assert from 'node:assert/strict';
import test from 'node:test';

import { buildPreservedProgressItems } from '../engine/scripts/lib/image_queue_progress.mjs';

const fingerprint = (character) => character.repeat(64);
const makeItem = ({
  key = '角色:CHAR-0001',
  sheetName = '角色',
  assetFingerprint = fingerprint('a'),
  assetInputFingerprint = fingerprint('d'),
  inputFingerprint = fingerprint('b'),
  promptFingerprint = fingerprint('c')
} = {}) => ({
  key,
  sheetName,
  assetFingerprint,
  assetInputFingerprint,
  inputFingerprint,
  builtinRequest: { promptFingerprint }
});

const previousBuiltin = (item, overrides = {}) => ({
  backend: 'builtin',
  status: 'completed',
  attempts: 1,
  outputPath: '输出/资产图/角色/CHAR-0001.png',
  error: '',
  updatedAt: '2026-08-20T08:00:00.000Z',
  inputFingerprint: item.inputFingerprint,
  assetFingerprint: item.assetFingerprint,
  assetInputFingerprint: item.assetInputFingerprint,
  builtinPromptFingerprint: item.builtinRequest.promptFingerprint,
  attemptLedger: {
    builtin: {
      inputFingerprint: item.builtinRequest.promptFingerprint,
      attempts: 1,
      lastError: '',
      updatedAt: '2026-08-20T08:00:00.000Z'
    }
  },
  ...overrides
});

const preserve = ({ item, previous, enabledSheets = ['角色'], scopeItemKeys = null }) => buildPreservedProgressItems({
  items: [item],
  previousProgress: { version: 3, items: { [item.key]: previous } },
  referenceRedrawMode: false,
  reuseReferenceRedrawProgress: false,
  selectedBuiltinBatch: { enabledSheets },
  builtinDefinition: {},
  scopeItemKeys
})[item.key];

test('queue rebuild preserves a successful builtin result only when asset and final prompt match', () => {
  const item = makeItem();
  const preserved = preserve({ item, previous: previousBuiltin(item) });
  assert.equal(preserved.status, 'completed');
  assert.equal(preserved.outputPath, '输出/资产图/角色/CHAR-0001.png');
  assert.equal(preserved.assetFingerprint, item.assetFingerprint);
  assert.equal(preserved.assetInputFingerprint, item.assetInputFingerprint);
  assert.equal(preserved.builtinPromptFingerprint, item.builtinRequest.promptFingerprint);

  const changedPrompt = makeItem({ promptFingerprint: fingerprint('d') });
  const promptReset = preserve({ item: changedPrompt, previous: previousBuiltin(item) });
  assert.equal(promptReset.status, undefined);
  assert.equal(promptReset.attemptLedger.builtin.attempts, 0);

  const changedAsset = makeItem({ assetFingerprint: fingerprint('e') });
  const assetReset = preserve({ item: changedAsset, previous: previousBuiltin(item) });
  assert.equal(assetReset.status, undefined);

  const changedAssetInput = makeItem({ assetInputFingerprint: fingerprint('f') });
  const assetInputReset = preserve({ item: changedAssetInput, previous: previousBuiltin(item) });
  assert.equal(assetInputReset.status, undefined);

  const missingAssetInput = previousBuiltin(item);
  delete missingAssetInput.assetInputFingerprint;
  const unprovenReset = preserve({ item, previous: missingAssetInput });
  assert.equal(unprovenReset.status, undefined);
});

test('reclassifying selected sheets does not erase completed results in unselected sheets', () => {
  const scene = makeItem({
    key: '场景:SCENE-0001', sheetName: '场景',
    assetFingerprint: fingerprint('d'), inputFingerprint: fingerprint('e'),
    promptFingerprint: fingerprint('f')
  });
  const preserved = preserve({
    item: scene,
    previous: previousBuiltin(scene),
    enabledSheets: ['角色']
  });
  assert.equal(preserved.status, 'completed');
  assert.equal(preserved.assetFingerprint, scene.assetFingerprint);
  assert.equal(preserved.assetInputFingerprint, scene.assetInputFingerprint);
});

test('advancing one enabled sheet preserves a completed item outside the new active window', () => {
  const priorWindow = makeItem();
  const preserved = preserve({
    item: priorWindow,
    previous: previousBuiltin(priorWindow),
    enabledSheets: ['角色'],
    scopeItemKeys: ['角色:CHAR-0002']
  });
  assert.equal(preserved.status, 'completed');
  assert.equal(preserved.inputFingerprint, priorWindow.inputFingerprint);
  assert.equal(preserved.assetFingerprint, priorWindow.assetFingerprint);
  assert.equal(preserved.assetInputFingerprint, priorWindow.assetInputFingerprint);
  assert.equal(preserved.builtinPromptFingerprint, priorWindow.builtinRequest.promptFingerprint);
});

test('matching failed results retain their attempt ledger across automatic recovery', () => {
  const item = makeItem();
  const previous = previousBuiltin(item, {
    status: 'failed',
    attempts: 2,
    error: 'temporary provider failure',
    attemptLedger: {
      builtin: {
        inputFingerprint: item.builtinRequest.promptFingerprint,
        attempts: 2,
        lastError: 'temporary provider failure',
        updatedAt: '2026-08-20T08:10:00.000Z'
      }
    }
  });
  const preserved = preserve({ item, previous });
  assert.equal(preserved.status, 'failed');
  assert.equal(preserved.attempts, 2);
  assert.equal(preserved.attemptLedger.builtin.attempts, 2);
});
