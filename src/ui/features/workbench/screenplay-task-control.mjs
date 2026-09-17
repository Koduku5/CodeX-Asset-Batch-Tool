const records = (value) => Array.isArray(value) ? value : [];

const allEpisodesCommitted = (status) => {
  const episodes = records(status?.episodes);
  return episodes.length > 0 && status?.assetDirectory?.committedEpisodes === episodes.length;
};

const completedEpisodeCount = (status) => {
  const completed = new Set(records(status?.episodeExtractions).filter((item) => (
    ['committed', 'completed', 'succeeded'].includes(String(item?.status))
  )).map((item) => item?.episodeIndex)).size;
  return completed || records(status?.extractions).length;
};

const analysisBatch = (status) => {
  const run = status?.run;
  if (!run || run.lifecycle === 'completed') return null;
  const base = { completed: 0, failed: 0, progress: { mode: 'none' }, message: '' };
  if (run.lifecycle === 'cancelled') return { ...base, source: 'screenplay-analysis', phase: run.cancellationPending ? 'preparing' : 'cancelled', state: run.cancellationPending ? 'running' : 'cancelled',
    label: run.cancellationPending ? '正在取消分析' : '分析已取消', statusLabel: run.cancellationPending ? '核对终态中' : '已取消' };
  const failure = status.episodeExtractions?.find((item) => item.status === 'waiting_retry');
  if (['paused', 'pausing'].includes(run.lifecycle)) return { ...base, source: 'screenplay-analysis',
    phase: run.lifecycle, state: 'paused', label: run.lifecycle === 'pausing' ? '分析正在暂停' : '分析已暂停',
    statusLabel: run.lifecycle === 'pausing' ? '暂停中' : '已暂停',
    message: failure ? `${failure.episodeIndex ? `第 ${failure.episodeIndex} 集` : '分析'}有错误待处理，继续后重试失败部分。` : '' };
  if (status.categoryProgress?.length && run.activeCalls?.some(call => call.kind === 'episode' && call.key === 'category-pipelines')) {
    const labels = { people: '人物与群演', scenes: '场景', props: '道具', creatures: '生物' };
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
  const ranges = [];
  for (const index of episodes) {
    const last = ranges.at(-1);
    if (last && index === last[1] + 1) last[1] = index;
    else ranges.push([index, index]);
  }
  if (ranges.length) return { ...base, source: 'screenplay-analysis', phase: 'preparing', state: 'running',
    label: `正在提取候选：${ranges.map(([first, last]) => first === last ? `${first}` : `${first}-${last}`).join('，')}集`,
    statusLabel: '运行中', progress: { mode: 'indeterminate' } };
  const uncertain = status.episodeExtractions?.find(item => item.status === 'reconciling_outcome');
  if (uncertain) return { ...base, source: 'screenplay-analysis', phase: 'attention-required', state: 'failed', failed: 1,
    label: '分析结果待核对', statusLabel: '待继续',
    message: String(uncertain.lastFailure?.message ?? '上次会话终态尚未确认，继续后先核对原会话。') };
  return { ...base, source: 'screenplay-analysis', phase: 'idle', state: 'idle', label: '等待分析调度', statusLabel: '等待开始' };
};

/**
 * Authoritative in-process projection from raw screenplay status to every
 * user-visible lifecycle decision. Callers render or execute this result;
 * they do not reinterpret lifecycle combinations themselves.
 * @param {{
 *   status?: Record<string, any> | null,
 *   scheduling?: boolean,
 *   loading?: boolean,
 *   reviewBusy?: boolean,
 *   stageBusy?: boolean,
 *   reviewLoaded?: boolean,
 *   reviewCount?: number,
 *   reviewApproved?: boolean,
 *   analysisStageComplete?: boolean
 * }} input
 */
export const deriveScreenplayRuntimeProjection = ({
  status = null,
  scheduling = false,
  loading = false,
  reviewBusy = false,
  stageBusy = false,
  reviewLoaded = false,
  reviewCount = 0,
  reviewApproved = false,
  analysisStageComplete = false
} = {}) => {
  const run = status?.run ?? null;
  const lifecycle = String(run?.lifecycle ?? 'prepared');
  const publication = status?.productionPublication ?? null;
  const analysisOwnsControls = Boolean(run) && lifecycle !== 'completed'
    && (lifecycle === 'cancelled' || status?.analysisReady !== true);
  const effectivePublication = analysisOwnsControls ? null : publication;
  const publicationFinished = !analysisOwnsControls
    && publication?.state === 'published' && publication.verified === true;
  const deliveryFinished = !analysisOwnsControls
    && (publication ? publicationFinished : lifecycle === 'completed');
  const cancellationPending = lifecycle === 'cancelled' && run?.cancellationPending === true;
  const cancelledRestartable = lifecycle === 'cancelled' && !cancellationPending;
  const committed = allEpisodesCommitted(status);
  const completedEpisodes = completedEpisodeCount(status);
  const workbenchReady = !(status?.phase === 'frozen' && !committed
      && ['running', 'pausing', 'paused'].includes(lifecycle))
    && (Boolean(effectivePublication) || reviewApproved || analysisStageComplete || committed);
  const openWorkbench = !cancelledRestartable && workbenchReady;
  const effectiveRun = effectivePublication ? null : run;
  const effectiveScheduling = effectivePublication
    ? effectivePublication.state === 'publishing'
    : scheduling || status?.schedulerActive === true || status?.schedulerQueued === true;
  const terminal = deliveryFinished || lifecycle === 'completed';
  const running = !terminal && !cancelledRestartable && (
    cancellationPending || effectiveScheduling || Boolean(stageBusy) || records(effectiveRun?.activeCalls).length > 0
  );
  const controls = Object.freeze({
    running,
    busy: Boolean(loading || reviewBusy),
    canCancel: Boolean(effectiveRun) && !terminal && !cancelledRestartable,
    canPause: Boolean(effectiveRun) && lifecycle === 'running',
    canStart: (cancelledRestartable ? true : !terminal && !running)
      && !(lifecycle !== 'cancelled' && !effectivePublication && reviewLoaded && committed),
    canContinue: !deliveryFinished && !scheduling && lifecycle === 'paused',
    canRecover: !deliveryFinished && !loading && !scheduling,
    intent: cancelledRestartable ? 'restart'
      : Boolean(effectiveRun) || lifecycle === 'paused' || reviewLoaded || completedEpisodes > 0 ? 'resume' : 'start'
  });
  const statusLabel = publicationFinished ? '已锁定并导出'
    : effectivePublication ? effectivePublication.state === 'idle' ? '待锁定' : effectivePublication.state === 'publishing' ? '发布中' : '发布待重试'
      : deliveryFinished ? '交付完成'
        : reviewLoaded ? `待审核 ${reviewCount}`
          : lifecycle === 'running' || scheduling || stageBusy ? '处理中'
            : lifecycle === 'paused' ? '已暂停'
              : lifecycle === 'cancelled' ? cancellationPending ? '取消收尾中' : '已取消，可重新开始' : '已就绪';
  return Object.freeze({
    lifecycle,
    publication: effectivePublication,
    publicationFinished,
    deliveryFinished,
    analysisOwnsControls,
    cancellationPending,
    completedEpisodes,
    allEpisodesCommitted: committed,
    reviewReady: status?.analysisReady === true && committed,
    workbenchReady,
    openWorkbench,
    shouldPoll: Boolean(scheduling || status?.schedulerActive === true || status?.schedulerQueued === true
      || records(run?.activeCalls).length > 0 || cancellationPending),
    hasCategoryFailures: records(status?.episodeExtractions).some((entry) => entry.status === 'waiting_retry'),
    statusLabel,
    primaryLabel: effectivePublication ? '核对制作队列' : lifecycle === 'cancelled' ? '重新开始分析'
      : completedEpisodes > 0 ? '继续逐集分析' : '开始逐集分析',
    analysisBatch: analysisBatch(status),
    controls
  });
};
