import path from 'node:path';
import { assertSafeOutputPath, canonicalSha256, hasExactKeys, readJsonFile, writeJsonAtomic } from '../pipeline_runtime.mjs';
import { withImagegenPoolTransaction } from '../imagegen-pool-transaction.mjs';
import { ensureImageRevisionCache, getImageRevisionPaths } from './paths.mjs';
import { REVISION_BATCH_ID_PATTERN } from './constants.mjs';
import { validateImageRevisionQueueItem } from './queue-contracts.mjs';
import { normalizeProductParameters, productInstruction } from './product-contracts.mjs';
import { getImageDerivationPreset, validateImageDerivationPresetSnapshot } from './derivation-presets.mjs';
import { validateGalleryExecutionSnapshot } from '../../../../src/shared/gallery-execution-contract.mjs';

const empty = () => ({ version: 1, batches: [] });
const storePath = (paths) => path.join(paths.revisionCacheDir, 'derivation-batches.v1.json');
const styleId = (id) => typeof id === 'string' && /^style-[a-f0-9]{32}$/u.test(id);
const imageId = (id) => typeof id === 'string' && /^img-[a-f0-9]{64}$/u.test(id);
const text = (value, max = 65536) => typeof value === 'string' && value.trim().length > 0 && value.length <= max && !value.includes('\0');
function validateRequest(request) {
  const saved = request.presetSnapshot ? validateImageDerivationPresetSnapshot(request.presetSnapshot) : null;
  if (request.executionSnapshot) validateGalleryExecutionSnapshot(request.executionSnapshot);
  if (!hasExactKeys(request, ['items', 'instruction', 'parameters', 'presetId', ...(saved ? ['presetSnapshot'] : []),
    ...(request.executionSnapshot ? ['executionSnapshot'] : [])])
    || productInstruction(request.instruction) !== request.instruction
    || canonicalSha256(normalizeProductParameters(request.parameters)) !== canonicalSha256(request.parameters)
    || (saved ? saved.kind !== 'saved-preset' || saved.id !== request.presetId
      || saved.instruction.trim() !== request.instruction || saved.aspectRatio !== request.parameters.aspectRatio
      : request.presetId !== null && getImageDerivationPreset(request.presetId).id !== request.presetId)) throw new Error('衍生需求参数无效');
  for (const item of request.items) {
    if (!hasExactKeys(item, ['source', 'target'])) throw new Error('衍生需求项无效');
    const source = item.source;
    if (!(hasExactKeys(source, ['imageId']) && imageId(source.imageId))
      && !(hasExactKeys(source, source?.productId === undefined ? ['galleryStyleId'] : ['galleryStyleId', 'productId'])
        && styleId(source.galleryStyleId) && (source.productId === undefined || /^grp-[a-f0-9]{64}$/u.test(source.productId)))) throw new Error('衍生参考关系无效');
    const target = item.target;
    if (target !== null && (request.presetId !== null || !text(target?.identityInstruction)
      || !(target.kind === 'existing' && hasExactKeys(target, ['kind', 'galleryStyleId', 'identityInstruction']) && styleId(target.galleryStyleId))
        && !(target.kind === 'free' && hasExactKeys(target, ['kind', 'name', 'description', 'identityInstruction']) && text(target.name, 500) && text(target.description)))) throw new Error('衍生目标无效');
  }
}
export function validateDerivationBatchStore(value) {
  if (!hasExactKeys(value, ['version', 'batches']) || value.version !== 1 || !Array.isArray(value.batches)) throw new Error('衍生需求记录无效');
  const ids = new Set();
  for (const batch of value.batches) {
    if (!hasExactKeys(batch, ['batchId', 'projectRootIdentity', 'requestFingerprint', 'request', 'state', 'createdAt', 'updatedAt', 'items'])
      || !REVISION_BATCH_ID_PATTERN.test(batch.batchId) || ids.has(batch.batchId)
      || typeof batch.projectRootIdentity !== 'string' || !batch.projectRootIdentity || !/^[a-f0-9]{64}$/u.test(batch.requestFingerprint)
      || !['running', 'paused', 'cancelled'].includes(batch.state)
      || !Number.isFinite(Date.parse(batch.createdAt)) || !Number.isFinite(Date.parse(batch.updatedAt))
      || !Array.isArray(batch.items) || !batch.items.length || batch.items.length > 10000
      || !Array.isArray(batch.request?.items) || batch.request.items.length !== batch.items.length) throw new Error('衍生批次记录无效');
    ids.add(batch.batchId);
    validateRequest(batch.request);
    if (canonicalSha256(batch.request) !== batch.requestFingerprint) throw new Error('衍生需求指纹已变化');
    for (const [index, item] of batch.items.entries()) {
      const demand = batch.request.items[index];
      if (!hasExactKeys(item, ['itemId', 'sourceLabel', 'targetLabel', 'selectedImageId', 'frozen', 'error'])
        || item.itemId !== canonicalSha256(['derivation-demand', batch.batchId, index]).slice(0, 32)
        || typeof item.sourceLabel !== 'string' || typeof item.targetLabel !== 'string'
        || (item.selectedImageId !== null && !/^img-[a-f0-9]{64}$/u.test(item.selectedImageId))
        || typeof item.error !== 'string') throw new Error('衍生需求项无效');
      if (demand.source.imageId && item.selectedImageId !== demand.source.imageId) throw new Error('明确选择的参考版本已变化');
      if (item.frozen !== null) {
        const frozen = validateImageRevisionQueueItem(item.frozen);
        if (frozen.taskVersion !== 5 || frozen.operation !== 'derivation' || frozen.batchId !== batch.batchId
          || frozen.projectRootIdentity !== batch.projectRootIdentity || frozen.sourceReference.imageId !== item.selectedImageId
          || frozen.revisionInstruction !== batch.request.instruction || canonicalSha256(frozen.parameters) !== canonicalSha256(batch.request.parameters)
          || (frozen.presetSnapshot?.id ?? null) !== batch.request.presetId
          || batch.request.presetSnapshot && canonicalSha256(frozen.presetSnapshot) !== canonicalSha256(batch.request.presetSnapshot)
          || canonicalSha256(frozen.executionSnapshot ?? null) !== canonicalSha256(batch.request.executionSnapshot ?? null)
          || demand.source.galleryStyleId && frozen.sourceReference.galleryStyleId !== demand.source.galleryStyleId
          || demand.source.productId && frozen.sourceReference.productId !== demand.source.productId
          || demand.target === null && frozen.targetSnapshot
          || demand.target !== null && (!frozen.targetSnapshot || frozen.targetSnapshot.identityInstruction !== demand.target.identityInstruction
            || demand.target.kind === 'existing' && frozen.targetSnapshot.galleryStyleId !== demand.target.galleryStyleId
            || demand.target.kind === 'free' && (frozen.targetSnapshot.name !== demand.target.name || frozen.targetSnapshot.description !== demand.target.description))) throw new Error('衍生冻结任务身份不一致');
      }
    }
  }
  return value;
}

