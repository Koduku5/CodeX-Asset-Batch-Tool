import assert from 'node:assert/strict';
import test from 'node:test';
import { PIPELINE_STAGE_DESCRIPTORS } from '../src/shared/pipeline-stage-descriptors.mjs';
import * as presentation from '../src/ui/features/workbench/production-pipeline-presentation.mjs';
const { productionPipelineStages, stageInteractionDisabled, stageOpensProductionWorkbench } = presentation;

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

test('monitor uses current review groups and follows background content generation through lock', () => {
  const draft = data('idle', 'draft');
  draft.production.progress = { total: 91, completed: 37, failed: 0 };
  draft.review = { sourceRevision: { revisionId: 'current' }, cases: [{ caseId: 'remaining' }] };
  draft.production.phase = 'review';
  let shown = presentation.productionCurrentBatch(draft);
  assert.match(shown.message, /1.*待确认/u);
  draft.review.cases = [];
  draft.production.phase = 'generating';
  shown = presentation.productionCurrentBatch(draft);
  assert.equal(shown.state, 'running');
  assert.equal(shown.completed, 37);
  assert.deepEqual(shown.progress, { mode: 'determinate', done: 37, total: 91, percent: 41 });
  draft.production.phase = 'editing';
  draft.production.progress = { total: 91, completed: 91, failed: 0 };
  assert.equal(presentation.productionCurrentBatch(draft).statusLabel, '待锁定');
  draft.production.lock.state = 'failed';
  draft.production.lock.error = '导出目录不可写';
  assert.match(presentation.productionCurrentBatch(draft).message, /导出目录不可写/u);
  draft.production.lock.state = 'published';
  assert.equal(presentation.productionCurrentBatch(draft).state, 'complete');
  assert.equal(presentation.productionCurrentBatch(null), null);
  assert.equal(presentation.productionCurrentBatch(data('idle', 'external')), null);
});

test('monitor and stages accept the lightweight status envelope without asset or evidence payloads', () => {
  const status = { sourceKind: 'draft', assetCount: 477,
    review: { available: true, sourceRevision: { revisionId: 'current' }, unresolvedCount: 3 },
    production: { phase: 'generating', progress: { total: 478, completed: 211, failed: 0 }, error: null,
      world: { state: 'ready' }, notes: { total: 477, ready: 210, generating: 267, failed: 0, stale: 0, missing: 0 },
      lock: { state: 'idle' } } };
  const shown = productionPipelineStages(stages, status);
  assert.equal(shown.find((stage) => stage.id === 'world-overview').state, 'complete');
  assert.equal(shown.find((stage) => stage.id === 'asset-visual-specs').state, 'active');
  assert.match(presentation.productionCurrentBatch(status).message, /211 \/ 478/u);
  status.production.phase = 'review';
  assert.match(presentation.productionCurrentBatch(status).message, /3.*待确认/u);
});

test('active screenplay analysis owns the monitor title even when an older review is published', () => {
  const old = data('published', 'draft');
  old.review = { sourceRevision: { revisionId: 'old' }, cases: [] };
  const status = { run: { lifecycle: 'running', activeCalls: [
    { kind: 'episode', key: '2' }, { kind: 'episode', key: '3' }
  ] }, episodes: [{ episodeIndex: 1 }, { episodeIndex: 2 }, { episodeIndex: 3 }, { episodeIndex: 4 }] };
  assert.equal(presentation.analysisCurrentBatch(status).label, '正在提取候选：2-3集');
  assert.equal(presentation.productionCurrentBatch(old).state, 'complete');
  status.run.activeCalls = [{ kind: 'merge', key: 'block-001' }];
  assert.equal(presentation.analysisCurrentBatch(status).label, '正在消解：准备比较资料');
  status.analysisProgress = { phase: 'importance', state: 'running' };
  assert.equal(presentation.analysisCurrentBatch(status).label, '评估重要性中');
  status.run.lifecycle = 'cancelled';
  assert.equal(presentation.analysisCurrentBatch(status).state, 'cancelled');
  assert.equal(presentation.analysisCurrentBatch({ run: { lifecycle: 'completed', activeCalls: [] } }), null);
  const shown = productionPipelineStages([{ id: 'analysis', state: 'active', label: '资产提取与消解' }], old);
  assert.equal(shown[0].state, 'active');
});

