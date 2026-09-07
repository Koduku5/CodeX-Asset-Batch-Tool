import { assertProductAssetOwnership, validateImageOwner, validateProductReference } from '../../../engine/scripts/lib/image-revision/product-contracts.mjs';
import { createHash } from 'node:crypto';

import {
  BLOBS_RELATIVE_ROOT,
  GALLERY_BACKENDS,
  GALLERY_ORIGIN_KINDS,
  GALLERY_VERSION,
  GALLERY_TYPES,
  IMAGE_ID_PATTERN,
  IMAGE_OUTPUT_RELATIVE_ROOT,
  MAX_PROMPT_BYTES,
  MAX_REVISION_INSTRUCTION_BYTES,
  PROMPT_SOURCES,
  PROJECT_ID_PATTERN,
  SHA256_PATTERN
} from './constants.mjs';
import { fail } from './errors.mjs';
import { normalizeProjectRelativePath } from './path-safety.mjs';
import { validateImageDerivationMetadata } from '../../../engine/scripts/lib/image-revision/derivation-presets.mjs';

const TYPE_SET = new Set(GALLERY_TYPES);
const BACKEND_SET = new Set(GALLERY_BACKENDS);
const ORIGIN_KIND_SET = new Set(GALLERY_ORIGIN_KINDS);
const PROMPT_SOURCE_SET = new Set(PROMPT_SOURCES);
const OUTPUT_PREFIX = `${IMAGE_OUTPUT_RELATIVE_ROOT.join('/')}/`;
const BLOB_PREFIX = `${BLOBS_RELATIVE_ROOT.join('/')}/`;
const LEGACY_BLOB_PREFIX = 'cache/图库/blobs/';
const PRE_ENVELOPE_BLOB_PREFIX = 'state/gallery/blobs/';

export const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
export const cleanText = (value) => typeof value === 'string' ? value.trim() : '';

const boundedText = (value, { field, maxBytes, required = false } = {}) => {
  const text = cleanText(value);
  if ((required && !text) || Buffer.byteLength(text, 'utf8') > maxBytes) {
    fail('INVALID_GALLERY_RECEIPT', `${field} 无效`, { status: 422 });
  }
  return text;
};

const boundedPrompt = (value) => {
  const text = typeof value === 'string' ? value : '';
  if (Buffer.byteLength(text, 'utf8') > MAX_PROMPT_BYTES) {
    fail('INVALID_GALLERY_RECEIPT', 'prompt 无效', { status: 422 });
  }
  return text;
};

const normalizeCreatedAt = (value, fallback) => {
  const text = cleanText(value);
  if (text && Number.isFinite(Date.parse(text))) return new Date(text).toISOString();
  if (fallback) return fallback;
  fail('INVALID_GALLERY_RECEIPT', 'createdAt 无效', { status: 422 });
};

const normalizeBackend = (value) => {
  const backend = cleanText(value);
  return BACKEND_SET.has(backend) ? backend : 'other';
};

const normalizeOriginKind = (receipt, backend) => {
  const supplied = cleanText(receipt?.originKind ?? receipt?.origin?.kind);
  if (ORIGIN_KIND_SET.has(supplied)) return supplied;
  if (backend === 'imported') return 'historical_import';
  if (receipt?.derivation) return 'derivation';
  if (receipt?.parentImageId) return 'revision';
  if (['builtin', 'api'].includes(backend)) return 'generation';
  return 'other';
};

const normalizePromptSource = (value) => {
  const source = cleanText(value);
  if (PROMPT_SOURCE_SET.has(source)) return source;
  return 'unavailable';
};

const normalizeStoredStatus = (value, parentImageId) => {
  const status = cleanText(value);
  if (['pending', 'pending_review'].includes(status)) return 'pending';
  if (status === 'history') return 'history';
  if (['current', 'completed', 'active'].includes(status)) return 'current';
  return parentImageId ? 'pending' : 'current';
};

