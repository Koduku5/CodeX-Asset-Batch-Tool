import { PIPELINE_STAGE_DESCRIPTOR_BY_ID } from '../../../shared/pipeline-stage-descriptors.mjs';

const contentState = (state) => state === 'ready' ? 'complete'
  : state === 'generating' ? 'active' : ['failed', 'stale'].includes(state) ? 'warning' : 'waiting';

// The workbench owns draft/review/publication status. File existence alone
// cannot prove that the user has checked and locked the current production list.
export function productionPipelineStages(stages, workbench, { unavailable = false } = {}) {
  const production = workbench?.production;
  const external = workbench?.sourceKind === 'external'
    || stages.some((stage) => stage.id === 'split' && stage.state === 'skipped');
  return stages.map((source) => {
    const descriptor = PIPELINE_STAGE_DESCRIPTOR_BY_ID[source.id];
    const stage = { ...source, label: descriptor?.label ?? source.label };
    if (['world-overview', 'asset-visual-specs', 'excel'].includes(stage.id)) stage.interaction = 'review-production';
    if (stage.id === 'excel') {
      const lock = production?.lock;
      return { ...stage, state: lock?.state === 'published' ? 'complete' : lock?.state === 'publishing' ? 'active'
        : lock?.state === 'failed' || unavailable ? 'warning' : 'waiting',
      statusLabel: unavailable ? '状态读取失败' : !production ? '读取核验状态…'
        : lock?.state === 'published' ? '已锁定' : lock?.state === 'publishing' ? '锁定导出中'
          : lock?.state === 'failed' ? '锁定待重试' : '待核验',
      description: external ? '检查资产表中的名称、类别与制作说明，保存并锁定；外部表没有剧本原文证据。'
        : '在出图队列检查编辑中处理疑点、对照原文与制作内容，核对后锁定并导出资产表。' };
    }
    if (stage.id === 'analysis') {
      stage.description = '按分类逐集提取资产、身份和外观原文，各分类独立推进；无法判断的疑点交由人工核对。';
    }
    if (external) return stage;
    if (production && stage.id === 'world-overview') {
      stage.state = contentState(production.world.state);
      stage.statusLabel = production.phase === 'review' ? '待人工核对' : undefined;
      stage.description = '先在出图队列检查编辑中完成人工核对，再生成世界观及制作说明。';
    }
    if (production && stage.id === 'asset-visual-specs') {
      const notes = Object.values(production.assetsByKey ?? {});
      const summary = production.notes;
      stage.state = summary ? summary.total > 0 && summary.ready === summary.total ? 'complete'
        : summary.failed > 0 || summary.stale > 0 ? 'warning'
          : production.phase === 'generating' ? 'active' : 'waiting'
        : notes.length && notes.every((note) => note.state === 'ready') ? 'complete'
        : notes.some((note) => ['failed', 'stale'].includes(note.state)) ? 'warning'
          : production.phase === 'generating' ? 'active' : 'waiting';
      stage.description = '生成后可以继续查看和修改制作说明，锁定前不会开始出图。';
    }
    return stage;
  });
}

export const stageOpensProductionWorkbench = (stage) => stage?.interaction === 'review-production' || stage?.id === 'excel';

export const stageInteractionDisabled = (stage, { projectBusy, busyAction }) => (
  stageOpensProductionWorkbench(stage) || stage.interaction === 'configure-generation' ? false
    : Boolean(projectBusy || busyAction || ['complete', 'skipped', 'registered'].includes(stage.state))
);

