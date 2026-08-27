import assert from 'node:assert/strict';
import test from 'node:test';

import {
  deriveGenerationSafeDrainPresentation,
} from '../src/ui/services/generation-safe-drain-presentation.mjs';

test('pausing presentation reports stopped admission and active settlement work', () => {
  const presentation = deriveGenerationSafeDrainPresentation({
    phase: 'pausing',
    counts: { active: 3 },
  });

  assert.equal(presentation.headline, '正在暂停…');
  assert.deepEqual(presentation.details, [
    '已停止领取新项目',
    '当前还有 3 张正在出图、落库或恢复',
  ]);
  assert.equal(presentation.countdown, null);
  assert.equal(presentation.rebuildPending, false);
});

test('ordinary cancellation presents every reliable drain count and a fixed deadline', () => {
  const presentation = deriveGenerationSafeDrainPresentation({
    phase: 'cancelling',
    postCancelIntent: 'none',
    counts: { pending: 12 },
    cancellation: {
      deadlineAt: '2026-08-28T08:01:00.000Z',
      active: 3,
      recovered: 4,
      blocked: 1,
    },
    blockedCount: 2,
    quarantinedResults: [{ claimId: 'claim-a' }],
    pendingRebuildConfig: null,
  }, { now: Date.parse('2026-08-28T08:00:00.000Z') });

  assert.equal(presentation.headline, '正在安全结束旧出图任务');
  assert.deepEqual(presentation.details, [
    '已停止领取新项目',
    '已保存 4 张',
    '等待证据 3 张',
    '隔离 2 张',
    '未生成 12 张',
    '剩余 01:00',
  ]);
  assert.equal(presentation.countdown, '01:00');
  assert.equal(presentation.rebuildPending, false);
});

test('cancelling rebuild uses the same countdown and identifies the frozen click snapshot', () => {
  const presentation = deriveGenerationSafeDrainPresentation({
    phase: 'cancelling_rebuild',
    postCancelIntent: 'rebuild',
    counts: { pending: 5 },
    cancellation: {
      deadlineAt: '2026-08-28T08:01:00.100Z',
      active: 1,
      recovered: 2,
      blocked: 0,
    },
    blockedCount: 0,
    quarantinedResults: [],
    pendingRebuildConfig: { version: 1 },
  }, { now: Date.parse('2026-08-28T08:00:00.000Z') });

  assert.equal(presentation.countdown, '01:01');
  assert.deepEqual(presentation.details.slice(-2), [
    '收尾完成后将自动重新判断并从头建立新批次',
    '本次使用的是点击重建时保存的配置',
  ]);
  assert.equal(presentation.rebuildPending, true);
});

test('drain presentation normalizes absent optional counters without inventing a deadline', () => {
  const presentation = deriveGenerationSafeDrainPresentation({ phase: 'cancelling' });

  assert.deepEqual(presentation.details, [
    '已停止领取新项目',
    '已保存 0 张',
    '等待证据 0 张',
    '隔离 0 张',
    '未生成 0 张',
  ]);
  assert.equal(presentation.countdown, null);
  assert.equal(deriveGenerationSafeDrainPresentation({ phase: 'completed_with_blocked' }), null);
});
