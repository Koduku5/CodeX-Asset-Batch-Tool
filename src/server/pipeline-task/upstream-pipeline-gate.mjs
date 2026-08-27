import { PipelineTaskRunnerError } from './contracts.mjs';

export const UPSTREAM_PIPELINE_DISABLED_CODE = 'UPSTREAM_PIPELINE_DISABLED';
export const UPSTREAM_PIPELINE_DISABLED_MESSAGE =
  '1.3.0 正式版暂未开放前置流水线；请使用外部资产表注册';
export const LEGACY_CLASSIFICATION_DISABLED_CODE = 'LEGACY_CLASSIFICATION_DISABLED';
export const LEGACY_CLASSIFICATION_DISABLED_MESSAGE =
  '提示词分支分类只允许由专用 App Server 调度，旧流水线入口已禁用';

export const UPSTREAM_PIPELINE_ACTIONS = Object.freeze([
  'environment-check',
  'split',
  'analyze-screenplay',
  'build-world-overview',
  'complete-asset-visual-specs',
  'finalize-after-confirmation',
  'validate-and-build-workbook',
  'run-split-stage',
  'run-analysis-stage',
  'run-world-overview-stage',
  'run-asset-visual-specs-stage',
  'run-excel-stage',
  'build-scoped-workbook',
  'run-full-pipeline'
]);
const upstreamPipelineActionSet = new Set(UPSTREAM_PIPELINE_ACTIONS);
export const FORMAL_DOWNSTREAM_PIPELINE_ACTIONS = Object.freeze([
  'build-builtin-queue'
]);
const formalDownstreamPipelineActionSet = new Set(FORMAL_DOWNSTREAM_PIPELINE_ACTIONS);

export const isUpstreamPipelineAction = (action) => upstreamPipelineActionSet.has(action);

export function assertUpstreamPipelineActionEnabled(
  action,
  ErrorType = PipelineTaskRunnerError
) {
  if (action === 'classify-prompt-branches') {
    throw new ErrorType(
      LEGACY_CLASSIFICATION_DISABLED_CODE,
      LEGACY_CLASSIFICATION_DISABLED_MESSAGE,
      { status: 409 }
    );
  }
  if (formalDownstreamPipelineActionSet.has(action)) return action;
  if (isUpstreamPipelineAction(action)) throw upstreamPipelineDisabledError(ErrorType);
  throw new ErrorType('ACTION_NOT_ALLOWED', '不允许执行该项目操作', { status: 400 });
}

export function upstreamPipelineDisabledError(ErrorType = PipelineTaskRunnerError) {
  return new ErrorType(
    UPSTREAM_PIPELINE_DISABLED_CODE,
    UPSTREAM_PIPELINE_DISABLED_MESSAGE,
    { status: 409 }
  );
}