const mergeBatchProgress = (progress, now) => {
  const matching = progress?.matching;
  const importance = progress?.phase === 'importance';
  const stage = matching?.stage;
  const label = importance ? '评估重要性中' : `正在消解：${{
    coverage: '扫描跨集关联', resolution: '判断身份与造型', context: '补充原文依据', finalizing: '核对并整理结果'
  }[stage] ?? '准备比较资料'}`;
  const done = importance ? progress.completedForms : matching?.completedTasks;
  const total = importance ? progress.totalForms : matching?.totalTasks;
  const counted = (importance || ['coverage', 'resolution'].includes(stage))
    && [done, total].every(value => Number.isSafeInteger(value) && value >= 0) && total > 0 && done <= total;
  const detail = [];
  if (matching?.finalReview) detail.push('剩余疑点最后核对（完整相关原文）');
  else if (matching?.pass > 1) detail.push(`第 ${matching.pass} 轮比较`);
  if (Number.isSafeInteger(matching?.activeRequests)) detail.push(`正在运行 ${matching.activeRequests} 个请求`);
  if (matching?.retryingTasks > 0) detail.push(`${matching.retryingTasks} 项待重试`);
  if (matching?.contextRequests > 0) detail.push(`${matching.contextRequests} 项需补充依据`);
  const returnedAt = Date.parse(matching?.lastResultAt ?? '');
  const silentSeconds = Number.isFinite(returnedAt) ? Math.max(0, Math.floor((now - returnedAt) / 1000)) : null;
  if (silentSeconds !== null) {
    detail.push(`最近返回 ${new Date(returnedAt).toLocaleTimeString('zh-CN', { hour12: false })}`);
    if (silentSeconds >= 120) detail.push(`已 ${Math.floor(silentSeconds / 60)} 分钟无新返回，等待当前请求`);
  } else if (counted && done > 0) detail.push('已恢复此前保存的结果');
  else if (['coverage', 'resolution'].includes(stage)) detail.push('等待首个结果返回');
  if (importance) detail.push('依据剧情评估资产重要性');
  if (!importance && !matching) detail.push('等待子任务进度上报');
  if (counted) detail.push('进度仅表示当前阶段');
  return { label, message: detail.join(' · '),
    statusLabel: matching?.retryingTasks > 0 ? '重试中' : silentSeconds >= 120 ? '等待返回' : '运行中',
    progress: counted ? { mode: 'determinate', done, total, percent: Math.min(100, Math.round(done / total * 100)) }
      : { mode: 'indeterminate' } };
};

export function analysisCurrentBatch(status, { now = Date.now() } = {}) {
  const run = status?.run;
  if (!run || run.lifecycle === 'completed') return null;
  const base = { completed: 0, failed: 0, progress: { mode: 'none' }, message: '' };
  if (run.lifecycle === 'cancelled') return { ...base, source: 'screenplay-analysis', phase: run.cancellationPending ? 'preparing' : 'cancelled', state: run.cancellationPending ? 'running' : 'cancelled',
    label: run.cancellationPending ? '正在取消分析' : '分析已取消', statusLabel: run.cancellationPending ? '核对终态中' : '已取消' };
  const failure = status.episodeExtractions?.find((item) => item.status === 'waiting_user_disposition')
    ?? status.mergeBlocks?.find((item) => item.status === 'blocked');
  if (['paused', 'pausing'].includes(run.lifecycle)) return { ...base, source: 'screenplay-analysis',
    phase: run.lifecycle, state: 'paused', label: run.lifecycle === 'pausing' ? '分析正在暂停' : '分析已暂停',
    statusLabel: run.lifecycle === 'pausing' ? '暂停中' : '已暂停',
    message: failure ? `${failure.episodeIndex ? `第 ${failure.episodeIndex} 集` : '分析'}有错误待处理，继续后重试失败部分。` : '' };
  if (status.categoryProgress?.length && run.activeCalls?.some(call => call.kind === 'episode' && call.key === 'category-pipelines')) {
    const labels = { people: '人物与群演', scenes: '场景', props: '道具', scene_props: '场景与道具', creatures: '生物' };
    const done = status.categoryProgress.reduce((sum, lane) => sum + lane.completedEpisodes, 0);
    const total = status.categoryProgress.reduce((sum, lane) => sum + lane.totalEpisodes, 0);
    return { ...base, source: 'screenplay-analysis', phase: 'preparing', state: 'running',
      label: '按分类逐集提取资产', statusLabel: '运行中',
      message: status.categoryProgress.map(lane => `${labels[lane.category] ?? lane.category} ${lane.completedEpisodes}/${lane.totalEpisodes}${lane.status === 'exhausted' ? ' · 待重试' : lane.status === 'reconciling_outcome' ? ' · 核对原调用' : ''}`).join('；'),
      progress: total > 0 ? { mode: 'determinate', done, total, percent: Math.round(done / total * 100) } : { mode: 'indeterminate' } };
  }
  if (failure || status.analysisProgress?.state === 'failed') return { ...base, source: 'screenplay-analysis', phase: 'attention-required', state: 'failed', failed: 1,
    label: '分析失败，等待处理', statusLabel: '待重试',
    message: String(failure?.lastFailure?.message ?? failure?.lastErrorMessage ?? failure?.lastErrorCode
      ?? status.analysisProgress?.error?.message ?? '请继续重试或取消当前任务。') };
  const calls = run.activeCalls ?? [];
  if (calls.some(call => call.kind === 'review' && call.key === 'protagonists')) return {
    ...base, source: 'screenplay-analysis', phase: 'preparing', state: 'running',
    label: '正在识别主角与计算重要性', statusLabel: '运行中', progress: { mode: 'indeterminate' }
  };
  const directory = status.assetDirectory;
  if (directory && directory.committedEpisodes === status.episodes?.length
    && directory.committedEpisodes > 0 && status.directoryImportance?.selection
    && !calls.some(call => ['episode', 'review'].includes(call.kind))) return null;
  const episodes = [...new Set(calls.filter((call) => call.kind === 'episode')
    .map((call) => Number(call.key)).filter((index) => Number.isSafeInteger(index) && index > 0))].sort((a, b) => a - b);
  let label;
  if (episodes.length) {
    const ranges = [];
    for (const index of episodes) {
      const last = ranges.at(-1);
      if (last && index === last[1] + 1) last[1] = index;
      else ranges.push([index, index]);
    }
    label = `正在提取候选：${ranges.map(([first, last]) => first === last ? `${first}` : `${first}-${last}`).join('，')}集`;
  } else if (calls.some((call) => call.kind === 'merge')) {
    return { ...base, source: 'screenplay-analysis', phase: 'preparing', state: 'running',
      ...mergeBatchProgress(status.analysisProgress, now) };
  }
  if (label) return { ...base, source: 'screenplay-analysis', phase: 'preparing', state: 'running', label,
    statusLabel: '运行中', progress: { mode: 'indeterminate' } };
  const uncertain = status.episodeExtractions?.find(item => item.status === 'reconciling_outcome');
  if (uncertain) return { ...base, source: 'screenplay-analysis', phase: 'attention-required', state: 'failed', failed: 1,
    label: '分析结果待核对', statusLabel: '待继续',
    message: String(uncertain.lastFailure?.message ?? '上次会话终态尚未确认，继续后先核对原会话。') };
  if (status.mergeBlocks?.length && status.mergeBlocks.every((block) => block.status === 'committed')) return null;
  return { ...base, source: 'screenplay-analysis', phase: 'idle', state: 'idle', label: '等待分析调度', statusLabel: '等待开始' };
}

