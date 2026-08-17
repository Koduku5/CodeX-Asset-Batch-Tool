const PARALLEL_ANALYSIS_PHASES = new Set([
  'ready', 'candidate_extraction', 'coreference_preparation',
  'coreference_resolution', 'residual_targeting', 'residual_resolution',
  'finalizing', 'complete'
]);

const cleanText = (value, maxLength = 160) => typeof value === 'string'
  ? value.replace(/[\r\n\t]+/g, ' ').trim().slice(0, maxLength) : '';
const safeTime = (value) => Number.isFinite(value) && value > 0
  ? new Date(value).toISOString() : null;
const orderedEpisodeList = (value, discovered) => {
  if (!Array.isArray(value)) return [];
  const allowed = new Set(discovered);
  const present = new Set(value.map(Number).filter(
    (episode) => Number.isInteger(episode) && allowed.has(episode)
  ));
  return discovered.filter((episode) => present.has(episode));
};
const nonnegativeInteger = (value) => Number.isInteger(value) && value >= 0 ? value : null;

export const deriveAnalysisProgressSnapshot = ({
  reading,
  readingStatus,
  discovered,
  episodeTotal,
  analyses
}) => {
  const completedEpisodes = orderedEpisodeList(reading?.completedEpisodes, discovered);
  const parallelAnalysis = Number(reading?.analysisProtocolVersion) === 2;
  const candidateCompletedEpisodes = parallelAnalysis
    ? orderedEpisodeList(reading?.candidateCompletedEpisodes, discovered) : [];
  const candidateCompletedSet = new Set(candidateCompletedEpisodes);
  const activeEpisodes = parallelAnalysis
    ? orderedEpisodeList(reading?.activeEpisodes, discovered)
      .filter((episode) => !candidateCompletedSet.has(episode))
    : [];
  const rawAnalysisPhase = cleanText(reading?.analysisPhase, 40);
  const recordedAnalysisPhase = rawAnalysisPhase === 'residual_review'
    ? 'residual_targeting' : rawAnalysisPhase;
  const analysisPhase = parallelAnalysis
    ? PARALLEL_ANALYSIS_PHASES.has(recordedAnalysisPhase) ? recordedAnalysisPhase
      : readingStatus === 'complete' ? 'complete' : 'ready'
    : null;
  const coreferenceCaseTotal = parallelAnalysis
    ? nonnegativeInteger(reading?.coreferenceCaseTotal) : null;
  const recordedCoreferenceCompleted = parallelAnalysis
    ? nonnegativeInteger(reading?.coreferenceCompletedCaseCount) : null;
  const coreferenceCompletedCaseCount = coreferenceCaseTotal !== null
    && recordedCoreferenceCompleted !== null
    && recordedCoreferenceCompleted <= coreferenceCaseTotal
    ? recordedCoreferenceCompleted : null;
  const residualCaseTotal = parallelAnalysis
    ? reading?.residualCaseTotal === undefined
      ? 0 : nonnegativeInteger(reading.residualCaseTotal)
    : null;
  const recordedResidualCompleted = parallelAnalysis
    ? reading?.residualCompletedCaseCount === undefined
      ? 0 : nonnegativeInteger(reading.residualCompletedCaseCount)
    : null;
  const residualCompletedCaseCount = residualCaseTotal !== null
    && recordedResidualCompleted !== null
    && recordedResidualCompleted <= residualCaseTotal
    ? recordedResidualCompleted : null;
  const formalAnalysisDone = completedEpisodes.length
    || (analyses.known ? Math.min(analyses.count, episodeTotal || analyses.count) : null);
  const analysisComplete = episodeTotal > 0
    && formalAnalysisDone === episodeTotal && readingStatus === 'complete';
  const rawResidualStatus = cleanText(reading?.residualStatus, 40) || 'not_started';
  const residualStatus = rawResidualStatus === 'pending_review'
    && residualCaseTotal !== null
    && residualCompletedCaseCount === residualCaseTotal
    ? 'complete' : rawResidualStatus;
  const analysisDetail = parallelAnalysis ? {
    phase: analysisPhase,
    candidate: { completed: candidateCompletedEpisodes.length, total: episodeTotal },
    activeEpisodes,
    coreference: {
      status: cleanText(reading?.coreferenceStatus, 40) || 'not_started',
      completed: coreferenceCompletedCaseCount,
      total: coreferenceCaseTotal
    },
    residual: {
      status: residualStatus,
      completed: residualCompletedCaseCount,
      total: residualCaseTotal
    }
  } : null;
  const analysisStageProgress = analysisComplete
    ? { mode: 'determinate', done: episodeTotal, total: episodeTotal }
    : parallelAnalysis && ['ready', 'candidate_extraction'].includes(analysisPhase)
      ? episodeTotal > 0
        ? { mode: 'determinate', done: candidateCompletedEpisodes.length, total: episodeTotal }
        : { mode: 'none' }
      : parallelAnalysis && analysisPhase === 'coreference_resolution'
        && coreferenceCaseTotal !== null && coreferenceCaseTotal > 0
        && coreferenceCompletedCaseCount !== null
        ? {
            mode: 'determinate',
            done: coreferenceCompletedCaseCount,
            total: coreferenceCaseTotal
          }
        : parallelAnalysis && analysisPhase === 'residual_resolution'
          && residualCaseTotal !== null && residualCaseTotal > 0
          && residualCompletedCaseCount !== null
          ? {
              mode: 'determinate',
              done: residualCompletedCaseCount,
              total: residualCaseTotal
            }
        : parallelAnalysis && readingStatus === 'in_progress'
          ? { mode: 'indeterminate' }
          : episodeTotal > 0 && formalAnalysisDone !== null
            ? { mode: 'determinate', done: formalAnalysisDone, total: episodeTotal }
            : { mode: 'none' };
  const currentEpisode = Number.isInteger(reading?.currentEpisode) && reading.currentEpisode > 0
    ? reading.currentEpisode : null;
  const parallelAnalysisLabel = analysisPhase === 'candidate_extraction'
    ? `候选提取 ${candidateCompletedEpisodes.length}/${episodeTotal} 集`
    : analysisPhase === 'coreference_preparation' ? '身份召回与案件构建'
      : analysisPhase === 'coreference_resolution'
        ? coreferenceCaseTotal !== null && coreferenceCompletedCaseCount !== null
          ? `身份与视觉形态 ${coreferenceCompletedCaseCount}/${coreferenceCaseTotal} 案件`
          : '身份与视觉形态'
      : analysisPhase === 'residual_targeting' ? '残余目标生成'
          : analysisPhase === 'residual_resolution'
            ? residualCaseTotal !== null && residualCompletedCaseCount !== null
              ? `残余身份与视觉形态 ${residualCompletedCaseCount}/${residualCaseTotal} 案件`
              : '残余身份与视觉形态'
        : analysisPhase === 'finalizing' ? '正式资产合并与 ID 分配'
          : '并发剧本分析';
  const analysisTask = readingStatus !== 'in_progress' ? null
    : parallelAnalysis
      ? {
          taskId: 'analysis:parallel', label: parallelAnalysisLabel,
          scope: 'analysis', backend: 'codex-sdk',
          startedAt: safeTime(Date.parse(reading?.pipelineStartedAt || '')),
          progress: analysisStageProgress
        }
      : currentEpisode !== null
        ? {
            taskId: `episode:${currentEpisode}`, label: `第 ${currentEpisode} 集分析`,
            scope: 'analysis', backend: null,
            startedAt: safeTime(Date.parse(reading?.currentStartedAt || '')),
            progress: { mode: 'indeterminate' }
          }
        : null;
  return {
    analysisComplete,
    analysisDetail,
    analysisStageProgress,
    analysisTask,
    currentEpisode
  };
};
