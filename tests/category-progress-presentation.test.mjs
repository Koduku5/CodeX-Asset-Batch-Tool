import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveScreenplayRuntimeProjection } from '../src/ui/features/workbench/screenplay-task-control.mjs';
test('category lane admission presents live progress without requiring numeric episode calls', () => {
  const status = { run: { lifecycle: 'running', activeCalls: [{ kind: 'episode', key: 'category-pipelines' }] },
    categoryProgress: [{ category: 'people', completedEpisodes: 1, totalEpisodes: 60, status: 'pending' },
      { category: 'scenes', completedEpisodes: 0, totalEpisodes: 60, status: 'exhausted' },
      { category: 'props', completedEpisodes: 2, totalEpisodes: 60, status: 'pending' },
      { category: 'creatures', completedEpisodes: 4, totalEpisodes: 60, status: 'pending' }],
    episodeExtractions: [{ episodeIndex: 1, status: 'waiting_retry' }],
  };
  const view = deriveScreenplayRuntimeProjection({ status }).analysisBatch;
  assert.equal(view.state, 'running');
  assert.equal(view.label, '按分类逐集提取资产');
  assert.match(view.message, /人物与群演 1\/60/u);
  assert.match(view.message, /场景 0\/60 · 待重试/u);
  assert.match(view.message, /道具 2\/60/u);
  assert.match(view.message, /生物 4\/60/u);
});
