import {
  classifyTransientPipelineLockOwner, readPipelineLock
} from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import { readMergeBlocks } from '../screenplay-pipeline/first-merge-block-state.mjs';
import { callLeasePath } from '../screenplay-pipeline/run-control-admission.mjs';
import { readState } from '../screenplay-pipeline/run-control-state.mjs';
import { deriveExecutionProjection } from './execution-projection.mjs';

const STAGES = Object.freeze({
  episode: 'analysis', merge: 'analysis', review: 'analysis', world: 'world-overview',
  production_notes_stage: 'asset-visual-specs', production_note: 'asset-visual-specs',
  importance: 'asset-visual-specs', excel: 'excel'
});
const LABELS = Object.freeze({
  analysis: '资产提取与消解', 'world-overview': '世界观总览',
  'asset-visual-specs': '制作说明', excel: '资产表发布'
});
const stoppedExecution = (resumable = false, stageId = null) => ({
  liveness: 'stopped', resumable, owner: null, stageId, taskId: null, startedAt: null
});
const unknownProjection = (base) => ({
  ...base, executionActive: false, executionKnown: false,
  execution: { ...stoppedExecution(), liveness: 'unknown' },
  control: { canStart: false, canPause: false, nextAction: null,
    intent: 'none', reason: 'execution-unknown' }
});

export const deriveScreenplayExecutionProjection = async (projectRoot, document, inputs) => {
  const base = deriveExecutionProjection(inputs);
  if (document?.phase !== 'frozen' || base.executionActive || !base.executionKnown) return base;
  try {
    const blocks = await readMergeBlocks(projectRoot, document);
    if (blocks === null) return base;
    const run = await readState(projectRoot, document, blocks);
    if (run === null) return unknownProjection(base);
    if (['cancelled', 'completed'].includes(run.lifecycle)) {
      return { ...base, execution: stoppedExecution() };
    }
    const observed = await Promise.all(run.activeCalls.map(async (call) => {
      const lease = await readPipelineLock(callLeasePath(projectRoot, call.admissionId));
      if (lease === null) return { state: 'missing' };
      if (lease.token !== call.leaseToken || lease.kind !== `screenplay_${call.kind}_admission`
        || lease.key !== call.key || lease.operationId !== call.operationId
        || lease.runId !== call.runFence.runId || lease.executionId !== call.runFence.executionId
        || lease.fenceEpoch !== call.runFence.fenceEpoch) return { state: 'unknown' };
      return { state: await classifyTransientPipelineLockOwner(lease), call, lease };
    }));
    const live = observed.filter(({ state }) => state === 'alive')
      .sort((left, right) => Date.parse(left.lease.createdAt) - Date.parse(right.lease.createdAt));
    if (live.length === 0) {
      if (observed.some(({ state }) => state === 'unknown')) return unknownProjection(base);
      const resumable = Object.values(STAGES).includes(base.phase);
      return { ...base, execution: stoppedExecution(resumable, resumable ? base.phase : null) };
    }
    const { call, lease } = live[0];
    const stageId = STAGES[call.kind];
    const startedAt = Number.isFinite(Date.parse(lease.createdAt)) ? lease.createdAt : null;
    const taskId = `screenplay:${call.kind}:${call.key}`;
    return {
      ...base, phase: stageId, executionActive: true, executionKnown: true,
      execution: { liveness: 'live', resumable: false, owner: 'server-operation',
        stageId, taskId, startedAt },
      currentTask: { taskId, label: LABELS[stageId], scope: stageId, startedAt,
        assetId: null, assetName: null, sheetName: null, backend: 'codex-sdk',
        progress: { mode: 'indeterminate' } },
      control: { canStart: false, canPause: false, nextAction: null,
        intent: 'none', reason: 'execution-active' }
    };
  } catch {
    return unknownProjection(base);
  }
};

export const projectExecutionStages = (stages, execution) => stages.map((stage) => (
  execution.liveness === 'live' && stage.id === execution.stageId
    ? { ...stage, state: 'active' } : stage
));