const normalizePromptLineage = (value, actualPrompt) => {
  if (value === undefined || value === null) return null;
  if (!isObject(value)
    || !['historical_prompt', 'reconstructed_from_image'].includes(value.source)
    || !Array.isArray(value.referenceImageIds)
    || value.referenceImageIds.length > 4
    || new Set(value.referenceImageIds).size !== value.referenceImageIds.length
    || value.referenceImageIds.some((imageId) => !IMAGE_ID_PATTERN.test(cleanText(imageId)))) {
    fail('INVALID_GALLERY_RECEIPT', 'Prompt 重绘提示词谱系无效', { status: 422 });
  }
  const basePrompt = boundedPrompt(value.basePrompt);
  const submittedPrompt = boundedPrompt(value.submittedPrompt);
  const usedPrompt = boundedPrompt(value.usedPrompt);
  if (!submittedPrompt.trim() || !usedPrompt.trim() || usedPrompt !== actualPrompt) {
    fail('INVALID_GALLERY_RECEIPT', 'Prompt 重绘提示词谱系与实际提示词不一致', { status: 422 });
  }
  return Object.freeze({
    basePrompt,
    submittedPrompt,
    usedPrompt,
    source: value.source,
    diff: boundedText(value.diff, { field: 'promptLineage.diff', maxBytes: MAX_PROMPT_BYTES }),
    referenceImageIds: Object.freeze(value.referenceImageIds.map(cleanText))
  });
};

export const receiptSourcePath = (receipt) => cleanText(
  receipt?.source?.path
    ?? receipt?.outputPath
    ?? receipt?.sourcePath
    ?? receipt?.sourceFile?.path
);

const snapshotFrom = (receipt) => {
  const candidate = isObject(receipt?.file)
    ? receipt.file
    : isObject(receipt?.sourceFile)
      ? receipt.sourceFile
      : isObject(receipt?.source)
        ? receipt.source
        : {};
  return candidate;
};

const assetFrom = (receipt) => {
  const nested = isObject(receipt?.asset) ? receipt.asset : {};
  return {
    assetId: cleanText(receipt?.assetId ?? nested.id ?? nested.assetId),
    assetName: cleanText(receipt?.assetName ?? nested.name ?? nested.assetName),
    assetType: cleanText(receipt?.assetType ?? nested.type ?? nested.assetType),
    assetKey: cleanText(receipt?.assetKey ?? nested.key)
  };
};

export const makeAssetKey = (assetType, assetId) => `${assetType}:${assetId}`;

export const makeImportedImageId = ({ assetKey, sha256 }) => {
  const digest = createHash('sha256').update(assetKey).update('\0').update(sha256).digest('hex');
  return `img-${digest}`;
};

export const makeGalleryBlobPath = (sha256) => {
  const digest = cleanText(sha256).toLowerCase();
  if (!SHA256_PATTERN.test(digest)) {
    fail('INVALID_GALLERY_RECEIPT', '图库 blob sha256 无效', { status: 422 });
  }
  return `${BLOB_PREFIX}${digest.slice(0, 2)}/${digest}.png`;
};

