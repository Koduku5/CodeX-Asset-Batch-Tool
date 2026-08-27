import assert from 'node:assert/strict';
import test from 'node:test';

import {
  classificationFailuresAreValid,
  makeImageQueueClassificationBindingFingerprint,
  normalizeClassificationFailureReasonCode
} from '../engine/scripts/lib/image_queue_item_builder.mjs';
import { buildPreservedProgressItems } from '../engine/scripts/lib/image_queue_progress.mjs';
import { selectNextImageJob } from '../engine/scripts/lib/image-job/job-selection.mjs';
import {
  assertConditionMatchingQueueCurrent,
  canonicalSha256,
  getBuiltinCatalogFingerprint,
  getConditionModuleRegistryFingerprint
} from '../engine/scripts/lib/pipeline_runtime.mjs';
import {
  CodexImagegenHandoffError,
  validateProgress,
  validateQueue
} from '../src/server/codex-imagegen-handoff/contracts.mjs';

const hex = (value) => value.repeat(64);
const confirmedAt = '2026-08-28T01:02:03.000Z';
const failureKey = '角色:CHAR-0001-EP1';
const successKey = '角色:CHAR-0002-EP1';

const item = (key, marker) => ({
  key,
  sheetName: '角色',
  rowNumber: marker,
  assetId: key.split(':')[1],
  assetName: `资产 ${marker}`,
  productionNotes: `制作说明 ${marker}`,
  prompt: `候选提示词 ${marker}`,
  outputPath: `输出/资产图/角色/${key.split(':')[1]}_${marker}.png`,
  assetFingerprint: hex(String(marker)),
  assetInputFingerprint: hex(String(marker + 2)),
  inputFingerprint: hex(String(marker + 4))
});

const makeQueue = () => {
  const failed = item(failureKey, 1);
  const succeeded = {
    ...item(successKey, 2),
    selectedConditionModuleIds: [],
    builtinRequest: {
      version: 1,
      prompt: '已定稿提示词',
      promptFingerprint: canonicalSha256('已定稿提示词'),
      referenceSnapshots: []
    }
  };
  const activeScope = {
    version: 2,
    batchConfirmedAt: confirmedAt,
    itemKeys: [failureKey, successKey],
    hasMore: false,
    cursor: 2,
    candidateFingerprint: hex('a')
  };
  const candidateSnapshot = {
    version: 1,
    runId: `builtin-run-${'b'.repeat(32)}`,
    batchFingerprint: hex('c'),
    candidateFingerprint: activeScope.candidateFingerprint
  };
  return {
    version: 5,
    builtAt: '2026-08-28T01:03:00.000Z',
    routingConfig: 'assets/图片生成/出图路由.json',
    routingFingerprint: hex('d'),
    routingResourceFingerprints: {},
    eligibilityFingerprint: hex('e'),
    candidateSnapshot,
    activeScope,
    conditionMatching: {
      version: 3,
      owner: 'screenplay-pipeline',
      catalogFingerprint: getBuiltinCatalogFingerprint(),
      conditionRegistryFingerprint: getConditionModuleRegistryFingerprint(),
      bindingFingerprint: makeImageQueueClassificationBindingFingerprint({
        candidateSnapshot,
        activeScope
      })
    },
    classificationFailures: [{
      key: failureKey,
      reasonCode: 'FUTURE_CLASSIFICATION_FAILURE'
    }],
    builtinPromptBatch: {
      confirmedAt,
      enabledSheets: ['角色']
    },
    items: [failed, succeeded]
  };
};

const classificationFailureState = (queue) => {
  const failed = queue.items[0];
  return {
    status: 'classification_failed',
    backend: 'builtin',
    attempts: 0,
    outputPath: failed.outputPath,
    error: '当前资产的提示词分支分类未完成',
    updatedAt: '2026-08-28T01:03:00.000Z',
    inputFingerprint: failed.inputFingerprint,
    assetFingerprint: failed.assetFingerprint,
    assetInputFingerprint: failed.assetInputFingerprint,
    builtinGenerationSession: confirmedAt,
    terminal: true,
    classificationFailure: {
      version: 1,
      reasonCode: queue.classificationFailures[0].reasonCode
    },
    attemptLedger: {}
  };
};

