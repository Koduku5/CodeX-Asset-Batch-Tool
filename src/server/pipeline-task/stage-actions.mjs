import {
  PIPELINE_STAGE_ACTION_BY_ID,
  PIPELINE_STAGE_ID_BY_ACTION,
  pipelineStagePrerequisiteIds
} from '../../shared/pipeline-stage-descriptors.mjs';

export const STAGE_ACTION_BY_ID = PIPELINE_STAGE_ACTION_BY_ID;

export const STAGE_ID_BY_ACTION = PIPELINE_STAGE_ID_BY_ACTION;

export const STAGE_TASK_ACTIONS = Object.freeze(Object.keys(STAGE_ID_BY_ACTION));

const decision = (canStart, code = null, message = null) => Object.freeze({
  canStart,
  code,
  message
});

const stageState = (snapshot, stageId) => snapshot?.pipeline?.stages
  ?.find((stage) => stage?.id === stageId)?.state ?? null;

/**
 * Decides whether a card-triggered single stage may run from a server snapshot.
 * The UI must not infer pipeline ordering from card labels or local state.
 */
export const deriveStageTaskDecision = ({ action, snapshot }) => {
  const targetStageId = STAGE_ID_BY_ACTION[action];
  if (!targetStageId) return decision(false, 'INVALID_STAGE_ACTION', '无效的阶段动作');
  if (!snapshot?.pipeline || !Array.isArray(snapshot.pipeline.stages)) {
    return decision(false, 'PIPELINE_STATE_UNAVAILABLE', '当前流水线状态不可用，请刷新后重试');
  }

  const targetState = stageState(snapshot, targetStageId);
  if (targetState === 'complete') {
    return decision(false, 'PIPELINE_STAGE_COMPLETE', '当前流程已完成');
  }
  for (const prerequisite of pipelineStagePrerequisiteIds(targetStageId)) {
    if (stageState(snapshot, prerequisite) !== 'complete') {
      return decision(false, 'PIPELINE_STAGE_PREREQUISITE', '请先完成流水线前一步步骤');
    }
  }

  if (targetStageId === 'split') {
    if (snapshot.screenplay?.known !== true || !Number.isInteger(snapshot.screenplay?.count) || snapshot.screenplay.count < 1) {
      return decision(false, 'SCREENPLAY_REQUIRED', '请先导入至少一份剧本');
    }
  }
  if (targetStageId === 'asset-visual-specs') {
    if (snapshot.pending?.known !== true || !Number.isInteger(snapshot.pending?.count) || snapshot.pending.count < 0) {
      return decision(false, 'PIPELINE_STATE_UNAVAILABLE', '待确认资产状态不可用，请刷新后重试');
    }
    if (snapshot.pending.count > 0) {
      return decision(false, 'PENDING_ASSET_CONFIRMATIONS', '请先确认全部待确认资产并刷新累计记录');
    }
  }
  return decision(true);
};