export async function readDerivationBatches(rootOrPaths) {
  const paths = typeof rootOrPaths === 'string' ? getImageRevisionPaths(rootOrPaths) : rootOrPaths;
  const file = storePath(paths);
  await assertSafeOutputPath(paths.skillRoot, file);
  return validateDerivationBatchStore(await readJsonFile(file, { fallback: empty(), label: '衍生需求', retries: 2 }));
}

export async function withDerivationBatches(rootOrPaths, operation) {
  const paths = typeof rootOrPaths === 'string' ? getImageRevisionPaths(rootOrPaths) : rootOrPaths;
  await ensureImageRevisionCache(paths);
  return withImagegenPoolTransaction({
    lockPath: path.join(paths.revisionCacheDir, '.derivation-batches.lock'),
    lock: { kind: 'derivation_batch_control', key: 'batches', leaseMode: 'transient' },
    acquireTimeoutMessage: '衍生批次正在更新，请稍后重试', releaseTimeoutMessage: '衍生批次更新收尾失败',
    operation: async () => {
      const store = await readDerivationBatches(paths);
      const save = () => writeJsonAtomic(storePath(paths), validateDerivationBatchStore(store));
      return operation(store, save);
    }
  });
}

export const derivationExecutionAllowed = (store, batchId) => {
  const owner = store.batches.find((batch) => batch.batchId === batchId);
  return !owner || owner.state === 'running';
};

// Controls and new claims share this lock. Already acquired work retains its
// existing settlement/recovery path; a stopped batch cannot acquire more work.
export const withDerivationClaimAdmission = async (paths, batchId, operation) => {
  const observed = await readDerivationBatches(paths);
  if (!observed.batches.some((batch) => batch.batchId === batchId)) return operation();
  return withDerivationBatches(paths, (store) => {
    if (!derivationExecutionAllowed(store, batchId)) {
      const error = new Error('衍生批次已暂停或取消');
      error.code = 'DERIVATION_BATCH_STOPPED';
      throw error;
    }
    return operation();
  });
};

export function assertDerivationQueueMatches(store, queue) {
  for (const batch of store.batches) {
    const expected = new Map(batch.items.filter((item) => item.frozen).map((item) => [item.frozen.imageId, item.frozen]));
    for (const queued of queue.items.filter((item) => item.batchId === batch.batchId)) {
      if (!expected.has(queued.imageId) || canonicalSha256(queued) !== canonicalSha256(expected.get(queued.imageId))) throw new Error('衍生队列包含未授权或已变化的冻结任务');
    }
  }
}