test('classification failure reason codes are bounded and malformed values downgrade safely', () => {
  assert.equal(normalizeClassificationFailureReasonCode('future-lowercase'), 'CLASSIFICATION_FAILED');
  assert.equal(
    normalizeClassificationFailureReasonCode('FUTURE_CLASSIFICATION_FAILURE'),
    'FUTURE_CLASSIFICATION_FAILURE'
  );
  assert.equal(classificationFailuresAreValid([
    { key: failureKey, reasonCode: 'FUTURE_CLASSIFICATION_FAILURE' }
  ], { scopeItemKeys: [failureKey, successKey] }), true);
  assert.equal(classificationFailuresAreValid([
    { key: failureKey, reasonCode: 'future-lowercase' }
  ], { scopeItemKeys: [failureKey, successKey] }), false);
});

test('v5 active scope enforces assignment XOR classificationFailure and exact window binding', () => {
  const queue = makeQueue();
  assert.equal(assertConditionMatchingQueueCurrent(queue), true);
  const queueInfo = validateQueue(queue);
  assert.deepEqual([...queueInfo.classificationFailedKeys], [failureKey]);
  assert.deepEqual([...queueInfo.claimableKeys], [successKey]);

  const conflicting = structuredClone(queue);
  conflicting.items[0].selectedConditionModuleIds = [];
  assert.throws(
    () => assertConditionMatchingQueueCurrent(conflicting),
    /assignment XOR classificationFailure/u
  );

  const rebound = structuredClone(queue);
  rebound.activeScope.cursor += 1;
  assert.throws(
    () => assertConditionMatchingQueueCurrent(rebound),
    /不属于当前冻结候选快照与 activeScope/u
  );
});

test('classification failures become terminal progress and remain unclaimable', async () => {
  const queue = makeQueue();
  const failedItem = queue.items[0];
  const items = buildPreservedProgressItems({
    items: [failedItem],
    previousProgress: { version: 3, items: {} },
    referenceRedrawMode: false,
    reuseReferenceRedrawProgress: false,
    selectedBuiltinBatch: queue.builtinPromptBatch,
    builtinDefinition: null,
    scopeItemKeys: [failureKey],
    classificationFailures: queue.classificationFailures
  });
  assert.equal(items[failureKey].status, 'classification_failed');
  assert.equal(items[failureKey].terminal, true);
  assert.equal(Object.hasOwn(failedItem, 'builtinRequest'), false);

  const progress = {
    version: 3,
    routingFingerprint: queue.routingFingerprint,
    items: { [failureKey]: classificationFailureState(queue) }
  };
  const queueInfo = validateQueue(queue);
  const summary = validateProgress(progress, queue, queueInfo);
  assert.equal(summary.counts.failed, 1);
  assert.equal(summary.counts.pending, 1);

  await assert.rejects(
    selectNextImageJob({
      queue,
      onlyKey: failureKey,
      builtinPromptBatch: queue.builtinPromptBatch,
      builtinPromptSpecByKey: new Map(),
      builtinPromptFingerprintByKey: new Map(),
      progress,
      generationQuota: { claimedKeys: new Set(), limitReached: false },
      resolveImageOutput: () => { throw new Error('failed item must not resolve an output'); },
      validPngFile: async () => false
    }),
    /分类失败，不能领取 ImageGen/u
  );

  assert.throws(
    () => validateProgress({ ...progress, items: {} }, queue, queueInfo),
    (error) => error instanceof CodexImagegenHandoffError
      && /classification_failed/u.test(error.message)
  );
});
