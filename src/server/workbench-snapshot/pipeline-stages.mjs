import {
  PIPELINE_STAGE_DESCRIPTORS
} from '../../shared/pipeline-stage-descriptors.mjs';

const isObject = (value) => value && typeof value === 'object' && !Array.isArray(value);

export const deriveExternalAssetRoute = (storedRegistration, queue, cleanText) => {
  const stored = isObject(storedRegistration) ? storedRegistration : null;
  const registration = stored ?? queue?.assetRegistration;
  const valid = isObject(registration)
    && registration.version === 1
    && registration.source === 'external-workbook'
    && cleanText(registration.filename, 180)
    && /^[a-f0-9]{64}$/iu.test(cleanText(registration.sha256, 64))
    && Number.isFinite(Date.parse(registration.registeredAt));
  const queueBuiltAt = Date.parse(queue?.builtAt ?? '');
  const registrationTime = Date.parse(registration?.registeredAt ?? '');
  const queueUsesBoundAssets = isObject(queue)
    && Array.isArray(queue.items)
    && (
      /^formal:[a-f0-9]{64}$/iu.test(queue.eligibilityFingerprint ?? '')
      || (
        /^asset-table:[a-f0-9]{64}$/iu.test(queue.eligibilityFingerprint ?? '')
        && queue.assetTableSource?.source === 'selected-asset-workbook'
        && queue.eligibilityFingerprint === `asset-table:${queue.assetTableSource.sha256}`
      )
    )
    && Number.isFinite(queueBuiltAt)
    && Number.isFinite(registrationTime)
    && queueBuiltAt > registrationTime;
  return Object.freeze({
    registration: valid ? registration : null,
    pendingBuild: valid && (
      queue?.registrationPendingBuild === true
      || (stored !== null && !queueUsesBoundAssets)
    )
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
  const stateByStageId = {
    split: {
      state: splitState,
      progress: episodeTotal > 0 && splitDone !== null
        ? { mode: 'determinate', done: splitDone, total: episodeTotal }
        : { mode: 'none' }
    },
    analysis: {
      state: analysisState,
      progress: analysisStageProgress,
      currentEpisode,
      ...(analysisDetail ? { analysisDetail } : {})
    },
    'world-overview': {
      state: overviewState,
      progress: pageTotal !== null && pageDone !== null
        ? { mode: 'determinate', done: Math.min(pageDone, pageTotal), total: pageTotal }
        : { mode: overviewState === 'active' ? 'indeterminate' : 'none' }
    },
    'asset-visual-specs': {
      state: visualState,
      progress: visualTotal !== null && visualCompleted !== null
        ? { mode: 'determinate', done: Math.min(visualCompleted, visualTotal), total: visualTotal }
        : { mode: visualActive ? 'indeterminate' : 'none' }
    },
    excel: {
      state: excelState,
      progress: { mode: excelState === 'waiting' && overviewComplete ? 'indeterminate' : 'none' }
    },
    generation: {
      state: generationState,
      progress: batch.counts.known && batch.counts.total > 0
        ? {
            mode: 'determinate', done: batch.counts.finished, total: batch.counts.total,
            integrity: 'status-only'
          }
        : { mode: batch.mode === 'active' ? 'indeterminate' : 'none' }
    }
  };
  const standardStages = PIPELINE_STAGE_DESCRIPTORS.map(({
    id, label, action, interaction
  }) => ({
    id,
    label,
    ...stateByStageId[id],
    ...(action === null ? {} : { action }),
    ...(interaction === null ? {} : { interaction })
  }));

  return externalRegistration
    ? standardStages.map((stage) => {
        const externalState = PIPELINE_STAGE_DESCRIPTORS
          .find(({ id }) => id === stage.id)?.externalRegistrationState;
        return externalState === null
          ? stage
          : { ...stage, state: externalState, progress: { mode: 'none' } };
      })
    : standardStages;
};
