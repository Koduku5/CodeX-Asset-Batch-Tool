import assert from 'node:assert/strict';
import test from 'node:test';
import { FINAL_EXTERNAL_ASSET_WORKBOOK_LAYOUT, validateExternalAssetWorkbookMatrices, validateExternalAssetRegistration } from '../engine/scripts/lib/workbook/external-asset-registration.mjs';

test('existing production workbook imports letter importance without inventing a level', () => {
  const ids = ['CHR', 'ENV', 'EXT', 'CRE', 'PRP'];
  const sheets = FINAL_EXTERNAL_ASSET_WORKBOOK_LAYOUT.map((definition, index) => ({
    name: definition.sheetName,
    rows: [['资产总表'], [], [], [], [...definition.coreHeaders, '资产重要性'],
      ...['A', 'B', 'C'].map((grade, row) => [
        `${ids[index]}-00${row + 1}-S01`,
        ...definition.assetNameHeaders.map((_, part) => part === 0 ? `资产${row + 1}` : '常服'),
        '人工制作说明', grade,
      ])],
  }));
  const parsed = validateExternalAssetWorkbookMatrices({ sheets });
  assert.equal(parsed.assetCount, 15);
  for (const records of Object.values(parsed.assets)) {
    records.forEach((record, index) => {
      assert.equal(record.productionNotes, '人工制作说明');
      assert.equal(record.importance.source, 'external');
      assert.equal(record.importance.level, null);
      assert.equal(record.importance.status, 'needs_review');
      assert.ok(record.importance.reason.includes(`原始等级：${['A', 'B', 'C'][index]}`));
    });
  }
  assert.equal(validateExternalAssetRegistration({ ...parsed, identityRows: undefined,
    version: 1, source: 'external-workbook', filename: '兼容.xlsx', sha256: 'a'.repeat(64), registeredAt: new Date().toISOString(),
  }), true);
});
