import { validateImageRevisionQueueItem, makeImageRevisionInputFingerprint } from './queue-contracts.mjs';
import { canonicalSha256, hasExactKeys } from '../pipeline_runtime.mjs';
import { IMAGE_ID_PATTERN, REVISION_BATCH_ID_PATTERN, SHA256_PATTERN, assertRevisionAssetIdentity, createImageId, isIsoDateTime } from './constants.mjs';
import { buildProductPrompt, normalizeProductParameters, productInstruction, validateImageOwner, validateProductReference } from './product-contracts.mjs';
import { validateImageDerivationPresetSnapshot, resolveImageDerivationPresetVersion } from './derivation-presets.mjs';
import { getImageRevisionPaths, resolveRevisionSourcePath, toPosixRelativePath, makeRevisionOutputRelativePath } from './paths.mjs';
import { readProjectRootIdentity, readRevisionSourceSnapshot } from './file-contracts.mjs';

import { buildStyleTargetPrompt, validateStyleTargetSnapshot } from './style-target-contracts.mjs';
import { makePrimaryImageGroupId } from '../../../../src/shared/gallery-primary-identity.mjs';
import { validateGalleryExecutionSnapshot } from '../../../../src/shared/gallery-execution-contract.mjs';

const frozenPrompt = (item) => item.targetSnapshot ? buildStyleTargetPrompt(item) : buildProductPrompt(item);
const KEYS = ['taskVersion', 'batchId', 'imageId', 'assetKey', 'assetId', 'assetName', 'assetType',
  'parentImageId', 'sourcePath', 'sourceSha256', 'sourceSize', 'projectRootIdentity', 'basePrompt',
  'revisionInstruction', 'effectivePrompt', 'outputPath', 'inputFingerprint', 'createdAt',
  'operation', 'outputPurpose', 'presetSnapshot', 'imageOwner', 'sourceReference', 'parameters'];
export const productTaskFingerprint = ({ inputFingerprint: _ignored, ...item }) => canonicalSha256(item);

export const validateProductTask = (value) => {
  const keys = [...KEYS, ...(Object.hasOwn(value, 'executionSnapshot') ? ['executionSnapshot'] : []), ...(Object.hasOwn(value, 'targetSnapshot') ? ['targetSnapshot'] : []), ...(value.operation === 'prompt_redraw' ? ['promptRedraw', 'preparation'] : [])];
  if (!hasExactKeys(value, Object.hasOwn(value, 'deliveryFolder') ? [...keys, 'deliveryFolder'] : keys)
    || value.taskVersion !== 5 || !REVISION_BATCH_ID_PATTERN.test(value.batchId)
    || !IMAGE_ID_PATTERN.test(value.imageId) || !['derivation', 'derivation_revision', 'prompt_redraw'].includes(value.operation)) {
    throw new Error('v5 独立产物任务结构无效');
  }
  assertRevisionAssetIdentity(value);
  if (value.executionSnapshot) validateGalleryExecutionSnapshot(value.executionSnapshot);
  if (value.targetSnapshot) {
    const target = validateStyleTargetSnapshot(value.targetSnapshot);
    if (value.operation !== 'derivation' || value.imageOwner.purpose !== 'primary'
      || target.galleryStyleId === value.sourceReference.galleryStyleId
      || target.galleryStyleId !== value.imageOwner.galleryStyleId || target.assetType !== value.assetType
      || (target.formalAssetId ?? target.galleryStyleId) !== value.assetId) throw new Error('目标造型与任务身份不一致');
  }
  if (value.imageOwner.purpose === 'primary' && (value.imageOwner.productId !== makePrimaryImageGroupId(value.assetKey)
    || value.operation === 'derivation' && !value.targetSnapshot)) throw new Error('造型主图归属无效');
  for (const key of ['assetKey', 'assetId', 'assetName', 'assetType', 'projectRootIdentity']) {
    if (typeof value[key] !== 'string' || !value[key].trim() || value[key].length > 500) throw new Error(`产物 ${key} 无效`);
  }
  const imageOwner = validateImageOwner(value.imageOwner);
  const sourceReference = validateProductReference(value.sourceReference);
  const parameters = normalizeProductParameters(value.parameters);
  const presetSnapshot = value.presetSnapshot === null ? null : validateImageDerivationPresetSnapshot(value.presetSnapshot);
  if (imageOwner.purpose !== value.outputPurpose
    || (presetSnapshot && resolveImageDerivationPresetVersion(presetSnapshot).outputPurpose !== value.outputPurpose)
    || (!presetSnapshot && !['primary', 'supplementary'].includes(value.outputPurpose))
    || (value.operation === 'derivation' ? value.parentImageId !== null
      : value.parentImageId !== sourceReference.imageId || imageOwner.productId !== sourceReference.productId)
    || sourceReference.imageId === value.imageId
    || sourceReference.sha256 !== value.sourceSha256 || sourceReference.size !== value.sourceSize
    || !SHA256_PATTERN.test(value.sourceSha256)) throw new Error('产物任务归属或参考不一致');
  if (value.operation === 'prompt_redraw') {
    const { taskVersion, imageOwner, sourceReference, parameters, outputPurpose, presetSnapshot, ...legacy } = value;
    validateImageRevisionQueueItem({ ...legacy, inputFingerprint: makeImageRevisionInputFingerprint(legacy) }, { imageOwner });
  }
  for (const key of ['sourcePath', 'outputPath']) toPosixRelativePath(value[key], key);
  if (typeof value.basePrompt !== 'string' || value.basePrompt.length > 120_000
    || productInstruction(value.revisionInstruction) !== value.revisionInstruction
    || (value.operation !== 'prompt_redraw' && value.effectivePrompt !== frozenPrompt(value))
    || value.outputPath !== makeRevisionOutputRelativePath(value)
    || !isIsoDateTime(value.createdAt) || value.inputFingerprint !== productTaskFingerprint(value)) {
    throw new Error('产物任务冻结提示词、路径或指纹无效');
  }
  return Object.freeze({ ...value, imageOwner, sourceReference, parameters, presetSnapshot });
};

