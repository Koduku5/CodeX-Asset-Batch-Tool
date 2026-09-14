import {
  createGalleryPageValidators,
  createGalleryRevisionBatchValidators
} from './gallery-adapter-pages.mjs';
import {
  createGalleryImageGroupValidators,
  IMAGE_GROUP_ID
} from './gallery-adapter-image-groups.mjs';

export const IMAGE_ID = /^img-[a-f0-9]{64}$/u;
export { IMAGE_GROUP_ID };
export const BATCH_ID = /^rev-batch-[a-f0-9]{32}$/u;
export const ASSET_TYPES = new Set(['characters', 'creatures', 'extras', 'scenes', 'props', 'external']);
export const DERIVATION_PRESET_ID = /^[a-z0-9][a-z0-9._-]{0,159}$/u;

const BACKENDS = new Set(['builtin', 'api', 'imported', 'other']);
const ORIGIN_KINDS = new Set([
  'generation', 'revision', 'prompt_redraw', 'derivation',
  'historical_import', 'external_import', 'cross_season', 'other'
]);
const PROMPT_SOURCES = new Set(['exact', 'reconstructed', 'unavailable']);
const REVIEW_STATUSES = new Set(['current', 'pending', 'history']);
const INTEGRITY_STATUSES = new Set(['available', 'missing', 'corrupt']);
const LINEAGE_STATUSES = new Set([
  'root', 'ok', 'missing_parent', 'parent_asset_mismatch', 'cycle', 'ancestor_invalid'
]);
const OUTPUT_PURPOSE_PATTERN = /^[a-z][a-z0-9-]{0,63}$/u;
const REVISION_STATUSES = new Set(['queued', 'ready', 'preparing']);
const REVISION_BATCH_STATUSES = new Set([
  'queued', 'preparing', 'waiting_idle', 'dispatched', 'active', 'review', 'failed'
]);
const REVISION_BATCH_REASONS = new Set([
  'queued',
  'prompt_preparing',
  'project_task_active',
  'pipeline_locked',
  'earlier_batch_pending',
  'dispatch_backoff',
  'dispatch_in_flight',
  'controller_accepting',
  'controller_active',
  'manual_handoff',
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
      'sourceImageId', 'promptPreview', 'integrityStatus', 'lineageStatus', 'outputPurpose',
      'derivationPresetId', 'derivationPresetVersion', 'derivationTitle',
      'originKind', 'sourceName', 'importId', 'storageAssetId', 'storageAssetType', 'binding'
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
    const backend = enumValue(value.backend, BACKENDS, `${label}.backend`);
    const originKind = value.originKind === undefined
      ? backend === 'imported' ? 'historical_import' : 'other'
      : enumValue(value.originKind, ORIGIN_KINDS, `${label}.originKind`);
    const sourceName = value.sourceName === undefined || value.sourceName === null
      ? null
      : boundedText(value.sourceName, `${label}.sourceName`, { max: 255 });
    const importId = value.importId === undefined || value.importId === null
      ? null
      : responseId(value.importId, `${label}.importId`, /^[a-f0-9]{32}$/u);
    const storageAssetType = value.storageAssetType === undefined
      ? null
      : enumValue(value.storageAssetType, ASSET_TYPES, `${label}.storageAssetType`);
    const storageAssetId = value.storageAssetId === undefined
      ? null
      : boundedText(value.storageAssetId, `${label}.storageAssetId`, { max: 128 });
    const binding = value.binding === undefined ? null : value.binding;
    if (binding !== null && (!hasOnlyKeys(binding, ['externalAssetKey', 'boundAt', 'status'])
      || binding.status !== 'bound'
      || typeof binding.externalAssetKey !== 'string'
      || !/^external:external-[a-f0-9]{32}$/u.test(binding.externalAssetKey)
      || typeof binding.boundAt !== 'string' || !Number.isFinite(Date.parse(binding.boundAt)))) {
      fail('INVALID_RESPONSE', `${label}.binding无效`);
    }
    return Object.freeze({
      imageId: responseId(value.imageId, `${label}.imageId`, IMAGE_ID),
      ...(value.sourceImageId === undefined ? {} : { sourceImageId: responseId(value.sourceImageId, `${label}.sourceImageId`, IMAGE_ID) }),
      parentImageId: value.parentImageId === null
        ? null
        : responseId(value.parentImageId, `${label}.parentImageId`, IMAGE_ID),
      createdAt,
      backend,
      originKind,
      sourceName,
      importId,
      storageAssetId,
      storageAssetType,
      binding: binding ? Object.freeze({ ...binding }) : null,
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
      ['revisionInstruction', 'promptLineage']
    ) || ![1, 2].includes(value.version) || typeof value.promptAvailable !== 'boolean') {
      fail('INVALID_RESPONSE', '图片详情无效');
    }
    const promptSource = enumValue(value.promptSource, PROMPT_SOURCES, 'promptSource');
    if (value.promptAvailable !== (promptSource !== 'unavailable')) {
      fail('INVALID_RESPONSE', '图片详情提示词状态不一致');
    }
    let promptLineage = null;
    if (value.promptLineage !== undefined) {
      const lineage = value.promptLineage;
      if (!hasOnlyKeys(lineage, [
        'basePrompt', 'submittedPrompt', 'usedPrompt', 'source', 'diff', 'referenceImageIds'
      ]) || !['historical_prompt', 'reconstructed_from_image'].includes(lineage.source)
        || !Array.isArray(lineage.referenceImageIds) || lineage.referenceImageIds.length > 4) {
        fail('INVALID_RESPONSE', '图片详情 Prompt 重绘谱系无效');
      }
      promptLineage = Object.freeze({
        basePrompt: boundedText(lineage.basePrompt, 'promptLineage.basePrompt', { max: 512 * 1024, empty: true }),
        submittedPrompt: boundedText(lineage.submittedPrompt, 'promptLineage.submittedPrompt', { max: 512 * 1024 }),
        usedPrompt: boundedText(lineage.usedPrompt, 'promptLineage.usedPrompt', { max: 512 * 1024 }),
        source: lineage.source,
        diff: boundedText(lineage.diff, 'promptLineage.diff', { max: 512 * 1024, empty: true }),
        referenceImageIds: Object.freeze(lineage.referenceImageIds.map((imageId) => (
          responseId(imageId, 'promptLineage.referenceImageIds', IMAGE_ID)
        )))
      });
    }
    if ((value.version === 2) !== Boolean(promptLineage)) {
      fail('INVALID_RESPONSE', '图片详情版本与 Prompt 重绘谱系不一致');
    }
    return Object.freeze({
      version: value.version,
      projectId: projectId(value.projectId),
      imageId: responseId(value.imageId, 'imageId', IMAGE_ID),
      prompt: boundedText(value.prompt, 'prompt', {
        max: 512 * 1024,
        empty: !value.promptAvailable
      }),
      promptSource,
      promptAvailable: value.promptAvailable,
      revisionInstruction: nullableText(value.revisionInstruction, 'revisionInstruction', 64 * 1024),
      promptLineage
    });
  };

  const validateAsset = (value, index) => {
    const label = `图库资产 ${index + 1}`;
    if (!hasOnlyKeys(value, [
      'assetId', 'assetName', 'assetType', 'currentImageId', 'pendingReviewCount', 'versions'
    ], [
      'versionCount', 'versionGeneration', 'derivationMembers',
      'storageAssetId', 'storageAssetType', 'binding'
    ]) || !Array.isArray(value.versions)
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
    const assetId = boundedText(value.assetId, `${label}.assetId`, { max: 128 });
    const assetType = enumValue(value.assetType, ASSET_TYPES, `${label}.assetType`);
    return Object.freeze({
      assetId,
      assetName: boundedText(value.assetName, `${label}.assetName`, { max: 512 }),
      assetType,
      storageAssetId: value.storageAssetId === undefined
        ? assetId
        : boundedText(value.storageAssetId, `${label}.storageAssetId`, { max: 128 }),
      storageAssetType: value.storageAssetType === undefined
        ? assetType
        : enumValue(value.storageAssetType, ASSET_TYPES, `${label}.storageAssetType`),
      binding: versions.find((version) => version.binding)?.binding ?? null,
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

  const validateRevisionReference = (value) => {
    if (!exactKeys(value, ['referenceId', 'sourceName', 'size', 'sha256', 'createdAt'])
      || !IMAGE_ID.test(value.referenceId) || typeof value.sourceName !== 'string'
      || !value.sourceName.trim() || value.sourceName.length > 255
      || !Number.isSafeInteger(value.size) || value.size < 1 || value.size > 20 * 1024 * 1024
      || typeof value.sha256 !== 'string' || value.referenceId !== `img-${value.sha256}`
      || typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt))) {
      fail('INVALID_RESPONSE', '图库返修参考图回执无效');
    }
    return Object.freeze({ ...value });
  };

  const validatePoolConfig = (value) => {
    if (!exactKeys(value, ['version', 'configured', 'effective']) || value.version !== 1
      || !Number.isInteger(value.configured) || value.configured < 1 || value.configured > 4
      || !Number.isInteger(value.effective) || value.effective < 1 || value.effective > value.configured) {
      fail('INVALID_RESPONSE', '图库任务并发配置响应无效');
    }
    return Object.freeze({ ...value });
  };

  const validateRevisionReceipt = (value) => {
    const redraw = value?.version === 2
      && hasOnlyKeys(value, ['version', 'projectId', 'batchId', 'status', 'imageIds', 'mode'], ['concurrency'])
      && value.mode === 'prompt_redraw';
    const concurrency = value?.concurrency ?? 3;
    if (!(redraw || (hasOnlyKeys(value, [
      'version', 'projectId', 'batchId', 'status', 'imageIds'
    ], ['concurrency']) && value.version === 1)) || !Array.isArray(value.imageIds) || value.imageIds.length === 0
      || !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4) {
      fail('INVALID_RESPONSE', '返修批次回执无效');
    }
    const imageIds = value.imageIds.map((item, index) => (
      responseId(item, `imageIds[${index}]`, IMAGE_ID)
    ));
    if (new Set(imageIds).size !== imageIds.length) {
      fail('INVALID_RESPONSE', '返修批次图片编号重复');
    }
    return Object.freeze({
      version: redraw ? 2 : 1,
      projectId: projectId(value.projectId),
      batchId: responseId(value.batchId, 'batchId', BATCH_ID),
      status: enumValue(value.status, REVISION_STATUSES, 'status'),
      imageIds: Object.freeze(imageIds),
      concurrency,
      ...(redraw ? { mode: 'prompt_redraw' } : {})
    });
  };

  const validateDerivedGroupRevisionReceipt = (value) => {
    if (!exactKeys(value, [
      'version', 'projectId', 'batchId', 'status', 'imageIds', 'concurrency',
      'groupId', 'purpose', 'sourceImageId'
    ]) || ![2, 3].includes(value.version) || value.status !== 'queued'
      || !Array.isArray(value.imageIds) || value.imageIds.length !== 1
      || !Number.isInteger(value.concurrency) || value.concurrency < 1 || value.concurrency > 4) {
      fail('INVALID_RESPONSE', '衍生图组返修回执无效');
    }
    return Object.freeze({
      version: 2,
      projectId: projectId(value.projectId),
      batchId: responseId(value.batchId, 'batchId', BATCH_ID),
      status: 'queued',
      imageIds: Object.freeze(value.imageIds.map((imageId, index) => (
        responseId(imageId, `imageIds[${index}]`, IMAGE_ID)
      ))),
      concurrency: value.concurrency,
      groupId: responseId(value.groupId, 'groupId', IMAGE_GROUP_ID),
      purpose: responseId(value.purpose, 'purpose', OUTPUT_PURPOSE_PATTERN),
      sourceImageId: responseId(value.sourceImageId, 'sourceImageId', IMAGE_ID)
    });
  };

  const validateDerivationPreset = (value, label = '图片衍生预设') => {
    if (!hasOnlyKeys(value, [
      'id', 'version', 'title', 'assetType', 'sourcePurpose', 'outputPurpose', 'description'
    ], ['acceptedSourceAssetTypes', 'instruction', 'aspectRatio']) || !Number.isSafeInteger(value.version) || value.version < 1) {
      fail('INVALID_RESPONSE', `${label}无效`);
    }
    const assetType = enumValue(value.assetType, ASSET_TYPES, `${label}.assetType`);
    const acceptedSourceAssetTypes = value.acceptedSourceAssetTypes === undefined
      ? [assetType]
      : value.acceptedSourceAssetTypes;
    if (!Array.isArray(acceptedSourceAssetTypes) || !acceptedSourceAssetTypes.length
      || new Set(acceptedSourceAssetTypes).size !== acceptedSourceAssetTypes.length
      || acceptedSourceAssetTypes.some((type) => !ASSET_TYPES.has(type))) {
      fail('INVALID_RESPONSE', `${label}.acceptedSourceAssetTypes无效`);
    }
    return Object.freeze({
      id: responseId(value.id, `${label}.id`, DERIVATION_PRESET_ID),
      version: value.version,
      title: boundedText(value.title, `${label}.title`, { max: 160 }),
      assetType,
      acceptedSourceAssetTypes: Object.freeze([...acceptedSourceAssetTypes]),
      sourcePurpose: responseId(value.sourcePurpose, `${label}.sourcePurpose`, OUTPUT_PURPOSE_PATTERN),
      outputPurpose: boundedText(value.outputPurpose, `${label}.outputPurpose`, { max: 80 }),
      description: boundedText(value.description, `${label}.description`, { max: 1000 }),
      ...(value.aspectRatio === undefined ? {} : { aspectRatio: boundedText(value.aspectRatio, `${label}.aspectRatio`, { max: 8 }) }),
      ...(value.instruction === undefined ? {} : { instruction: boundedText(value.instruction, `${label}.instruction`, { max: 30000 }) })
    });
  };

  const validateDerivationPresetList = (value) => {
    if (!exactKeys(value, ['version', 'presets']) || value.version !== 1
      || !Array.isArray(value.presets) || value.presets.length > 200) {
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
      'version', 'projectId', 'batchId', 'status', 'imageIds', 'preset', 'sourceImageIds',
      'targets'
    ]) || ![2, 3].includes(value.version) || value.status !== 'queued'
      || !Array.isArray(value.imageIds) || value.imageIds.length < 1
      || !Array.isArray(value.sourceImageIds)
      || value.sourceImageIds.length !== value.imageIds.length
      || !Array.isArray(value.targets) || value.targets.length !== value.imageIds.length) {
      fail('INVALID_RESPONSE', '图片衍生任务回执无效');
    }
    const imageIds = value.imageIds.map((imageId, index) => (
      responseId(imageId, `imageIds[${index}]`, IMAGE_ID)
    ));
    const sourceImageIds = value.sourceImageIds.map((imageId, index) => (
      responseId(imageId, `sourceImageIds[${index}]`, IMAGE_ID)
    ));
    const targets = value.targets.map((target, index) => {
      if (!exactKeys(target, ['sourceImageId', 'imageId', 'groupId', 'purpose'])) {
        fail('INVALID_RESPONSE', `targets[${index}]字段无效`);
      }
      const normalized = Object.freeze({
        sourceImageId: responseId(target.sourceImageId, `targets[${index}].sourceImageId`, IMAGE_ID),
        imageId: responseId(target.imageId, `targets[${index}].imageId`, IMAGE_ID),
        groupId: responseId(target.groupId, `targets[${index}].groupId`, IMAGE_GROUP_ID),
        purpose: responseId(target.purpose, `targets[${index}].purpose`, OUTPUT_PURPOSE_PATTERN)
      });
      if (normalized.sourceImageId !== sourceImageIds[index]
        || normalized.imageId !== imageIds[index]) {
        fail('INVALID_RESPONSE', `targets[${index}]与衍生任务不一致`);
      }
      return normalized;
    });
    return Object.freeze({
      version: value.version,
      projectId: projectId(value.projectId),
      batchId: responseId(value.batchId, 'batchId', BATCH_ID),
      status: 'queued',
      imageIds: Object.freeze(imageIds),
      preset: value.version === 3 && value.preset === null ? null : validateDerivationPreset(value.preset),
      sourceImageIds: Object.freeze(sourceImageIds),
      targets: Object.freeze(targets)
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
    validateDerivedGroupRevisionReceipt,
    validateDerivationPresetList,
    validateDerivationReceipt,
    validateImageDetail,
    validatePage,
    validatePoolConfig,
    validateRevisionBatchList,
    validateRevisionBatchStatus,
    validateRevisionReceipt,
    validateRevisionReference,
    validateState,
    validateVersion,
    validateVersionPage
  });
};

export { createGalleryImageGroupValidators };
