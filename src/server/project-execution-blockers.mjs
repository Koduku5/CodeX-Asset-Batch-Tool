import { classifyTransientPipelineLockOwner } from '../../engine/scripts/lib/pipeline_runtime.mjs';

const ACTIVE_TRANSITIONS = new Set(['claim_pending', 'pause_pending']);
const RESUMABLE_PIPELINE_ACTIONS = new Set([
  'analyze-screenplay', 'build-scoped-workbook', 'run-full-pipeline'
]);
const API_BATCH_LOCKS = Object.freeze({
  generate: Object.freeze({ key: 'api_batch', operation: 'generate' }),
  directory_redraw: Object.freeze({ key: 'directory_redraw', operation: 'directory_redraw' })
});

const plainObject = (value) => value && typeof value === 'object' && !Array.isArray(value);
const validPipelineLock = (lock) => plainObject(lock)
  && lock.protocolVersion === 2
  && ['transient', 'durable'].includes(lock.leaseMode)
  && typeof lock.kind === 'string' && lock.kind.trim()
  && typeof lock.key === 'string' && lock.key.trim()
  && typeof lock.token === 'string' && lock.token.trim()
  && Number.isSafeInteger(lock.processId) && lock.processId > 0
  && typeof lock.host === 'string' && lock.host.trim()
  && Number.isFinite(Date.parse(lock.createdAt))
  && Number.isFinite(Date.parse(lock.updatedAt))
  && (lock.leaseMode !== 'transient' || Number.isFinite(Date.parse(lock.processStartTime)));

const progressBlocks = (progress) => progress !== null && (!plainObject(progress)
  || !plainObject(progress.items) || Object.values(progress.items).some((state) => (
  plainObject(state)
  && (state.status === 'generating' || ACTIVE_TRANSITIONS.has(state.transition))
)));

const galleryConcurrentProgressCompatible = (progress, request) => (
  request.owner === 'server-operation'
  && ['dispatch-gallery-imagegen', 'mutate-gallery'].includes(request.action)
  && progress !== null
  && plainObject(progress)
  && plainObject(progress.items)
  && Object.values(progress.items).every((state) => plainObject(state)
    && !Object.hasOwn(state, 'transition')
    && (state.status !== 'generating' || state.backend === 'builtin'))
);

const apiResumeProgressCompatible = (progress) => progress === null || (
  plainObject(progress)
  && plainObject(progress.items)
  && Object.values(progress.items).every((state) => plainObject(state)
    && !Object.hasOwn(state, 'transition')
    && (state.status !== 'generating' || state.backend === 'api'))
);

const apiResumeAllowed = (lock, progress, request) => {
  const expected = API_BATCH_LOCKS[request.apiBatchOperation];
  return Boolean(expected)
    && request.owner === 'server-operation'
    && request.action === `desktop-api-batch:${request.apiBatchOperation}`
    && validPipelineLock(lock)
    && lock.leaseMode === 'durable'
    && lock.kind === 'image_generation_batch'
    && lock.key === expected.key
    && lock.operation === expected.operation
    && apiResumeProgressCompatible(progress);
};

export const isDrainableScreenplayWorkbookLock = (lock) => (
  validPipelineLock(lock)
  && lock.leaseMode === 'transient'
  && lock.kind === 'workbook_build'
  && lock.key === 'current-formal'
);

const screenplayWorkbookDrainAllowed = (lock, request) => (
  request.owner === 'server-operation'
  && request.action === 'delete-project'
  && isDrainableScreenplayWorkbookLock(lock)
);

const lockBlocks = async (
  lock,
  {
    allowAnalysisResume = false,
    allowApiResume = false,
    allowGalleryImagegen = false,
    allowScreenplayWorkbookDrain = false
  } = {}
) => {
  if (!lock) return false;
  if (!validPipelineLock(lock)) return true;
  if (lock.leaseMode === 'transient') {
    const state = await classifyTransientPipelineLockOwner(lock);
    if (state === 'dead' || state === 'identity_mismatch') return false;
  }
  if (allowAnalysisResume && lock.kind === 'analysis_episode') return false;
  if (allowGalleryImagegen && lock.leaseMode === 'durable'
    && lock.kind === 'image_generation') return false;
  if (allowScreenplayWorkbookDrain) return false;
  return !(allowApiResume && lock.leaseMode === 'durable'
    && lock.kind === 'image_generation_batch');
};

export const isResumablePipelineAction = (action) => RESUMABLE_PIPELINE_ACTIONS.has(action);

export async function projectExecutionBlocked({
  mainLock,
  operationLock,
  progress,
  request,
  allowAnalysisResume = false,
  allowScreenplayWorkbookDrain = false
}) {
  const allowApiResume = apiResumeAllowed(mainLock, progress, request);
  const allowGalleryImagegen = galleryConcurrentProgressCompatible(progress, request);
  const screenplayWorkbookDrain = allowScreenplayWorkbookDrain
    && screenplayWorkbookDrainAllowed(mainLock, request);
  return (!allowApiResume && !allowGalleryImagegen && progressBlocks(progress))
    || await lockBlocks(mainLock, {
      allowAnalysisResume,
      allowApiResume,
      allowGalleryImagegen,
      allowScreenplayWorkbookDrain: screenplayWorkbookDrain
    })
    || await lockBlocks(operationLock);
}