export const createProductTask = async ({ skillRoot, batchId, request, now, deliveryFolder }) => {
  const paths = getImageRevisionPaths(skillRoot);
  const source = resolveRevisionSourcePath(paths, request.sourcePath);
  const snapshot = await readRevisionSourceSnapshot(paths, source);
  const rootIdentity = await readProjectRootIdentity(paths);
  if (request.sourceSha256 !== snapshot.sha256 || request.sourceSize !== snapshot.size
    || request.projectRootIdentity !== rootIdentity) {
    throw Object.assign(new Error('选定参考图片已变化'), { code: 'REVISION_SOURCE_CHANGED' });
  }
  const imageId = request.imageId || createImageId();
  const draft = {
    taskVersion: 5, batchId, imageId, assetKey: request.assetKey, assetId: request.assetId,
    assetName: request.assetName, assetType: request.assetType,
    ...(deliveryFolder ? { deliveryFolder } : {}), parentImageId: request.parentImageId,
    sourcePath: source.relative, sourceSha256: snapshot.sha256, sourceSize: snapshot.size,
    projectRootIdentity: rootIdentity, basePrompt: request.basePrompt ?? '',
    revisionInstruction: productInstruction(request.revisionInstruction),
    ...(request.operation === 'prompt_redraw' ? { promptRedraw: request.promptRedraw, preparation: { status: 'preparing', source: '', promptFingerprint: '', diff: '', error: '' } } : {}),
    ...(request.targetSnapshot ? { targetSnapshot: request.targetSnapshot } : {}),
    ...(request.executionSnapshot ? { executionSnapshot: validateGalleryExecutionSnapshot(request.executionSnapshot) } : {}),
    operation: request.operation, outputPurpose: request.imageOwner.purpose,
    presetSnapshot: request.presetSnapshot ?? null, imageOwner: request.imageOwner,
    sourceReference: request.sourceReference, parameters: normalizeProductParameters(request.parameters),
    outputPath: makeRevisionOutputRelativePath({ ...request, imageId, deliveryFolder }), createdAt: now
  };
  draft.effectivePrompt = request.operation === 'prompt_redraw' ? '' : frozenPrompt(draft);
  return validateProductTask({ ...draft, inputFingerprint: productTaskFingerprint(draft) });
};
