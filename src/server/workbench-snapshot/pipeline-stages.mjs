import { STAGE_ACTION_BY_ID } from '../pipeline-task/stage-actions.mjs';

const isObject = (value) => value && typeof value === 'object' && !Array.isArray(value);

export const deriveExternalAssetRoute = (storedRegistration, queue, cleanText) => {
  const registration = isObject(storedRegistration) ? storedRegistration : queue?.assetRegistration;
  const valid = isObject(registration)
    && registration.version === 1
    && registration.source === 'external-workbook'
    && cleanText(registration.filename, 180)
    && /^[a-f0-9]{64}$/iu.test(cleanText(registration.sha256, 64))
    && Number.isFinite(Date.parse(registration.registeredAt));
  return Object.freeze({
    registration: valid ? registration : null,
    pendingBuild: valid && queue?.registrationPendingBuild === true
  });
};

export const idleBatchForPendingExternalRegistration = () => ({
  scope: 'main', operation: 'generate', mode: 'idle', integrity: 'status-only',
  counts: { known: true, total: 0, completed: 0, active: 0, retryable: 0, failed: 0, pending: 0, finished: 0 },
  activeTask: null, backend: 'none', backendCounts: {}
});

export const externalRegistrationSummary = (registration, pendingConfiguration) => ({
  filename: registration.filename,
  registeredAt: registration.registeredAt,
  assetCount: Number.isInteger(registration.assetCount) ? registration.assetCount : null,
  pendingConfiguration
});

export const deriveSnapshotPipelinePhase = ({
  batchMode,
  externalRegistration,
  readingStatus,
  splitComplete,
  analysisComplete,
  overviewComplete,
  visualComplete,
  workbookReady
}) => batchMode === 'active' ? 'generation'
  : externalRegistration ? batchMode === 'complete' ? 'complete' : 'waiting-generation'
  : readingStatus === 'in_progress' ? 'analysis'
    : !splitComplete ? 'split'
      : !analysisComplete ? 'analysis'
        : !overviewComplete ? 'world-overview'
          : !visualComplete ? 'asset-visual-specs'
            : !workbookReady ? 'excel'
              : batchMode === 'complete' ? 'complete' : 'waiting-generation';

export const buildPipelineStages = ({
  splitState,
  analysisState,
  overviewState,
  visualState,
  excelState,
  generationState,
  episodeTotal,
  splitDone,
  analysisStageProgress,
  analysisDetail,
  currentEpisode,
  pageTotal,
  pageDone,
  visualTotal,
  visualCompleted,
  visualActive,
  overviewComplete,
  batch,
  externalRegistration
}) => {
  const standardStages = [
    { id: 'split', label: '剧本切分', state: splitState, progress: episodeTotal > 0 && splitDone !== null ? { mode: 'determinate', done: splitDone, total: episodeTotal } : { mode: 'none' } },
    {
      id: 'analysis', label: '分析与累计', state: analysisState,
      progress: analysisStageProgress, currentEpisode,
      ...(analysisDetail ? { analysisDetail } : {})
    },
    { id: 'world-overview', label: '世界观总览', state: overviewState, progress: pageTotal !== null && pageDone !== null ? { mode: 'determinate', done: Math.min(pageDone, pageTotal), total: pageTotal } : { mode: overviewState === 'active' ? 'indeterminate' : 'none' } },
    { id: 'asset-visual-specs', label: '资产设定', state: visualState, progress: visualTotal !== null && visualCompleted !== null ? { mode: 'determinate', done: Math.min(visualCompleted, visualTotal), total: visualTotal } : { mode: visualActive ? 'indeterminate' : 'none' } },
    { id: 'excel', label: 'Excel 制表', state: excelState, progress: { mode: excelState === 'waiting' && overviewComplete ? 'indeterminate' : 'none' } },
    { id: 'generation', label: '资产出图', state: generationState, progress: batch.counts.known && batch.counts.total > 0 ? { mode: 'determinate', done: batch.counts.finished, total: batch.counts.total, integrity: 'status-only' } : { mode: batch.mode === 'active' ? 'indeterminate' : 'none' } }
  ].map((stage) => STAGE_ACTION_BY_ID[stage.id]
    ? { ...stage, action: STAGE_ACTION_BY_ID[stage.id] }
    : { ...stage, interaction: 'configure-generation' });

  return externalRegistration
    ? standardStages.map((stage, index) => {
        if (index < 4 && stage.state !== 'complete') return { ...stage, state: 'skipped', progress: { mode: 'none' } };
        if (stage.id === 'excel') return { ...stage, state: 'registered', progress: { mode: 'none' } };
        return stage;
      })
    : standardStages;
};