test('merge progress distinguishes coverage, comparisons, source reads and finalization without a false overall percentage', () => {
  const status = { run: { lifecycle: 'running', activeCalls: [{ kind: 'merge', turns: Array(256).fill({}) }] },
    analysisProgress: { phase: 'matching', state: 'running', matching: { stage: 'coverage', pass: 1,
      totalTasks: 1199, completedTasks: 254, activeRequests: 6, retryingTasks: 0, contextRequests: 2,
      lastResultAt: '2026-09-10T05:00:00.000Z' } } };
  let shown = presentation.analysisCurrentBatch(status, { now: Date.parse('2026-09-10T05:00:30.000Z') });
  assert.equal(shown.label, '正在消解：扫描跨集关联');
  assert.deepEqual(shown.progress, { mode: 'determinate', done: 254, total: 1199, percent: 21 });
  assert.match(shown.message, /正在运行 6 个请求.*2 项需补充依据.*最近返回.*进度仅表示当前阶段/u);
  assert.equal(shown.completed, 0, 'coverage is not a delivered asset count');
  shown = presentation.analysisCurrentBatch(status, { now: Date.parse('2026-09-10T05:03:00.000Z') });
  assert.equal(shown.statusLabel, '等待返回');
  assert.match(shown.message, /3 分钟无新返回/u);
  assert.equal(shown.state, 'running', 'lack of a recent result alone does not prove timeout');
  status.analysisProgress.matching = { stage: 'resolution', pass: 2, totalTasks: 20, completedTasks: 3, activeRequests: 1, retryingTasks: 1 };
  shown = presentation.analysisCurrentBatch(status);
  assert.equal(shown.label, '正在消解：判断身份与造型');
  assert.equal(shown.statusLabel, '重试中');
  assert.match(shown.message, /第 2 轮比较/u);
  status.analysisProgress.matching.finalReview = true;
  shown = presentation.analysisCurrentBatch(status);
  assert.match(shown.message, /剩余疑点最后核对（完整相关原文）/u);
  assert.doesNotMatch(shown.message, /第 2 轮比较/u);
  for (const stage of ['context', 'finalizing']) {
    status.analysisProgress.matching.stage = stage;
    assert.equal(presentation.analysisCurrentBatch(status).progress.mode, 'indeterminate');
  }
  status.analysisProgress.state = 'failed'; status.analysisProgress.error = { message: '活动调用数量超过上限' };
  assert.equal(presentation.analysisCurrentBatch(status).message, '活动调用数量超过上限');
  assert.equal(presentation.analysisCurrentBatch(status).state, 'failed');
  status.run.lifecycle = 'paused';
  assert.equal(presentation.analysisCurrentBatch(status).state, 'paused');
});

test('active screenplay analysis remains visible above an older completed generation batch', async () => {
  const { deriveCurrentBatchPresentation, selectCurrentBatchPresentation } = await import('../src/ui/services/current-batch-presentation.mjs');
  const generation = deriveCurrentBatchPresentation({
    activeTask: null,
    run: { phase: 'completed', counts: { selected: 90, completed: 90, failed: 0 } },
  });
  const status = {
    run: { lifecycle: 'running', activeCalls: [{ kind: 'episode', key: '3' }] },
    episodes: [{ episodeIndex: 1 }, { episodeIndex: 2 }, { episodeIndex: 3 }],
  };
  const analysis = presentation.analysisCurrentBatch(status);
  assert.equal(analysis.source, 'screenplay-analysis');
  assert.equal(selectCurrentBatchPresentation({ generation, screenplay: analysis }), analysis);

  status.run.activeCalls = [];
  status.run.lifecycle = 'running';
  const waiting = presentation.analysisCurrentBatch(status);
  assert.equal(waiting.label, '等待分析调度');
  assert.equal(selectCurrentBatchPresentation({ generation, screenplay: waiting }), waiting);

  status.episodeExtractions = [{ status: 'waiting_user_disposition', lastFailure: { message: '重试预算已耗尽' } }];
  const failed = presentation.analysisCurrentBatch(status);
  assert.equal(failed.state, 'failed');
  assert.equal(selectCurrentBatchPresentation({ generation, screenplay: failed }), failed);
});

test('unresolved episode outcomes show the real failure and require reconciliation instead of claiming idle or completed', () => {
  const status = { run: { lifecycle: 'running', activeCalls: [] }, episodeExtractions: [{
    status: 'reconciling_outcome', lastFailure: { code: 'APP_SERVER_RPC_ERROR', message: '会话记录暂不可读' }
  }] };
  const uncertain = presentation.analysisCurrentBatch(status);
  assert.equal(uncertain.state, 'failed');
  assert.match(uncertain.label, /核对/u);
  assert.equal(uncertain.message, '会话记录暂不可读');
  status.episodeExtractions[0].status = 'waiting_user_disposition';
  assert.equal(presentation.analysisCurrentBatch(status).message, '会话记录暂不可读');
});

test('a previous verified publication cannot disable controls for the current unfinished analysis', async () => {
  const { deriveScreenplayDeliveryStatus } = await import('../src/ui/features/workbench/screenplay-delivery-status.mjs');
  const status = { run: { lifecycle: 'running', activeCalls: [{ kind: 'episode', key: '1' }] },
    mergeBlocks: [{ status: 'waiting_members' }], productionPublication: { state: 'published', verified: true } };
  const delivery = deriveScreenplayDeliveryStatus(status, true);
  assert.equal(delivery.analysisOwnsControls, true);
  assert.equal(delivery.deliveryFinished, false);
  assert.equal(delivery.completionRecoveryRequired, false);
  status.run.lifecycle = 'cancelled';
  status.run.cancellationPending = true;
  assert.equal(presentation.analysisCurrentBatch(status).label, '正在取消分析');
});

test('linked analysis shows protagonist work then yields the monitor to production review', () => {
  const status = { run: { lifecycle: 'running', activeCalls: [{ kind: 'review', key: 'protagonists' }] },
    episodes: [{ episodeIndex: 1 }], assetDirectory: { committedEpisodes: 1 } };
  assert.equal(presentation.analysisCurrentBatch(status).label, '正在识别主角与计算重要性');
  status.run.activeCalls = [];
  status.directoryImportance = { selection: { status: 'assessed' } };
  assert.equal(presentation.analysisCurrentBatch(status), null);
});

test('a successful pause remains paused when an episode also requires retry', () => {
  for (const lifecycle of ['pausing', 'paused']) {
    const result = presentation.analysisCurrentBatch({ run: { lifecycle, activeCalls: [] },
      episodeExtractions: [{ episodeIndex: 38, status: 'waiting_user_disposition', lastFailure: { message: '证据错误' } }] });
    assert.equal(result.state, 'paused');
    assert.match(result.label, /暂停/u);
    assert.match(result.message, /第 38 集.*继续/u);
  }
});
