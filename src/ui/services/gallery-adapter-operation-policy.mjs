import { GALLERY_SAFE_DRAIN_MESSAGE } from '../../shared/gallery-batch-contract.mjs';

const SAFE_DRAIN_PHASES = new Set(['cancelling', 'cancelling_rebuild']);
const KNOWN_GENERATION_PHASES = new Set([
  'idle', 'waiting-safe-stop', 'preparing', 'classifying', 'queue-ready',
  'dispatching', 'generating', 'recovering',
  'recovering-output', 'running', 'pausing', 'paused', 'cancelling',
  'cancelling_rebuild', 'attention-required', 'completed',
  'completed_with_failures', 'completed_with_blocked', 'cancelled'
]);
const MUTATING_ACTIONS = new Set([
  'create_revision', 'create_prompt_redraw', 'create_derivation', 'import',
  'delete', 'rebind', 'unbind', 'set_current', 'restore', 'permanently_delete',
  'external_workbook_replace', 'project_delete', 'cancel',
  'recheck', 'discard_requeue', 'discard'
]);
const BATCH_CONTROL_ACTIONS = new Set(['cancel', 'recheck', 'discard_requeue', 'discard']);
const REFERENCE_SENSITIVE_ACTIONS = new Set([
  'create_revision', 'create_prompt_redraw', 'create_derivation',
  'delete', 'rebind', 'unbind', 'permanently_delete'
]);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const normalizeStringIndex = (value, maximum = 100_000) => {
  if (!Array.isArray(value) || value.length > maximum) {
    return { valid: false, values: Object.freeze([]) };
  }
  const values = new Set();
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length < 1 || entry.length > 2048
      || entry.includes('\0') || values.has(entry)) {
      return { valid: false, values: Object.freeze([]) };
    }
    values.add(entry);
  }
  return { valid: true, values: Object.freeze([...values].sort()) };
};
const nonNegativeInteger = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;

export const unavailableGalleryOperationPolicy = (projectId = null) => Object.freeze({
  version: 1,
  projectId,
  available: false,
  generation: Object.freeze({
    phase: 'unknown',
    known: false,
    projectIntegrityBlocked: false,
    secondsRemaining: null,
    pendingRebuild: false
  }),
  projectIntegrityBlocked: false,
  referenceIndexComplete: false,
  protectedImageIds: Object.freeze([]),
  protectedAssetKeys: Object.freeze([]),
  blockedImageIds: Object.freeze([]),
  blockedAssetKeys: Object.freeze([]),
  message: '暂时无法确认图库操作安全状态，请稍后重试。'
});

export const normalizeGalleryOperationPolicy = (value, expectedProjectId = null) => {
  const generation = isObject(value?.generation) ? value.generation : null;
  if (!isObject(value) || value.version !== 1 || typeof value.projectId !== 'string'
    || typeof value.available !== 'boolean' || generation === null
    || typeof generation.phase !== 'string'
    || typeof generation.projectIntegrityBlocked !== 'boolean'
    || typeof generation.pendingRebuild !== 'boolean'
    || !(generation.secondsRemaining === null
      || nonNegativeInteger(generation.secondsRemaining) !== null)
    || typeof value.projectIntegrityBlocked !== 'boolean'
    || typeof value.referenceIndexComplete !== 'boolean'
    || typeof value.message !== 'string'
    || (expectedProjectId !== null && value.projectId !== expectedProjectId)) {
    return unavailableGalleryOperationPolicy(expectedProjectId);
  }
  const phase = typeof generation.phase === 'string' && KNOWN_GENERATION_PHASES.has(generation.phase)
    ? generation.phase
    : 'unknown';
  const projectIntegrityBlocked = value.projectIntegrityBlocked === true
    || generation.projectIntegrityBlocked === true;
  const protectedImages = normalizeStringIndex(value.protectedImageIds);
  const protectedAssets = normalizeStringIndex(value.protectedAssetKeys);
  const blockedImages = normalizeStringIndex(value.blockedImageIds);
  const blockedAssets = normalizeStringIndex(value.blockedAssetKeys);
  const indexesValid = [protectedImages, protectedAssets, blockedImages, blockedAssets]
    .every((index) => index.valid);
  const referenceIndexComplete = indexesValid && value.referenceIndexComplete === true;
  return Object.freeze({
    version: 1,
    projectId: value.projectId,
    available: value.available !== false && phase !== 'unknown' && indexesValid,
    generation: Object.freeze({
      phase,
      known: phase !== 'unknown',
      projectIntegrityBlocked,
      secondsRemaining: nonNegativeInteger(generation.secondsRemaining),
      pendingRebuild: generation.pendingRebuild === true
    }),
    projectIntegrityBlocked,
    referenceIndexComplete,
    protectedImageIds: protectedImages.values,
    protectedAssetKeys: protectedAssets.values,
    blockedImageIds: blockedImages.values,
    blockedAssetKeys: blockedAssets.values,
    message: typeof value.message === 'string' && value.message.trim() && value.message.length <= 500
      && !value.message.includes('\0')
      ? value.message.trim()
      : ''
  });
};

