import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createPendingRebuildConfig,
  validatePendingRebuildConfig
} from '../src/server/builtin-generation/pending-rebuild-config-contract.mjs';

const valid = (overrides = {}) => ({
  version: 1,
  pendingRunId: `builtin-run-${'1'.repeat(32)}`,
  confirmedAt: '2026-08-28T00:00:00.000Z',
  completionPolicy: 'rebuild',
  promptPresetId: 'production-anime-v2',
  basePromptFingerprint: 'a'.repeat(64),
  styleFingerprint: 'b'.repeat(64),
  referenceFingerprint: 'c'.repeat(64),
  enabledSheets: ['角色', '场景'],
  generationLimit: 12,
  batchFingerprint: 'e'.repeat(64),
  candidateFingerprint: 'd'.repeat(64),
  createdAt: '2026-08-28T00:00:01.000Z',
  ...overrides
});

test('pending rebuild config freezes every identity required at click time', () => {
  const snapshot = validatePendingRebuildConfig(valid());
  assert.equal(snapshot.completionPolicy, 'rebuild');
  assert.equal(snapshot.pendingRunId, `builtin-run-${'1'.repeat(32)}`);
  assert.equal(snapshot.batchFingerprint, 'e'.repeat(64));
  assert.equal(snapshot.candidateFingerprint, 'd'.repeat(64));
  assert.deepEqual(snapshot.enabledSheets, ['角色', '场景']);
  assert.equal(Object.isFrozen(snapshot), true);
  assert.equal(Object.isFrozen(snapshot.enabledSheets), true);
});

test('pending rebuild config rejects draft drift and partial snapshots', () => {
  assert.throws(
    () => validatePendingRebuildConfig(valid({ completionPolicy: 'incremental' })),
    /必须固定为 rebuild/u
  );
  assert.throws(
    () => validatePendingRebuildConfig(valid({ enabledSheets: ['场景', '角色'] })),
    /顺序无效/u
  );
  assert.throws(
    () => validatePendingRebuildConfig(valid({ candidateFingerprint: null })),
    /candidateFingerprint/u
  );
  const { referenceFingerprint: _removed, ...partial } = valid();
  assert.throws(() => validatePendingRebuildConfig(partial), /字段不完整/u);
  assert.throws(
    () => validatePendingRebuildConfig({ ...valid(), draftUpdatedAt: valid().createdAt }),
    /未知字段/u
  );
});

test('pending rebuild factory does not infer omitted identity fingerprints', () => {
  assert.doesNotThrow(() => createPendingRebuildConfig(valid()));
  assert.throws(
    () => createPendingRebuildConfig({ ...valid(), candidateFingerprint: undefined }),
    /candidateFingerprint/u
  );
});
