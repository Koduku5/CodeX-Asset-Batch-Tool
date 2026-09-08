const descriptor = ({
  id,
  label,
  action = null,
  interaction = null,
  taskActions = [],
  prerequisiteIds = [],
  externalRegistrationState = null
}) => Object.freeze({
  id,
  label,
  action,
  interaction,
  taskActions: Object.freeze([...taskActions]),
  prerequisiteIds: Object.freeze([...prerequisiteIds]),
  externalRegistrationState
});

export const PIPELINE_STAGE_DESCRIPTORS = Object.freeze([
  descriptor({
    id: 'split',
    label: '剧本切分',
    action: 'run-split-stage',
    taskActions: ['environment-check', 'split', 'build-scoped-workbook', 'run-full-pipeline'],
    externalRegistrationState: 'skipped'
  }),
  descriptor({
    id: 'analysis',
    label: '资产提取与消解',
    action: 'run-analysis-stage',
    taskActions: ['analyze-screenplay'],
    prerequisiteIds: ['split'],
    externalRegistrationState: 'skipped'
  }),
  descriptor({
    id: 'world-overview',
    label: '世界观总览',
    action: 'run-world-overview-stage',
    taskActions: ['build-world-overview'],
    prerequisiteIds: ['split', 'analysis'],
    externalRegistrationState: 'skipped'
  }),
  descriptor({
    id: 'asset-visual-specs',
    label: '制作说明',
    action: 'run-asset-visual-specs-stage',
    taskActions: ['complete-asset-visual-specs', 'finalize-after-confirmation'],
    prerequisiteIds: ['split', 'analysis', 'world-overview'],
    externalRegistrationState: 'skipped'
  }),
  descriptor({
    id: 'excel',
    label: '核验',
    interaction: 'review-production',
    action: 'run-excel-stage',
    taskActions: ['validate-and-build-workbook'],
    prerequisiteIds: ['split', 'analysis', 'world-overview', 'asset-visual-specs'],
    externalRegistrationState: 'waiting'
  }),
  descriptor({
    id: 'generation',
    label: '资产出图',
    interaction: 'configure-generation',
    taskActions: ['build-builtin-queue', 'claim-next-builtin-image', 'classify-prompt-branches']
  })
]);

export const PIPELINE_STAGE_DESCRIPTOR_BY_ID = Object.freeze(Object.fromEntries(
  PIPELINE_STAGE_DESCRIPTORS.map((entry) => [entry.id, entry])
));

export const CANONICAL_PIPELINE_STAGE_IDS = Object.freeze(
  PIPELINE_STAGE_DESCRIPTORS.map(({ id }) => id)
);

export const PIPELINE_ACTION_STAGE_IDS = Object.freeze(
  PIPELINE_STAGE_DESCRIPTORS.filter(({ action }) => action !== null).map(({ id }) => id)
);

export const PIPELINE_STAGE_ACTION_BY_ID = Object.freeze(Object.fromEntries(
  PIPELINE_STAGE_DESCRIPTORS
    .filter(({ action }) => action !== null)
    .map(({ id, action }) => [id, action])
));

export const PIPELINE_STAGE_ID_BY_ACTION = Object.freeze(Object.fromEntries(
  Object.entries(PIPELINE_STAGE_ACTION_BY_ID).map(([stageId, action]) => [action, stageId])
));

export const PIPELINE_STAGE_ID_BY_TASK_ACTION = Object.freeze(Object.fromEntries(
  PIPELINE_STAGE_DESCRIPTORS.flatMap(({ id, action, taskActions }) => [
    ...(action === null ? [] : [[action, id]]),
    ...taskActions.map((taskAction) => [taskAction, id])
  ])
));

export const PIPELINE_STAGE_INTERACTION_BY_ID = Object.freeze(Object.fromEntries(
  PIPELINE_STAGE_DESCRIPTORS
    .filter(({ interaction }) => interaction !== null)
    .map(({ id, interaction }) => [id, interaction])
));

export const pipelineStagePrerequisiteIds = (stageId) => (
  PIPELINE_STAGE_DESCRIPTOR_BY_ID[stageId]?.prerequisiteIds ?? Object.freeze([])
);
