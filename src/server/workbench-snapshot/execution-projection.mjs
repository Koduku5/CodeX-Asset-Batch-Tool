import { derivePipelineContinuation } from '../pipeline-task/continuation.mjs';
import { deriveSnapshotPipelinePhase } from './pipeline-stages.mjs';

const EXECUTION_STAGE_IDS = new Set([
  'split', 'analysis', 'world-overview', 'asset-visual-specs', 'excel', 'generation'
]);
const cleanText = (value, maxLength = 160) => typeof value === 'string'
  ? value.replace(/[\r\n\t]+/g, ' ').trim().slice(0, maxLength) : '';
export const safeTime = (value) => Number.isFinite(value) && value > 0 ? new Date(value).toISOString() : null;

export const taskFromExecutionLease = (execution) => execution ? {
  taskId: execution.taskId || `execution:${execution.owner}:${execution.phase}`,
  label: execution.label,
  assetId: null,
  assetName: null,
  sheetName: null,
  backend: execution.owner === 'builtin-imagegen' ? 'builtin' : null,
  startedAt: execution.startedAt,
  progress: { mode: 'indeterminate' }
} : null;

export const deriveExecutionProjection = ({
  analysisTask,
  batch,
  currentWorkbookReady,
  executionLease,
  executionLeaseState,
  executionLeaseValidated,
  executionLockSource,
  externalAssetRegistration,
  pendingSummary,
  pipelinePhaseInputs,
  readingStatus,
  screenplay,
  visualActive,
  visualSpecs
}) => {
  const visualCurrent = visualSpecs?.current && typeof visualSpecs.current === 'object'
    && !Array.isArray(visualSpecs.current) ? visualSpecs.current : null;
  const visualAssetId = cleanText(visualCurrent?.assetId, 64);
  const visualCategoryLabel = cleanText(visualCurrent?.categoryLabel, 32);
  const visualTask = visualActive && visualAssetId ? {
    taskId: `visual:${visualAssetId}`,
    label: `${visualCategoryLabel || '资产'} ${visualAssetId}`,
    scope: 'asset-visual-specs',
    backend: 'codex-sdk',
    startedAt: safeTime(Date.parse(visualCurrent?.startedAt || '')),
    progress: { mode: 'indeterminate' },
    assetId: visualAssetId,
    assetName: cleanText(visualCurrent?.assetName, 128) || null,
    sheetName: visualCategoryLabel || null
  } : null;
  const phase = deriveSnapshotPipelinePhase({
    batchMode: batch.mode,
    externalRegistration: externalAssetRegistration,
    readingStatus,
    ...pipelinePhaseInputs,
    workbookReady: currentWorkbookReady
  });
  const liveExecutionLease = executionLeaseState === 'active' ? executionLease : null;
  const executionKnown = executionLockSource.state === 'missing'
    || (executionLockSource.state === 'present' && executionLeaseValidated);
  const executionActive = executionKnown && Boolean(liveExecutionLease);
  const resumable = executionKnown && !executionActive && (
    readingStatus === 'in_progress' || visualActive || pipelinePhaseInputs.overviewState === 'active'
  );
  const executionStageId = executionActive
    ? EXECUTION_STAGE_IDS.has(liveExecutionLease.phase) ? liveExecutionLease.phase : null
    : resumable && EXECUTION_STAGE_IDS.has(phase) ? phase : null;
  const execution = {
    liveness: executionKnown ? executionActive ? 'live' : 'stopped' : 'unknown',
    resumable,
    owner: liveExecutionLease?.owner ?? (executionActive ? 'unknown' : null),
    stageId: executionKnown ? executionStageId : null,
    taskId: liveExecutionLease?.taskId ?? null,
    startedAt: liveExecutionLease?.startedAt ?? (executionActive
      ? batch.activeTask?.startedAt ?? visualTask?.startedAt ?? analysisTask?.startedAt ?? null
      : null)
  };
  const observedTask = batch.activeTask
    ? { ...batch.activeTask, scope: batch.scope }
    : visualTask ?? analysisTask;
  const currentTask = liveExecutionLease
    ? observedTask
      ? { ...observedTask, taskId: liveExecutionLease.taskId
          || `execution:${liveExecutionLease.owner}:${liveExecutionLease.phase}`,
          startedAt: liveExecutionLease.startedAt }
      : { ...taskFromExecutionLease(liveExecutionLease),
          scope: executionStageId ?? (liveExecutionLease.owner === 'server-operation' ? 'operation' : null) }
    : observedTask;
  const control = derivePipelineContinuation({
    phase,
    executionActive,
    executionKnown,
    canPause: liveExecutionLease?.owner === 'pipeline' && Boolean(liveExecutionLease.taskId),
    pendingKnown: pendingSummary.known,
    pendingCount: pendingSummary.count,
    screenplayKnown: screenplay.known,
    screenplayCount: screenplay.count
  });
  return { control, currentTask, execution, executionActive, executionKnown, phase };
};
