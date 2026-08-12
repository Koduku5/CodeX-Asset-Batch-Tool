import assert from 'node:assert/strict';
import test from 'node:test';

import {
  EXTERNAL_ASSET_WORKBOOK_LAYOUT,
  ExternalAssetWorkbookValidationError,
  validateExternalAssetRegistration,
  validateExternalAssetWorkbookMatrices
} from '../engine/scripts/lib/workbook/external-asset-registration.mjs';

const workbook = ({ rowsBySheet = {} } = {}) => EXTERNAL_ASSET_WORKBOOK_LAYOUT.map((definition) => ({
  name: definition.sheetName,
  rows: [definition.headers, ...(rowsBySheet[definition.sheetName] ?? [])],
  formulas: []
}));

test('external asset workbook accepts one populated asset sheet and blank optional sheets', () => {
  const result = validateExternalAssetWorkbookMatrices({
    sheets: workbook({
      rowsBySheet: {
        角色: [['CHAR-001-EP1', '林舟', '黑发青年，雨夜侦察装。']]
      }
    })
  });
  assert.equal(result.assetCount, 1);
  assert.deepEqual(result.assets.角色, [{
    assetId: 'CHAR-001-EP1', assetName: '林舟', productionNotes: '黑发青年，雨夜侦察装。', rowNumber: 2
  }]);
  assert.deepEqual(result.assets.世界观, undefined);
});

test('external asset workbook rejects the entire registration with every row error', () => {
  assert.throws(() => validateExternalAssetWorkbookMatrices({
    sheets: workbook({
      rowsBySheet: {
        角色: [
          ['CHAR-001-EP1', '林舟', '设定 A'],
          ['CHAR-001-EP1', '林舟', ''],
          ['CREATURE-001-EP1', '错误类别', '设定 B']
        ]
      }
    })
  }), (error) => {
    assert.ok(error instanceof ExternalAssetWorkbookValidationError);
    assert.ok(error.errors.some((item) => item.sheetName === '角色' && item.rowNumber === 3 && item.field === '制作说明'));
    assert.ok(error.errors.some((item) => item.sheetName === '角色' && item.rowNumber === 3 && item.field === '资产ID'));
    assert.ok(error.errors.some((item) => item.sheetName === '角色' && item.rowNumber === 4 && item.field === '资产ID'));
    return true;
  });
});

test('external asset workbook rejects an all-empty set of asset sheets', () => {
  assert.throws(() => validateExternalAssetWorkbookMatrices({ sheets: workbook() }), {
    code: 'EXTERNAL_ASSET_WORKBOOK_INVALID'
  });
});

test('external asset registration validates only normalized assets held by the queue', () => {
  const registration = {
    version: 1,
    source: 'external-workbook',
    filename: '导演修改版.xlsx',
    sha256: 'a'.repeat(64),
    registeredAt: '2026-08-12T00:00:00.000Z',
    assetCount: 1,
    assets: {
      角色: [{ assetId: 'CHAR-001-EP1', assetName: '林舟', productionNotes: '设定', rowNumber: 2 }],
      生物: [], 群演: [], 场景: [], 道具: []
    }
  };
  assert.equal(validateExternalAssetRegistration(registration), true);
  assert.equal(validateExternalAssetRegistration({ ...registration, assetCount: 2 }), false);
});