// Share the workbench's current read-only projection with the monitor. The old
// extraction review snapshot does not track subsequent manual revisions.
export function productionCurrentBatch(workbench) {
  const production = workbench?.production;
  if (!production || workbench.sourceKind === 'external'
    || (!workbench.review?.canInitialize && !workbench.review?.sourceRevision)) return null;
  const { completed = 0, failed = 0, total = 0 } = production.progress ?? {};
  const count = workbench.review?.unresolvedCount ?? workbench.review?.cases?.length ?? 0;
  const lock = production.lock;
  const base = { completed, failed, progress: { mode: 'none' } };
  if (lock?.state === 'published') return { ...base, source: 'screenplay-production', phase: 'completed', state: 'complete',
    label: '已锁定并导出', statusLabel: '已锁定', message: '当前核对结果与资产表已保存，可配置出图。' };
  if (lock?.state === 'publishing') return { ...base, source: 'screenplay-production', phase: 'preparing', state: 'running',
    label: '正在锁定并导出资产表', statusLabel: '发布中', message: '正在保存同一次核对结果与资产表。', progress: { mode: 'indeterminate' } };
  if (lock?.state === 'failed') return { ...base, source: 'screenplay-production', failed: Math.max(1, failed), phase: 'attention-required', state: 'failed',
    label: '资产表发布需要处理', statusLabel: '待重试', message: lock.error || '请在工作台核对并重试锁定导出。' };
  if (production.phase === 'generating') return { ...base, source: 'screenplay-production', phase: 'preparing', state: 'running',
    label: '世界观及制作说明', statusLabel: '生成中', message: `制作内容已完成 ${completed} / ${total}${failed ? `，失败 ${failed} 项` : ''}`,
    progress: total > 0 ? { mode: 'determinate', done: completed, total, percent: Math.min(100, Math.round(completed / total * 100)) } : { mode: 'indeterminate' } };
  if (production.error || failed > 0) return { ...base, source: 'screenplay-production', phase: 'attention-required', state: 'failed',
    label: '制作内容需要处理', statusLabel: '待重试', message: production.error || `有 ${failed} 项制作内容生成失败，请在工作台查看并重试。` };
  if (production.phase === 'review') return { ...base, source: 'screenplay-production', phase: 'attention-required', state: 'paused',
    label: count > 0 ? '等待人工审核' : '待核对出图队列', statusLabel: count > 0 ? '待审核' : '待核对',
    message: count > 0 ? `还有 ${count} 个归并结果待确认` : '请在工作台核对队列后显式生成世界观及制作说明。' };
  return { ...base, source: 'screenplay-production', phase: 'attention-required', state: 'paused', label: '制作内容待锁定', statusLabel: '待锁定',
    message: '制作内容已生成，请在工作台核对后锁定并导出资产表。' };
}
