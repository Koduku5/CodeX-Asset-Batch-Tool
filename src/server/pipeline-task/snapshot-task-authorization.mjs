import { derivePipelineContinuation, isCanonicalPipelinePhase } from './continuation.mjs';
import { PipelineTaskRunnerError } from './contracts.mjs';
import { deriveStageTaskDecision, STAGE_TASK_ACTIONS } from './stage-actions.mjs';
import { WORKBENCH_SNAPSHOT_SCHEMA_VERSION } from '../workbench-snapshot.mjs';

const CONTINUATION_ACTIONS = new Set([
  'run-full-pipeline',
  'finalize-after-confirmation',
  'validate-and-build-workbook'
]);
const STAGE_ACTION_SET = new Set(STAGE_TASK_ACTIONS);
const SNAPSHOT_PLANNED_ACTIONS = new Set([
  ...CONTINUATION_ACTIONS,
  ...STAGE_TASK_ACTIONS,
  'build-scoped-workbook'
]);

const ownedLeaseSnapshot = (snapshot, task) => {
  const pipeline = snapshot?.pipeline;
  const execution = pipeline?.execution;
  return snapshot?.schemaVersion === WORKBENCH_SNAPSHOT_SCHEMA_VERSION
    && pipeline?.state === 'active'
    && isCanonicalPipelinePhase(pipeline?.phase)
    && execution?.liveness === 'live'
    && execution?.resumable === false
    && execution?.owner === 'pipeline'
    && execution?.taskId === task.taskId
    && snapshot?.screenplay && typeof snapshot.screenplay.known === 'boolean'
    && snapshot?.pending && typeof snapshot.pending.known === 'boolean';
};

const continuationFromOwnedSnapshot = (snapshot) => derivePipelineContinuation({
  phase: snapshot.pipeline.phase,
  executionActive: false,
  executionKnown: true,
  canPause: false,
  pendingKnown: snapshot.pending.known,
  pendingCount: snapshot.pending.count,
  screenplayKnown: snapshot.screenplay.known,
  screenplayCount: snapshot.screenplay.count
});

export const requiresSnapshotTaskPlanning = (action) => SNAPSHOT_PLANNED_ACTIONS.has(action);

/** Applies the server-owned state machine after the task has acquired its lease. */
export const authorizeSnapshotPlannedTask = ({ task, snapshot }) => {
  if (!snapshot || !isCanonicalPipelinePhase(snapshot.pipeline?.phase)) {
    throw new PipelineTaskRunnerError(
      'PIPELINE_NOT_STARTABLE',
      '当前项目流水线阶段无效，禁止启动任务',
      { status: 409 }
    );
  }
  if (CONTINUATION_ACTIONS.has(task.action)) {
    if (!task.executionLease || !ownedLeaseSnapshot(snapshot, task)) {
      throw new PipelineTaskRunnerError(
        'PROJECT_EXECUTION_INVALID',
        '无法确认当前任务独占的项目执行租约，禁止启动流水线',
        { status: 409 }
      );
    }
    const continuation = continuationFromOwnedSnapshot(snapshot);
    if (!continuation.canStart || continuation.nextAction !== task.action) {
      throw new PipelineTaskRunnerError(
        'PIPELINE_NOT_STARTABLE',
        '当前项目状态不允许执行请求的流水线动作',
        { status: 409 }
      );
    }
  }
  if (STAGE_ACTION_SET.has(task.action)) {
    if (!task.executionLease || !ownedLeaseSnapshot(snapshot, task)) {
      throw new PipelineTaskRunnerError(
        'PROJECT_EXECUTION_INVALID',
        '无法确认当前任务独占的项目执行租约，禁止启动阶段任务',
        { status: 409 }
      );
    }
    const decision = deriveStageTaskDecision({ action: task.action, snapshot });
    if (!decision.canStart) {
      throw new PipelineTaskRunnerError(
        decision.code ?? 'PIPELINE_NOT_STARTABLE',
        decision.message ?? '当前项目状态不允许执行请求的阶段动作',
        { status: 409 }
      );
    }
  }
};
