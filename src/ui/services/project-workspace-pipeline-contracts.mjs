import {
  exactKeys,
  fail,
  nonNegativeInteger,
  nullableText,
  nullableTimestamp,
  shortText,
} from './project-workspace-contract-primitives.mjs';

const EXECUTION_LIVENESS = new Set(['live', 'stopped', 'unknown']);
const EXECUTION_OWNERS = new Set(['pipeline', 'builtin-imagegen', 'server-operation', 'unknown']);
export const PIPELINE_PHASES = new Set(['split', 'analysis', 'world-overview', 'asset-visual-specs', 'excel', 'generation', 'waiting-generation', 'complete']);
export const PIPELINE_STATES = new Set(['active', 'complete', 'waiting', 'warning']);
export const PIPELINE_STAGE_STATES = new Set([
  'idle', 'active', 'complete', 'waiting', 'warning', 'skipped', 'registered'
]);
export const CANONICAL_PIPELINE_STAGE_IDS = Object.freeze(['split', 'analysis', 'world-overview', 'asset-visual-specs', 'excel', 'generation']);
export const PIPELINE_STAGE_IDS = new Set(CANONICAL_PIPELINE_STAGE_IDS);
export const PIPELINE_STAGE_ACTION_BY_ID = Object.freeze({
  split: 'run-split-stage',
  analysis: 'run-analysis-stage',
  'world-overview': 'run-world-overview-stage',
  'asset-visual-specs': 'run-asset-visual-specs-stage',
  excel: 'run-excel-stage'
});
export const PIPELINE_STAGE_INTERACTION_BY_ID = Object.freeze({
  generation: 'configure-generation'
});

const RESIDUAL_PROGRESS_STATES = new Set([
  'not_started', 'preparing', 'in_progress', 'ready', 'complete'
]);

export const validateResidualAnalysisProgress = (value, label) => {
  exactKeys(value, ['status', 'completed', 'total'], [], label);
  const status = shortText(value.status, `${label}.status`, { max: 40 });
  if (!RESIDUAL_PROGRESS_STATES.has(status)) {
    fail('INVALID_RESPONSE', `${label}.status 无效`);
  }
  const completed = nonNegativeInteger(value.completed, `${label}.completed`, { nullable: true });
  const total = nonNegativeInteger(value.total, `${label}.total`, { nullable: true });
  if ((completed === null) !== (total === null)
    || (completed !== null && total !== null && completed > total)) {
    fail('INVALID_RESPONSE', `${label}.completed/total 无效`);
  }
  if (completed !== null && total !== null
    && ((['not_started', 'preparing'].includes(status) && (completed !== 0 || total !== 0))
      || (status === 'in_progress' && completed >= total)
      || (['ready', 'complete'].includes(status) && completed !== total))) {
    fail('INVALID_RESPONSE', `${label} 状态与进度不一致`);
  }
  return { status, completed, total };
};
const CONTINUATION_ACTIONS = new Set(['run-full-pipeline', 'finalize-after-confirmation', 'validate-and-build-workbook']);
const CONTINUATION_INTENTS = new Set(['start', 'resume', 'none']);
const CONTINUATION_REASONS = new Set([
  'ready', 'execution-active', 'execution-unknown', 'pending-assets', 'screenplay-required',
  'generation-ready', 'pipeline-complete', 'state-unavailable'
]);

export const validatePipelineExecution = (value) => {
  exactKeys(value, ['liveness', 'resumable', 'owner', 'stageId', 'taskId', 'startedAt'], [], 'snapshot.pipeline.execution');
  if (!EXECUTION_LIVENESS.has(value.liveness) || typeof value.resumable !== 'boolean') {
    fail('INVALID_RESPONSE', 'snapshot.pipeline.execution 状态无效');
  }
  const owner = nullableText(value.owner, 'snapshot.pipeline.execution.owner', 32);
  const stageId = nullableText(value.stageId, 'snapshot.pipeline.execution.stageId', 48);
  const taskId = nullableText(value.taskId, 'snapshot.pipeline.execution.taskId', 128);
  const startedAt = nullableTimestamp(value.startedAt, 'snapshot.pipeline.execution.startedAt');
  if (owner !== null && !EXECUTION_OWNERS.has(owner)) fail('INVALID_RESPONSE', 'snapshot.pipeline.execution.owner 无效');
  if (stageId !== null && !PIPELINE_STAGE_IDS.has(stageId)) fail('INVALID_RESPONSE', 'snapshot.pipeline.execution.stageId 无效');
  if (value.liveness === 'live' && (owner === null || value.resumable)) {
    fail('INVALID_RESPONSE', '存活执行必须声明 owner 且不可标记为可恢复');
  }
  if (value.liveness === 'live' && owner !== 'server-operation' && stageId === null) {
    fail('INVALID_RESPONSE', '流水线与出图执行必须声明 stageId');
  }
  if (value.liveness !== 'live' && (owner !== null || taskId !== null || startedAt !== null)) {
    fail('INVALID_RESPONSE', '非存活执行不得携带活动身份');
  }
  if (value.resumable && value.liveness !== 'stopped') fail('INVALID_RESPONSE', '仅停止的执行可以恢复');
  if (value.liveness === 'stopped' && (value.resumable !== (stageId !== null))) {
    fail('INVALID_RESPONSE', '停止执行的 stageId 必须与 resumable 一致');
  }
  if (value.liveness === 'unknown' && (value.resumable || stageId !== null)) {
    fail('INVALID_RESPONSE', '未知执行不得携带恢复阶段');
  }
  return { liveness: value.liveness, resumable: value.resumable, owner, stageId, taskId, startedAt };
};

