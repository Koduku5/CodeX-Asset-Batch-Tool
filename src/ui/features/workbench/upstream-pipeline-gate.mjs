import {
  PIPELINE_ACTION_STAGE_IDS
} from '../../../shared/pipeline-stage-descriptors.mjs';

export const UPSTREAM_PIPELINE_STAGE_IDS = new Set(PIPELINE_ACTION_STAGE_IDS);

export const UPSTREAM_PIPELINE_ACTIONS = new Set([
  'environment-check',
  'split',
  'run-split-stage',
  'analyze-screenplay',
  'run-analysis-stage',
  'build-world-overview',
  'run-world-overview-stage',
  'complete-asset-visual-specs',
  'finalize-after-confirmation',
  'run-asset-visual-specs-stage',
  'validate-and-build-workbook',
  'build-scoped-workbook',
  'run-excel-stage',
  'run-full-pipeline',
]);

export const upstreamPipelineStageIsDisabled = (stage) => (
  UPSTREAM_PIPELINE_STAGE_IDS.has(String(stage?.id ?? ''))
);

export const upstreamPipelineActionIsDisabled = (action) => (
  UPSTREAM_PIPELINE_ACTIONS.has(String(action ?? ''))
);
