import assert from 'node:assert/strict';
import test from 'node:test';

import { buildPreservedProgressItems } from '../engine/scripts/lib/image_queue_progress.mjs';

const fingerprint = (character) => character.repeat(64);
const makeItem = ({
  key = '角色:CHAR-0001',
  sheetName = '角色',
  assetFingerprint = fingerprint('a'),
  inputFingerprint = fingerprint('b'),
  promptFingerprint = fingerprint('c')
} = {}) => ({
  key,
  sheetName,
  assetFingerprint,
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

const preserve = ({ item, previous, enabledSheets = ['角色'] }) => buildPreservedProgressItems({
  items: [item],
  previousProgress: { version: 3, items: { [item.key]: previous } },
  referenceRedrawMode: false,
  reuseReferenceRedrawProgress: false,
  selectedBuiltinBatch: { enabledSheets },
  builtinDefinition: {}
})[item.key];

test('queue rebuild preserves a successful builtin result only when asset and final prompt match', () => {
  const item = makeItem();
  const preserved = preserve({ item, previous: previousBuiltin(item) });
  assert.equal(preserved.status, 'completed');
  assert.equal(preserved.outputPath, '输出/资产图/角色/CHAR-0001.png');
  assert.equal(preserved.assetFingerprint, item.assetFingerprint);
  assert.equal(preserved.builtinPromptFingerprint, item.builtinRequest.promptFingerprint);

  const changedPrompt = makeItem({ promptFingerprint: fingerprint('d') });
  const promptReset = preserve({ item: changedPrompt, previous: previousBuiltin(item) });
  assert.equal(promptReset.status, undefined);
  assert.equal(promptReset.attemptLedger.builtin.attempts, 0);

  const changedAsset = makeItem({ assetFingerprint: fingerprint('e') });
  const assetReset = preserve({ item: changedAsset, previous: previousBuiltin(item) });
  assert.equal(assetReset.status, undefined);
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