export const validatePipelineControl = (value, execution) => {
  exactKeys(value, ['canStart', 'canPause', 'nextAction', 'intent', 'reason'], [], 'snapshot.pipeline.control');
  if (typeof value.canStart !== 'boolean' || typeof value.canPause !== 'boolean') {
    fail('INVALID_RESPONSE', 'snapshot.pipeline.control 权限无效');
  }
  const nextAction = nullableText(value.nextAction, 'snapshot.pipeline.control.nextAction', 64);
  if (nextAction !== null && !CONTINUATION_ACTIONS.has(nextAction)) fail('INVALID_RESPONSE', 'snapshot.pipeline.control.nextAction 无效');
  if (!CONTINUATION_INTENTS.has(value.intent) || !CONTINUATION_REASONS.has(value.reason)) {
    fail('INVALID_RESPONSE', 'snapshot.pipeline.control 决策无效');
  }
  if (value.canStart !== Boolean(nextAction) || (value.canStart && execution.liveness !== 'stopped')) {
    fail('INVALID_RESPONSE', 'snapshot.pipeline.control 启动决策不一致');
  }
  if ((value.canStart && value.intent === 'none') || (!value.canStart && value.intent !== 'none')) {
    fail('INVALID_RESPONSE', 'snapshot.pipeline.control intent 与启动决策不一致');
  }
  if (value.canPause && !(execution.liveness === 'live' && execution.owner === 'pipeline' && execution.taskId)) {
    fail('INVALID_RESPONSE', 'snapshot.pipeline.control 暂停决策不一致');
  }
  return { canStart: value.canStart, canPause: value.canPause, nextAction, intent: value.intent, reason: value.reason };
};

const expectedPipelineControl = ({ phase, execution, pending, screenplay }) => {
  const canPause = execution.liveness === 'live'
    && execution.owner === 'pipeline'
    && Boolean(execution.taskId);
  if (execution.liveness === 'unknown') {
    return { canStart: false, canPause: false, nextAction: null, intent: 'none', reason: 'execution-unknown' };
  }
  if (execution.liveness === 'live') {
    return { canStart: false, canPause, nextAction: null, intent: 'none', reason: 'execution-active' };
  }
  if (phase === 'split') {
    return screenplay.known && Number.isInteger(screenplay.count) && screenplay.count > 0
      ? { canStart: true, canPause: false, nextAction: 'run-full-pipeline', intent: 'start', reason: 'ready' }
      : { canStart: false, canPause: false, nextAction: null, intent: 'none', reason: 'screenplay-required' };
  }
  if (phase === 'analysis' || phase === 'world-overview') {
    return { canStart: true, canPause: false, nextAction: 'run-full-pipeline', intent: 'resume', reason: 'ready' };
  }
  if (phase === 'asset-visual-specs') {
    if (!pending.known) {
      return { canStart: false, canPause: false, nextAction: null, intent: 'none', reason: 'state-unavailable' };
    }
    return pending.count > 0
      ? { canStart: false, canPause: false, nextAction: null, intent: 'none', reason: 'pending-assets' }
      : { canStart: true, canPause: false, nextAction: 'finalize-after-confirmation', intent: 'resume', reason: 'ready' };
  }
  if (phase === 'excel') {
    return { canStart: true, canPause: false, nextAction: 'validate-and-build-workbook', intent: 'resume', reason: 'ready' };
  }
  if (phase === 'waiting-generation') {
    return { canStart: false, canPause: false, nextAction: null, intent: 'none', reason: 'generation-ready' };
  }
  if (phase === 'complete') {
    return { canStart: false, canPause: false, nextAction: null, intent: 'none', reason: 'pipeline-complete' };
  }
  return { canStart: false, canPause: false, nextAction: null, intent: 'none', reason: 'execution-active' };
};

export const validatePipelineSemantics = ({ phase, state, execution, control, pending, screenplay, batch }) => {
  const phaseStageId = phase === 'waiting-generation' || phase === 'complete' ? 'generation' : phase;
  if (execution.resumable && execution.stageId !== phaseStageId) {
    fail('INVALID_RESPONSE', 'snapshot.pipeline.execution.stageId 与 phase 不一致');
  }
  const expectedState = execution.liveness === 'unknown'
    ? 'warning'
    : execution.liveness === 'live'
      ? 'active'
      : phase === 'complete'
        ? 'complete'
        : batch.mode === 'warning' ? 'warning' : 'waiting';
  if (state !== expectedState) fail('INVALID_RESPONSE', 'snapshot.pipeline.state 与 execution 不一致');

  const expectedControl = expectedPipelineControl({ phase, execution, pending, screenplay });
  if (Object.keys(expectedControl).some((key) => control[key] !== expectedControl[key])) {
    fail('INVALID_RESPONSE', 'snapshot.pipeline.control 与 phase/execution 不一致');
  }
};
