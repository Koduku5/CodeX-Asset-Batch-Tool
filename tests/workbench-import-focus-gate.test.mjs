import test from 'node:test';
import assert from 'node:assert/strict';

import { externalAssetWorkbookEntryIsEnabled } from '../src/ui/features/workbench/workbench-import-focus-gate.mjs';

test('external asset workbook entry requires a current project snapshot with an empty screenplay source', () => {
  assert.equal(externalAssetWorkbookEntryIsEnabled({
    projectAvailable: true,
    snapshotAvailable: true,
    snapshotStale: false,
    screenplayState: 'empty',
  }), true);
  assert.equal(externalAssetWorkbookEntryIsEnabled({
    projectAvailable: true,
    snapshotAvailable: true,
    snapshotStale: false,
    screenplayState: 'ready',
  }), false);
  assert.equal(externalAssetWorkbookEntryIsEnabled({
    projectAvailable: true,
    snapshotAvailable: true,
    snapshotStale: false,
    screenplayState: 'unavailable',
  }), false);
  assert.equal(externalAssetWorkbookEntryIsEnabled({
    projectAvailable: true,
    snapshotAvailable: false,
    snapshotStale: true,
    screenplayState: 'empty',
  }), false);
  assert.equal(externalAssetWorkbookEntryIsEnabled({
    projectAvailable: false,
    snapshotAvailable: false,
    snapshotStale: false,
    screenplayState: 'empty',
  }), false);
});
