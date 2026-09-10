import test from 'node:test';
import assert from 'node:assert/strict';
import { analysisCurrentBatch } from '../src/ui/features/workbench/production-pipeline-presentation.mjs';
import { deriveScreenplayTaskControl } from '../src/ui/features/workbench/screenplay-task-control.mjs';

test('all blocked episodes remain visible and exhausted semantic work is not offered an ineffective retry', () => {
  const run = { lifecycle: 'running', activeCalls: [] };
  const episodeExtractions = [2, 3, 4, 5].map(episodeIndex => ({ episodeIndex,
    status: 'waiting_user_disposition', lastFailure: { code: 'EPISODE_SEMANTIC_REWORK_EXHAUSTED', message: `第 ${episodeIndex} 项原文问题` } }));
  const batch = analysisCurrentBatch({ run, episodeExtractions });
  assert.equal(batch.failed, 4);
  assert.equal(batch.statusLabel, '返工已达上限');
  for (const { episodeIndex } of episodeExtractions) assert.ok(batch.message.includes(`第 ${episodeIndex} 集`));
  assert.match(batch.message, /继续.*不能/);
  const control = deriveScreenplayTaskControl({ run, episodeExtractions });
  assert.equal(control.canStart, false);
  assert.equal(control.canCancel, true);
});

test('ordinary execution failures can still receive the explicit retry while unknown outcomes can reconcile', () => {
  for (const status of ['waiting_user_disposition', 'reconciling_outcome']) {
    const run = { lifecycle: 'running', activeCalls: [] };
    const episodeExtractions = [{ episodeIndex: 2, status,
      lastFailure: { code: 'APP_SERVER_RPC_ERROR', message: '连接失败' } }];
    assert.equal(deriveScreenplayTaskControl({ run, episodeExtractions }).canStart, true);
  }
});
