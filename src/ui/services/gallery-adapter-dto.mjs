import {
  createGalleryPageValidators,
  createGalleryRevisionBatchValidators
} from './gallery-adapter-pages.mjs';

export const IMAGE_ID = /^img-[a-f0-9]{64}$/u;
export const BATCH_ID = /^rev-batch-[a-f0-9]{32}$/u;
export const ASSET_TYPES = new Set(['characters', 'creatures', 'extras', 'scenes', 'props']);
export const DERIVATION_PRESET_ID = /^[a-z][a-z0-9-]{0,63}$/u;

const BACKENDS = new Set(['builtin', 'api', 'imported', 'other']);
const PROMPT_SOURCES = new Set(['exact', 'reconstructed', 'unavailable']);
const REVIEW_STATUSES = new Set(['current', 'pending', 'history']);
const INTEGRITY_STATUSES = new Set(['available', 'missing', 'corrupt']);
const LINEAGE_STATUSES = new Set([
  'root', 'ok', 'missing_parent', 'parent_asset_mismatch', 'cycle', 'ancestor_invalid'
]);
const OUTPUT_PURPOSE_PATTERN = /^[a-z][a-z0-9-]{0,63}$/u;
const REVISION_STATUSES = new Set(['queued', 'ready']);
const REVISION_BATCH_STATUSES = new Set([
  'queued', 'waiting_idle', 'dispatched', 'active', 'review', 'failed'
]);
const REVISION_BATCH_REASONS = new Set([
  'queued',
  'project_task_active',
  'pipeline_locked',
  'earlier_batch_pending',
  'dispatch_backoff',
  'dispatch_in_flight',
  'worker_active',
  'worker_recovery_required',
  'pending_review',
  'terminal_failed',
  'dispatch_retry_exhausted'
]);