const intersects = (selected, protectedValues) => {
  const protectedSet = new Set(protectedValues);
  return selected.some((value) => protectedSet.has(value));
};

export const galleryActionAvailability = (rawPolicy, action, {
  imageIds = [],
  assetKeys = [],
  availableActions = []
} = {}) => {
  const policy = normalizeGalleryOperationPolicy(rawPolicy, rawPolicy?.projectId ?? null);
  if (action === 'browse' || action === 'draft') {
    return Object.freeze({ allowed: true, reason: '' });
  }
  if (!MUTATING_ACTIONS.has(action)) {
    return Object.freeze({
      allowed: false,
      reason: '该图库操作暂时不可用，请刷新状态后重试。'
    });
  }
  if (!policy.available || !policy.generation.known) {
    return Object.freeze({
      allowed: false,
      reason: policy.message || '暂时无法确认图库操作安全状态，请稍后重试。'
    });
  }
  if (BATCH_CONTROL_ACTIONS.has(action)) {
    return Object.freeze(Array.isArray(availableActions) && availableActions.includes(action)
      ? { allowed: true, reason: '' }
      : { allowed: false, reason: '该阻断处理动作当前不可用，请刷新状态后重试。' });
  }
  if (policy.projectIntegrityBlocked) {
    return Object.freeze({
      allowed: false,
      reason: '项目正式图库存在完整性冲突，当前只能浏览和处理阻断。'
    });
  }
  if (SAFE_DRAIN_PHASES.has(policy.generation.phase)) {
    return Object.freeze({ allowed: false, reason: GALLERY_SAFE_DRAIN_MESSAGE });
  }
  if (REFERENCE_SENSITIVE_ACTIONS.has(action) && !policy.referenceIndexComplete) {
    return Object.freeze({
      allowed: false,
      reason: '活动图片引用索引尚未就绪，已暂时停止这项图库变更。'
    });
  }
  if (intersects(imageIds, policy.blockedImageIds)
    || intersects(assetKeys, policy.blockedAssetKeys)) {
    return Object.freeze({
      allowed: false,
      reason: '所选图片处于完整性隔离，不能进入正常图库操作。'
    });
  }
  if (intersects(imageIds, policy.protectedImageIds)
    || intersects(assetKeys, policy.protectedAssetKeys)) {
    return Object.freeze({
      allowed: false,
      reason: '所选图片或资产正被活动、恢复或安全收尾 claim 引用。'
    });
  }
  // Deletion must be admitted by the server's exact generation controller.
  // A historical cancellation can remain `attention-required` solely because
  // an old desktop session could not acknowledge its already-empty execution;
  // blocking it here would prevent the server from reconciling and deleting
  // that project. The earlier guards still protect draining claims, integrity
  // blocks, and quarantined or referenced images.
  if (action === 'external_workbook_replace') {
    if (!['completed', 'completed_with_failures', 'cancelled', 'idle'].includes(
      policy.generation.phase
    )) {
      return Object.freeze({
        allowed: false,
        reason: '当前普通出图尚未完全结束，不能替换外部资产表。'
      });
    }
    if (policy.blockedImageIds.length > 0 || policy.blockedAssetKeys.length > 0) {
      return Object.freeze({
        allowed: false,
        reason: '仍有未解决的完整性隔离，不能执行项目级结构变更。'
      });
    }
  }
  return Object.freeze({ allowed: true, reason: '' });
};

export const gallerySafeDrainMessage = GALLERY_SAFE_DRAIN_MESSAGE;
