import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import {
  WORKBOOK_ASSET_TYPES,
  createWorkbookScopeReceipt,
  parseWorkbookScopeReceipt
} from '../engine/scripts/lib/workbook/scope-receipt.mjs';

const fingerprints = Object.freeze({
  sourceFingerprint: 'a'.repeat(64),
  validationFingerprint: 'b'.repeat(64),
  workbookSha256: 'c'.repeat(64),
  updatedAt: '2026-08-09T00:00:00.000Z'
});

test('workbook scope protocol constructs and validates full and scoped receipts', () => {
  const full = createWorkbookScopeReceipt({ scope: null, ...fingerprints });
  assert.deepEqual(full, {
    version: 1,
    mode: 'full',
    episodeStart: null,
    episodeEnd: null,
    assetTypes: WORKBOOK_ASSET_TYPES,
    ...fingerprints
  });

  const scope = {episodeStart:2,episodeEnd:5,assetTypes:['characters','scenes']};
  const scoped = createWorkbookScopeReceipt({ scope, ...fingerprints });
  assert.equal(scoped.mode, 'scoped');
  assert.equal(scoped.episodeStart, 2);
  assert.equal(scoped.episodeEnd, 5);
  assert.deepEqual(scoped.assetTypes, ['characters', 'scenes']);
  assert.deepEqual(parseWorkbookScopeReceipt(scoped), scoped);
});

test('workbook scope protocol rejects unknown versions, fields and invalid ranges', () => {
  const receipt = createWorkbookScopeReceipt({ scope: null, ...fingerprints });
  assert.throws(() => parseWorkbookScopeReceipt({ ...receipt, version: 2 }), /资产表范围记录无效/u);
  assert.throws(() => parseWorkbookScopeReceipt({ ...receipt, extra: true }), /资产表范围记录无效/u);
  assert.throws(
    () => createWorkbookScopeReceipt({ ...fingerprints, scope:{episodeStart:5,episodeEnd:2,assetTypes:['props']} }),
    /资产表范围记录无效/u
  );
});

test('workbook builder delegates receipt versions to the scope protocol module', async () => {
  const source = await readFile('engine/scripts/lib/workbook/current-formal-workbook.mjs', 'utf8');
  assert.match(source, /createWorkbookScopeReceipt\(\{/u);
  assert.doesNotMatch(source, /WORKBOOK_SCOPE_RECEIPT_VERSION/u);
});