export const createGalleryDtoValidators = ({
  exactKeys,
  hasOnlyKeys,
  projectId,
  responseId,
  boundedText,
  nullableText,
  count,
  dimension,
  enumValue,
  fail
}) => {
  const validateVersion = (value, label) => {
    if (!hasOnlyKeys(value, [
      'imageId', 'parentImageId', 'createdAt', 'backend', 'promptSource', 'promptAvailable',
      'revisionInstruction', 'reviewStatus', 'width', 'height'
    ], [
      'promptPreview', 'integrityStatus', 'lineageStatus', 'outputPurpose',
      'derivationPresetId', 'derivationPresetVersion', 'derivationTitle'
    ])) {
      fail('INVALID_RESPONSE', `${label}字段无效`);
    }
    const createdAt = boundedText(value.createdAt, `${label}.createdAt`, { max: 64 });
    if (!Number.isFinite(Date.parse(createdAt))) fail('INVALID_RESPONSE', `${label}.createdAt无效`);
    const promptSource = enumValue(value.promptSource, PROMPT_SOURCES, `${label}.promptSource`);
    if (typeof value.promptAvailable !== 'boolean'
      || value.promptAvailable !== (promptSource !== 'unavailable')) {
      fail('INVALID_RESPONSE', `${label}.promptAvailable无效`);
    }
    const promptPreview = value.promptPreview === undefined || value.promptPreview === null
      ? null
      : boundedText(value.promptPreview, `${label}.promptPreview`, { max: 320 });
    if (promptPreview !== null && [...promptPreview].length > 160) {
      fail('INVALID_RESPONSE', `${label}.promptPreview无效`);
    }
    if (!value.promptAvailable && promptPreview !== null) {
      fail('INVALID_RESPONSE', `${label}.promptPreview无效`);
    }
    const derivationPresetId = value.derivationPresetId === undefined
      ? null
      : responseId(value.derivationPresetId, `${label}.derivationPresetId`, DERIVATION_PRESET_ID);
    const derivationPresetVersion = value.derivationPresetVersion === undefined
      ? null
      : count(value.derivationPresetVersion, `${label}.derivationPresetVersion`);
    const derivationTitle = value.derivationTitle === undefined
      ? null
      : boundedText(value.derivationTitle, `${label}.derivationTitle`, { max: 128 });
    if ((derivationPresetId === null) !== (derivationPresetVersion === null)
      || (derivationPresetId !== null && derivationTitle === null)) {
      fail('INVALID_RESPONSE', `${label}衍生预设字段不完整`);
    }
    return Object.freeze({
      imageId: responseId(value.imageId, `${label}.imageId`, IMAGE_ID),
      parentImageId: value.parentImageId === null
        ? null
        : responseId(value.parentImageId, `${label}.parentImageId`, IMAGE_ID),
      createdAt,
      backend: enumValue(value.backend, BACKENDS, `${label}.backend`),
      promptSource,
      promptAvailable: value.promptAvailable,
      promptPreview,
      revisionInstruction: nullableText(value.revisionInstruction, `${label}.revisionInstruction`),
      reviewStatus: enumValue(value.reviewStatus, REVIEW_STATUSES, `${label}.reviewStatus`),
      width: dimension(value.width, `${label}.width`),
      height: dimension(value.height, `${label}.height`),
      integrityStatus: value.integrityStatus === undefined
        ? 'available'
        : enumValue(value.integrityStatus, INTEGRITY_STATUSES, `${label}.integrityStatus`),
      lineageStatus: value.lineageStatus === undefined
        ? (value.parentImageId === null ? 'root' : 'ok')
        : enumValue(value.lineageStatus, LINEAGE_STATUSES, `${label}.lineageStatus`),
      outputPurpose: value.outputPurpose === undefined
        ? 'primary'
        : responseId(value.outputPurpose, `${label}.outputPurpose`, OUTPUT_PURPOSE_PATTERN),
      derivationPresetId,
      derivationPresetVersion,
      derivationTitle
    });
  };

  const validateImageDetail = (value) => {
    if (!hasOnlyKeys(
      value,
      ['version', 'projectId', 'imageId', 'prompt', 'promptSource', 'promptAvailable'],
      ['revisionInstruction']
    ) || value.version !== 1 || typeof value.promptAvailable !== 'boolean') {
      fail('INVALID_RESPONSE', '图片详情无效');
    }
    const promptSource = enumValue(value.promptSource, PROMPT_SOURCES, 'promptSource');
    if (value.promptAvailable !== (promptSource !== 'unavailable')) {
      fail('INVALID_RESPONSE', '图片详情提示词状态不一致');
    }
    return Object.freeze({
      version: 1,
      projectId: projectId(value.projectId),
      imageId: responseId(value.imageId, 'imageId', IMAGE_ID),
      prompt: boundedText(value.prompt, 'prompt', {
        max: 512 * 1024,
        empty: !value.promptAvailable
      }),
      promptSource,
      promptAvailable: value.promptAvailable,
      revisionInstruction: nullableText(value.revisionInstruction, 'revisionInstruction', 64 * 1024)
    });
  };

  const validateAsset = (value, index) => {
    const label = `图库资产 ${index + 1}`;
    if (!hasOnlyKeys(value, [
      'assetId', 'assetName', 'assetType', 'currentImageId', 'pendingReviewCount', 'versions'
    ], ['versionCount', 'versionGeneration', 'derivationMembers']) || !Array.isArray(value.versions)
      || value.versions.length === 0) {
      fail('INVALID_RESPONSE', `${label}字段无效`);
    }
    const versions = value.versions.map((version, versionIndex) => (
      validateVersion(version, `${label}.versions[${versionIndex}]`)
    ));
    const suppliedDerivationMembers = value.derivationMembers === undefined
      ? null
      : value.derivationMembers.map((version, versionIndex) => (
        validateVersion(version, `${label}.derivationMembers[${versionIndex}]`)
      ));
    const derivationMembers = suppliedDerivationMembers ?? [...versions.reduce((members, version) => {
      if (version.outputPurpose === 'primary' || !version.derivationTitle) return members;
      const key = version.derivationPresetId ?? `${version.outputPurpose}:${version.derivationTitle}`;
      if (!members.has(key)) members.set(key, version);
      return members;
    }, new Map()).values()];
    const memberKeys = derivationMembers.map((version) => (
      version.derivationPresetId ?? `${version.outputPurpose}:${version.derivationTitle ?? ''}`
    ));
    if (derivationMembers.some((version) => (
      version.outputPurpose === 'primary' || !version.derivationTitle
    )) || new Set(memberKeys).size !== derivationMembers.length) {
      fail('INVALID_RESPONSE', `${label}衍生成员无效`);
    }
    const imageIds = new Set(versions.map((version) => version.imageId));
    if (imageIds.size !== versions.length) fail('INVALID_RESPONSE', `${label}含有重复图片编号`);
    const currentImageId = responseId(value.currentImageId, `${label}.currentImageId`, IMAGE_ID);
    if (!imageIds.has(currentImageId)) fail('INVALID_RESPONSE', `${label}当前版本不存在`);
    const currentVersions = versions.filter((version) => version.reviewStatus === 'current');
    if (currentVersions.length !== 1 || currentVersions[0].imageId !== currentImageId) {
      fail('INVALID_RESPONSE', `${label}当前版本状态不一致`);
    }
    const pendingReviewCount = count(value.pendingReviewCount, `${label}.pendingReviewCount`);
    const versionCount = value.versionCount === undefined
      ? versions.length
      : count(value.versionCount, `${label}.versionCount`);
    const versionGeneration = value.versionGeneration === undefined
      ? null
      : responseId(value.versionGeneration, `${label}.versionGeneration`, /^[a-f0-9]{64}$/u);
    if (versionCount < versions.length
      || pendingReviewCount < versions.filter((version) => version.reviewStatus === 'pending').length) {
      fail('INVALID_RESPONSE', `${label}版本或待审核数量不一致`);
    }
    return Object.freeze({
      assetId: boundedText(value.assetId, `${label}.assetId`, { max: 128 }),
      assetName: boundedText(value.assetName, `${label}.assetName`, { max: 512 }),
      assetType: enumValue(value.assetType, ASSET_TYPES, `${label}.assetType`),
      currentImageId,
      pendingReviewCount,
      versionCount,
      versionGeneration,
      derivationMembers: Object.freeze(derivationMembers),
      versions: Object.freeze(versions)
    });
  };

  const validateState = (value) => {
    if (!exactKeys(value, ['version', 'projectId', 'assets'])
      || value.version !== 1 || !Array.isArray(value.assets)) {
      fail('INVALID_RESPONSE', '图库状态无效');
    }
    const assets = value.assets.map(validateAsset);
    const assetIds = new Set(assets.map((asset) => asset.assetId));
    const imageIds = new Set(assets.flatMap((asset) => (
      asset.versions.map((version) => version.imageId)
    )));
    if (assetIds.size !== assets.length
      || imageIds.size !== assets.reduce((total, asset) => total + asset.versions.length, 0)) {
      fail('INVALID_RESPONSE', '图库含有重复资产或图片编号');
    }
    return Object.freeze({
      version: 1,
      projectId: projectId(value.projectId),
      assets: Object.freeze(assets)
    });
  };

  const validateCurrentReceipt = (value) => {
    if (!exactKeys(value, ['version', 'projectId', 'assetId', 'imageId', 'currentImageId'])
      || value.version !== 1) {
      fail('INVALID_RESPONSE', '切换当前版本回执无效');
    }
    const imageId = responseId(value.imageId, 'imageId', IMAGE_ID);
    const currentImageId = responseId(value.currentImageId, 'currentImageId', IMAGE_ID);
    if (imageId !== currentImageId) fail('INVALID_RESPONSE', '切换当前版本回执不一致');
    return Object.freeze({
      version: 1,
      projectId: projectId(value.projectId),
      assetId: boundedText(value.assetId, 'assetId', { max: 128 }),
      imageId,
      currentImageId
    });
  };

  const validateRevisionReceipt = (value) => {
    if (!exactKeys(value, ['version', 'projectId', 'batchId', 'status', 'imageIds'])
      || value.version !== 1 || !Array.isArray(value.imageIds) || value.imageIds.length === 0) {
      fail('INVALID_RESPONSE', '返修批次回执无效');
    }
    const imageIds = value.imageIds.map((item, index) => (
      responseId(item, `imageIds[${index}]`, IMAGE_ID)
    ));
    if (new Set(imageIds).size !== imageIds.length) {
      fail('INVALID_RESPONSE', '返修批次图片编号重复');
    }
    return Object.freeze({
      version: 1,
      projectId: projectId(value.projectId),
      batchId: responseId(value.batchId, 'batchId', BATCH_ID),
      status: enumValue(value.status, REVISION_STATUSES, 'status'),
      imageIds: Object.freeze(imageIds)
    });
  };

  const validateDerivationPreset = (value, label = '图片衍生预设') => {
    if (!exactKeys(value, [
      'id', 'version', 'title', 'assetType', 'sourcePurpose', 'outputPurpose', 'description'
    ]) || !Number.isSafeInteger(value.version) || value.version < 1) {
      fail('INVALID_RESPONSE', `${label}无效`);
    }
    return Object.freeze({
      id: responseId(value.id, `${label}.id`, DERIVATION_PRESET_ID),
      version: value.version,
      title: boundedText(value.title, `${label}.title`, { max: 128 }),
      assetType: enumValue(value.assetType, ASSET_TYPES, `${label}.assetType`),
      sourcePurpose: responseId(value.sourcePurpose, `${label}.sourcePurpose`, OUTPUT_PURPOSE_PATTERN),
      outputPurpose: responseId(value.outputPurpose, `${label}.outputPurpose`, OUTPUT_PURPOSE_PATTERN),
      description: boundedText(value.description, `${label}.description`, { max: 1000 })
    });
  };

  const validateDerivationPresetList = (value) => {
    if (!exactKeys(value, ['version', 'presets']) || value.version !== 1
      || !Array.isArray(value.presets) || value.presets.length < 1) {
      fail('INVALID_RESPONSE', '图片衍生预设列表无效');
    }
    const presets = value.presets.map((preset, index) => (
      validateDerivationPreset(preset, `图片衍生预设 ${index + 1}`)
    ));
    if (new Set(presets.map((preset) => preset.id)).size !== presets.length) {
      fail('INVALID_RESPONSE', '图片衍生预设编号重复');
    }
    return Object.freeze({ version: 1, presets: Object.freeze(presets) });
  };

  const validateDerivationReceipt = (value) => {
    if (!exactKeys(value, [
      'version', 'projectId', 'batchId', 'status', 'imageIds', 'preset', 'sourceImageIds'
    ]) || value.version !== 1 || value.status !== 'queued'
      || !Array.isArray(value.imageIds) || value.imageIds.length < 1
      || !Array.isArray(value.sourceImageIds)
      || value.sourceImageIds.length !== value.imageIds.length) {
      fail('INVALID_RESPONSE', '图片衍生任务回执无效');
    }
    return Object.freeze({
      version: 1,
      projectId: projectId(value.projectId),
      batchId: responseId(value.batchId, 'batchId', BATCH_ID),
      status: 'queued',
      imageIds: Object.freeze(value.imageIds.map((imageId, index) => (
        responseId(imageId, `imageIds[${index}]`, IMAGE_ID)
      ))),
      preset: validateDerivationPreset(value.preset),
      sourceImageIds: Object.freeze(value.sourceImageIds.map((imageId, index) => (
        responseId(imageId, `sourceImageIds[${index}]`, IMAGE_ID)
      )))
    });
  };

  const { validatePage, validateVersionPage } = createGalleryPageValidators({
    exactKeys,
    validateAsset,
    validateVersion,
    count,
    fail,
    projectId,
    boundedText,
    responseId
  });
  const { validateRevisionBatchStatus, validateRevisionBatchList } = (
    createGalleryRevisionBatchValidators({
      exactKeys,
      boundedText,
      enumValue,
      count,
      fail,
      projectId,
      responseId,
      batchIdPattern: BATCH_ID,
      statuses: REVISION_BATCH_STATUSES,
      reasons: REVISION_BATCH_REASONS
    })
  );

  return Object.freeze({
    validateCurrentReceipt,
    validateDerivationPresetList,
    validateDerivationReceipt,
    validateImageDetail,
    validatePage,
    validateRevisionBatchList,
    validateRevisionBatchStatus,
    validateRevisionReceipt,
    validateState,
    validateVersionPage
  });
};
