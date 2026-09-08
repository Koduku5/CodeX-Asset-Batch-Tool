import assert from 'node:assert/strict';
import test from 'node:test';
import { PIPELINE_STAGE_DESCRIPTORS } from '../src/shared/pipeline-stage-descriptors.mjs';
import { productionPipelineStages, stageInteractionDisabled, stageOpensProductionWorkbench } from '../src/ui/features/workbench/production-pipeline-presentation.mjs';

const stages = PIPELINE_STAGE_DESCRIPTORS.map((stage) => ({ ...stage, state: 'complete' }));
const externalStages = stages.map((stage) => ({ ...stage, state: stage.externalRegistrationState ?? stage.state }));
const data = (state, sourceKind = 'external') => ({ sourceKind, assets: [{ key: 'one' }],
  production: { phase: 'editing', world: { state: 'ready' }, assetsByKey: { one: { state: 'ready' } }, lock: { state } } });
const review = (items) => items.find((stage) => stage.id === 'excel');

test('an imported or pre-existing workbook does not prove review: only the current published lock does', () => {
  for (const input of [stages, externalStages]) {
    assert.equal(review(productionPipelineStages(input, null)).state, 'waiting');
    assert.equal(review(productionPipelineStages(input, data('idle'))).statusLabel, '待核验');
    assert.equal(review(productionPipelineStages(input, data('published'))).statusLabel, '已锁定');
    assert.equal(review(productionPipelineStages(input, data('publishing'))).statusLabel, '锁定导出中');
    assert.equal(review(productionPipelineStages(input, data('failed'))).statusLabel, '锁定待重试');
  }
});

test('opening review remains possible after lock, during generation and after a status read error', () => {
  for (const state of ['idle', 'published', 'publishing', 'failed']) {
    const stage = review(productionPipelineStages(stages, data(state)));
    assert.equal(stageOpensProductionWorkbench(stage), true);
    assert.equal(stageInteractionDisabled(stage, { projectBusy: true, busyAction: 'build-builtin-queue' }), false);
  }
  const failed = review(productionPipelineStages(stages, null, { unavailable: true }));
  assert.equal(failed.state, 'warning');
  assert.equal(failed.statusLabel, '状态读取失败');
  assert.equal(stageInteractionDisabled(failed, {}), false);
});

test('draft world and notes are complete before lock; edited content returns review to pending', () => {
  const draft = data('idle', 'draft');
  draft.review = { sourceRevision: { revisionId: 'review' } };
  const shown = productionPipelineStages(stages, draft);
  assert.equal(shown.find((stage) => stage.id === 'world-overview').state, 'complete');
  assert.equal(shown.find((stage) => stage.id === 'asset-visual-specs').state, 'complete');
  assert.equal(review(shown).state, 'waiting');
  draft.production.phase = 'generating';
  draft.production.world.state = 'generating';
  draft.production.assetsByKey.one.state = 'generating';
  const generating = productionPipelineStages(stages, draft);
  assert.equal(generating.find((stage) => stage.id === 'world-overview').state, 'active');
  assert.equal(generating.find((stage) => stage.id === 'asset-visual-specs').state, 'active');
});

test('external source skips extraction but describes table checks without claiming script evidence', () => {
  const shown = productionPipelineStages(externalStages, data('idle'));
  assert.ok(shown.slice(0, 4).every((stage) => stage.state === 'skipped'));
  assert.match(review(shown).description, /外部表没有剧本原文证据/u);
  assert.equal(review(shown).label, '核验');
  assert.equal(shown[1].label, '资产提取与消解');
  assert.equal(shown[3].label, '制作说明');
});