export const normalizeReceipt = (receipt, { snapshot, fallbackCreatedAt = null } = {}) => {
  if (!isObject(receipt) || (receipt.version !== undefined && ![1, 2, 3, 4, 5].includes(receipt.version))) {
    fail('INVALID_GALLERY_RECEIPT', '图库回执必须使用 v1、v2 或 v3 对象', { status: 422 });
  }
  let product = null;
  if (receipt.version === 4) {
    try { product = { imageOwner: validateImageOwner(receipt.imageOwner), sourceReference: validateProductReference(receipt.sourceReference) }; }
    catch (cause) { fail('INVALID_GALLERY_RECEIPT', 'v4 产物归属及参考无效', { status: 422, cause }); }
  } else if (receipt.version === 5) {
    const source = receipt.crossSeasonSource;
    try {
      product = { imageOwner: validateImageOwner(receipt.imageOwner) };
      if (!isObject(source) || Object.keys(source).sort().join(',') !== 'galleryStyleId,imageId,projectId,sha256'
        || !PROJECT_ID_PATTERN.test(source.projectId) || !/^style-[a-f0-9]{32}$/u.test(source.galleryStyleId)
        || !IMAGE_ID_PATTERN.test(source.imageId) || !SHA256_PATTERN.test(source.sha256)
        || receipt.sourceReference != null || product.imageOwner.purpose !== 'primary') throw new Error();
      product.crossSeasonSource = Object.freeze({ ...source });
    } catch (cause) { fail('INVALID_GALLERY_RECEIPT', 'v5 跨季接图来源无效', { status: 422, cause }); }
  } else if (receipt.imageOwner || receipt.sourceReference || receipt.crossSeasonSource) {
    fail('INVALID_GALLERY_RECEIPT', '旧回执不支持独立产物字段', { status: 422 });
  }
  const asset = assetFrom(receipt);
  if (!TYPE_SET.has(asset.assetType)) {
    fail('INVALID_GALLERY_RECEIPT', 'assetType 无效', { status: 422 });
  }
  asset.assetId = boundedText(asset.assetId, { field: 'assetId', maxBytes: 256, required: true });
  asset.assetName = boundedText(asset.assetName, { field: 'assetName', maxBytes: 1024, required: true });
  const expectedAssetKey = makeAssetKey(asset.assetType, asset.assetId);
  if (product) {
    try { assertProductAssetOwnership({ imageOwner: product.imageOwner, assetKey: expectedAssetKey, assetId: asset.assetId }); }
    catch { fail('INVALID_GALLERY_RECEIPT', '产物与目标造型身份不一致', { status: 422 }); }
  }
  if (asset.assetKey && asset.assetKey !== expectedAssetKey) {
    fail('INVALID_GALLERY_RECEIPT', 'assetKey 与资产信息不一致', { status: 422 });
  }
  const relativePath = normalizeProjectRelativePath(receiptSourcePath(receipt));
  if (!relativePath.startsWith(OUTPUT_PREFIX)) {
    fail('GALLERY_PATH_UNSAFE', '图库图片必须位于项目的输出/资产图目录', { status: 409 });
  }
  const suppliedSnapshot = snapshotFrom(receipt);
  const effectiveSnapshot = snapshot ?? suppliedSnapshot;
  const size = Number(effectiveSnapshot?.size);
  const digest = cleanText(effectiveSnapshot?.sha256).toLowerCase();
  const width = Number(effectiveSnapshot?.width);
  const height = Number(effectiveSnapshot?.height);
  if (!Number.isSafeInteger(size) || size <= 0 || !SHA256_PATTERN.test(digest)
    || !Number.isSafeInteger(width) || width <= 0
    || !Number.isSafeInteger(height) || height <= 0) {
    fail('INVALID_GALLERY_RECEIPT', '图库回执的文件指纹无效', { status: 422 });
  }
  if (snapshot && (
    suppliedSnapshot?.size !== undefined && Number(suppliedSnapshot.size) !== size
    || suppliedSnapshot?.sha256 !== undefined && cleanText(suppliedSnapshot.sha256).toLowerCase() !== digest
    || suppliedSnapshot?.width !== undefined && Number(suppliedSnapshot.width) !== width
    || suppliedSnapshot?.height !== undefined && Number(suppliedSnapshot.height) !== height
  )) {
    fail('GALLERY_IMAGE_CHANGED', '图库回执指纹与实际 PNG 不一致', { status: 409 });
  }
  const parentImageId = receipt.parentImageId === null || receipt.parentImageId === undefined
    ? null
    : cleanText(receipt.parentImageId);
  if (parentImageId !== null && !IMAGE_ID_PATTERN.test(parentImageId)) {
    fail('INVALID_GALLERY_RECEIPT', 'parentImageId 无效', { status: 422 });
  }
  const prompt = boundedPrompt(receipt.prompt ?? receipt.usedPrompt);
  const promptSource = normalizePromptSource(receipt.promptSource);
  if (promptSource !== 'unavailable' && !prompt.trim()) {
    fail('INVALID_GALLERY_RECEIPT', 'promptSource 表示有提示词时 prompt 不得为空', { status: 422 });
  }
  if (promptSource === 'unavailable' && prompt !== '') {
    fail('INVALID_GALLERY_RECEIPT', 'promptSource 不可用时不得携带提示词', { status: 422 });
  }
  const promptLineage = normalizePromptLineage(receipt.promptLineage, prompt);
  const imageIdValue = cleanText(receipt.imageId)
    || makeImportedImageId({ assetKey: expectedAssetKey, sha256: digest });
  if (!IMAGE_ID_PATTERN.test(imageIdValue)) {
    fail('INVALID_GALLERY_RECEIPT', 'imageId 无效', { status: 422 });
  }
  if (parentImageId === imageIdValue) {
    fail('INVALID_GALLERY_RECEIPT', '版本不得将自己设为父版本', { status: 422 });
  }
  const blobPath = makeGalleryBlobPath(digest);
  if (receipt.version === 2) {
    const suppliedBlobPath = normalizeProjectRelativePath(receipt.blobPath);
    const legacyBlobPath = `${LEGACY_BLOB_PREFIX}${digest.slice(0, 2)}/${digest}.png`;
    const preEnvelopeBlobPath = `${PRE_ENVELOPE_BLOB_PREFIX}${digest.slice(0, 2)}/${digest}.png`;
    if (suppliedBlobPath !== blobPath
      && suppliedBlobPath !== legacyBlobPath
      && suppliedBlobPath !== preEnvelopeBlobPath) {
      fail('INVALID_GALLERY_RECEIPT', '图库 blobPath 与文件指纹不一致', { status: 422 });
    }
  }
  let derivation = null;
  if (isObject(receipt.derivation)) {
    try {
      derivation = validateImageDerivationMetadata(receipt.derivation);
    } catch {
      derivation = null;
    }
  }
  if (Object.hasOwn(receipt, 'derivation') && receipt.derivation !== null && !derivation) {
    fail('INVALID_GALLERY_RECEIPT', '图库衍生元数据无效', { status: 422 });
  }
  const backend = normalizeBackend(receipt.backend ?? receipt.origin?.backend);
  const originKind = normalizeOriginKind(receipt, backend);
  if (receipt.version === 5 && (backend !== 'imported' || originKind !== 'cross_season'
    || parentImageId !== null || derivation !== null || product.crossSeasonSource.sha256 !== digest)) {
    fail('INVALID_GALLERY_RECEIPT', '跨季接图必须保留独立主图及来源指纹', { status: 422 });
  }
  if (receipt.version === 4 && (product.sourceReference.imageId === imageIdValue
    || !['derivation', 'revision', 'prompt_redraw'].includes(originKind)
    || (originKind === 'derivation' ? parentImageId !== null : parentImageId !== product.sourceReference.imageId
      || product.imageOwner.productId !== product.sourceReference.productId)
    || (derivation && derivation.outputPurpose !== product.imageOwner.purpose))) {
    fail('INVALID_GALLERY_RECEIPT', '独立产物版本关系无效', { status: 422 });
  }
  const sourceName = boundedText(receipt.sourceName ?? receipt.origin?.sourceName, {
    field: 'sourceName', maxBytes: 1024
  });
  const importId = cleanText(receipt.importId ?? receipt.origin?.importId).toLowerCase();
  if (importId && !/^[a-f0-9]{32}$/u.test(importId)) {
    fail('INVALID_GALLERY_RECEIPT', 'importId 无效', { status: 422 });
  }
  if (originKind === 'external_import' && (!sourceName || !importId)) {
    fail('INVALID_GALLERY_RECEIPT', '外部导入回执缺少来源文件名或 importId', { status: 422 });
  }
  return Object.freeze({
    version: product ? receipt.version : GALLERY_VERSION,
    ...(product ?? {}),
    kind: 'gallery-image-receipt',
    imageId: imageIdValue,
    assetKey: expectedAssetKey,
    assetId: asset.assetId,
    assetName: asset.assetName,
    assetType: asset.assetType,
    parentImageId,
    outputPurpose: product?.imageOwner.purpose ?? derivation?.outputPurpose ?? 'primary',
    derivation,
    backend,
    originKind,
    sourceName: sourceName || null,
    importId: importId || null,
    prompt,
    promptSource,
    promptLineage,
    revisionInstruction: boundedText(receipt.revisionInstruction, {
      field: 'revisionInstruction', maxBytes: MAX_REVISION_INSTRUCTION_BYTES
    }),
    storedStatus: normalizeStoredStatus(receipt.storedStatus ?? receipt.reviewStatus ?? receipt.status, parentImageId),
    inputFingerprint: cleanText(receipt.inputFingerprint).slice(0, 256),
    blobPath,
    source: Object.freeze({ path: relativePath, size, sha256: digest, width, height }),
    createdAt: normalizeCreatedAt(receipt.createdAt, fallbackCreatedAt)
  });
};

export const receiptsEquivalent = (left, right) => JSON.stringify(left) === JSON.stringify(right);
