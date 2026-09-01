import { CANONICAL_PIPELINE_STAGE_IDS } from '../shared/pipeline-stage-descriptors.mjs';

const SUMMARY_PROGRESS_MODES = new Set(['none', 'indeterminate', 'determinate']);
const SUMMARY_PHASES = new Set([
  ...CANONICAL_PIPELINE_STAGE_IDS,
  'complete', 'waiting-generation'
]);
const SUMMARY_STATES = new Set(['active', 'complete', 'waiting', 'warning', 'idle']);
const SUMMARY_BATCH_MODES = new Set(['none', 'idle', 'active', 'complete', 'warning']);
const SUMMARY_BACKENDS = new Set(['none', 'builtin', 'api', 'multiple', 'unknown']);

export const emptyStatusSummary = () => ({
  observedAt: null,
  phase: null,
  state: null,
  currentTaskLabel: null,
  progress: { mode: 'none', done: null, total: null },
  assetTotal: null,
  batch: { mode: null, backend: null, completed: null, total: null, failed: null },
  warningCount: null
});

const enumOrNull = (value, allowed) => (
  typeof value === 'string' && allowed.has(value) ? value : null
);
const nonNegativeInteger = (value) => Number.isInteger(value) && value >= 0 ? value : null;
const safeObservedAt = (value) => (
  typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null
);
const safeSummaryLabel = (value) => typeof value === 'string' && value.trim()
  ? value.replace(/[\r\n\t]+/gu, ' ').trim().slice(0, 160)
  : null;

export const deriveStatusSummary = (snapshot) => {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    return emptyStatusSummary();
  }
  const phase = enumOrNull(snapshot.pipeline?.phase, SUMMARY_PHASES);
  const state = enumOrNull(snapshot.pipeline?.state, SUMMARY_STATES);
  const stageId = phase === 'complete' || phase === 'waiting-generation' ? 'generation' : phase;
  const stage = Array.isArray(snapshot.pipeline?.stages)
    ? snapshot.pipeline.stages.find((candidate) => candidate?.id === stageId)
    : null;
  const requestedMode = enumOrNull(stage?.progress?.mode, SUMMARY_PROGRESS_MODES) || 'none';
  const done = nonNegativeInteger(stage?.progress?.done);
  const total = nonNegativeInteger(stage?.progress?.total);
  const validDeterminate = requestedMode === 'determinate'
    && done !== null
    && total !== null
    && done <= total;
  const progress = validDeterminate
    ? { mode: 'determinate', done, total }
    : {
        mode: requestedMode === 'indeterminate' ? 'indeterminate' : 'none',
        done: null,
        total: null
      };
  const countsKnown = snapshot.batch?.counts?.known === true;
  const assetTotal = snapshot.assetCounts?.known === true
    && snapshot.assetCounts?.mode === 'formal'
    ? nonNegativeInteger(snapshot.assetCounts.total)
    : null;
  return {
    observedAt: safeObservedAt(snapshot.observedAt),
    phase,
    state,
    currentTaskLabel: safeSummaryLabel(snapshot.pipeline?.currentTask?.label),
    progress,
    assetTotal,
    batch: {
      mode: enumOrNull(snapshot.batch?.mode, SUMMARY_BATCH_MODES),
      backend: enumOrNull(snapshot.batch?.backend, SUMMARY_BACKENDS),
      completed: countsKnown ? nonNegativeInteger(snapshot.batch?.counts?.completed) : null,
      total: countsKnown ? nonNegativeInteger(snapshot.batch?.counts?.total) : null,
      failed: countsKnown ? nonNegativeInteger(snapshot.batch?.counts?.failed) : null
    },
    warningCount: Array.isArray(snapshot.warnings) ? snapshot.warnings.length : null
  };
};
