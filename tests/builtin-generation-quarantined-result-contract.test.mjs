import assert from 'node:assert/strict';
import test from 'node:test';

import {
  QUARANTINED_RESULT_ACTIONS,
  createQuarantinedResult,
  quarantineReasonRequiresProjectBlock,
  validateQuarantinedResult,
  validateQuarantinedResults
} from '../src/server/builtin-generation/quarantined-result-contract.mjs';

const valid = (overrides = {}) => ({
  version: 1,
  claimId: 'claim-aaaaaaaa',
  executionId: 'execution-bbbbbbbb',
  lane: 'generation',
  assetKey: '角色:CHAR-001-EP1',
  reasonCode: 'PNG_SHA256_MISMATCH',
  message: 'PNG SHA-256 与本次调用证据不一致',
  generatedImagePath: 'C:\\KA后台任务-请勿操作\\outputs\\claim-aaaaaaaa.png',
  pngSha256: 'a'.repeat(64),
  threadId: 'thread-1',
  turnId: 'turn-1',
  itemId: 'item-1',
  createdAt: '2026-08-28T00:00:00.000Z',
  availableActions: [...QUARANTINED_RESULT_ACTIONS],
  ...overrides
});

test('quarantined result is an exact immutable claim-bound record', () => {
  const result = validateQuarantinedResult(valid());
  assert.equal(result.claimId, 'claim-aaaaaaaa');
  assert.equal(result.reasonCode, 'PNG_SHA256_MISMATCH');
  assert.deepEqual(result.availableActions, [
    'recheck_quarantined_result',
    'discard_quarantined_result'
  ]);
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(result.availableActions), true);

  assert.throws(() => validateQuarantinedResult({ ...valid(), adoptAnyway: true }), /隔离结果无效/u);
  assert.throws(() => validateQuarantinedResult(valid({ reasonCode: 'UNKNOWN' })), /reasonCode/u);
  assert.throws(() => validateQuarantinedResult(valid({ createdAt: '2026-08-28T08:00:00+08:00' })), /canonical/u);
});

test('image path and PNG digest are inseparable evidence', () => {
  assert.throws(
    () => validateQuarantinedResult(valid({ generatedImagePath: null })),
    /必须同时存在/u
  );
  assert.throws(
    () => validateQuarantinedResult(valid({ pngSha256: null })),
    /必须同时存在/u
  );
  assert.throws(
    () => validateQuarantinedResult(valid({ generatedImagePath: 'relative.png' })),
    /绝对路径/u
  );
  assert.doesNotThrow(() => validateQuarantinedResult(valid({
    generatedImagePath: null,
    pngSha256: null,
    reasonCode: 'CANCELLATION_EVIDENCE_INCOMPLETE'
  })));
});

test('only recheck and discard actions are representable', () => {
  assert.throws(
    () => validateQuarantinedResult(valid({ availableActions: ['adopt_anyway'] })),
    /受支持动作/u
  );
  assert.throws(
    () => validateQuarantinedResult(valid({
      availableActions: ['discard_quarantined_result', 'recheck_quarantined_result']
    })),
    /顺序无效/u
  );
  const discardOnly = createQuarantinedResult({
    ...valid(),
    availableActions: ['discard_quarantined_result']
  });
  assert.deepEqual(discardOnly.availableActions, ['discard_quarantined_result']);
});

test('formal identity conflicts are the only reasons that mandate project blocking', () => {
  for (const reasonCode of [
    'FORMAL_OUTPUT_HASH_CONFLICT',
    'GALLERY_RECEIPT_CONFLICT',
    'PROJECT_ROOT_IDENTITY_CONFLICT',
    'ASSET_IDENTITY_CONFLICT',
    'FORMAL_VERSION_POINTER_CONFLICT'
  ]) {
    assert.equal(quarantineReasonRequiresProjectBlock(reasonCode), true, reasonCode);
  }
  for (const reasonCode of [
    'ACCOUNT_IDENTITY_HASH_MISMATCH',
    'PROJECT_ID_MISMATCH',
    'LANE_MISMATCH',
    'SLOT_MISMATCH',
    'RUNTIME_GENERATION_MISMATCH',
    'INVOCATION_RECEIPT_CONFLICT',
    'PNG_SHA256_MISMATCH',
    'MANAGED_THREAD_STEERED'
  ]) {
    assert.equal(quarantineReasonRequiresProjectBlock(reasonCode), false, reasonCode);
  }
  assert.throws(() => quarantineReasonRequiresProjectBlock('UNREVIEWED_REASON'), /reasonCode/u);
});

test('quarantine lists reject duplicate claims and remain bounded', () => {
  const one = valid();
  assert.deepEqual(validateQuarantinedResults([one]).map(({ claimId }) => claimId), [
    'claim-aaaaaaaa'
  ]);
  assert.throws(() => validateQuarantinedResults([one, one]), /同一 claimId/u);
  assert.throws(() => validateQuarantinedResults([one], { maximum: 0 }), /数量超限/u);
});
