import { lstat, readFile } from 'node:fs/promises';

import { getImageRevisionPaths } from '../../../engine/scripts/lib/image-revision/paths.mjs';
import { readImageRevisionProgress } from '../../../engine/scripts/lib/image-revision/progress-contracts.mjs';
import { readImageRevisionQueue } from '../../../engine/scripts/lib/image-revision/queue-store.mjs';
import { readDerivationBatches } from '../../../engine/scripts/lib/image-revision/derivation-batch-store.mjs';
import { screenplayStoragePaths } from '../../../engine/scripts/lib/project-storage-layout.mjs';
import { resolveProjectScreenplayRoot } from '../project-storage/layout.mjs';
import { fail } from './errors.mjs';
import { assertSafePath } from './path-safety.mjs';
import { makeAssetKey } from './receipt-contracts.mjs';
import { SHEET_TO_TYPE } from './constants.mjs';

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

const isPendingExternalRegistrationQueue = (queue) => queue !== null
  && queue?.version === 4
  && queue.registrationPendingBuild === true
  && Array.isArray(queue.items)
  && queue.items.length === 0
  && queue.assetRegistration?.version === 1
  && queue.assetRegistration?.source === 'external-workbook'
  && SHA256_PATTERN.test(String(queue.assetRegistration?.sha256 ?? ''));

export const createGalleryMutationGuard = ({ assertRootIdentityUnchanged }) => {
  const readOptionalRuntimeJson = async (context, target, label) => {
    let info;
    try {
      info = await lstat(target);
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
    await assertSafePath(context.projectRoot, target, { type: 'file' });
    if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > 128 * 1024 * 1024) {
      throw new Error(`${label}文件大小或类型无效`);
    }
    const raw = await readFile(target, 'utf8');
    if (Buffer.byteLength(raw, 'utf8') !== info.size) throw new Error(`${label}读取期间发生变化`);
    return JSON.parse(raw);
  };

  return async (context, imageIds) => {
    const selected = imageIds instanceof Set ? imageIds : new Set(imageIds);
    if (!selected.size) return;
    const selectedAssetKeys = new Set(context.index.receipts
      .filter((receipt) => selected.has(receipt.imageId))
      .map((receipt) => receipt.assetKey));
    let queue;
    let progress;
    let demands;
    try {
      const paths = getImageRevisionPaths(context.projectRoot);
      // A cancelled demand forbids subsequent claims. Read it before progress
      // so an admitted claim cannot be hidden by a later cancellation snapshot.
      demands = await readDerivationBatches(paths);
      [queue, progress] = await Promise.all([
        readImageRevisionQueue(paths),
        readImageRevisionProgress(paths)
      ]);
    } catch (error) {
      fail('GALLERY_ACTIVITY_UNAVAILABLE', '无法确认图库任务占用状态，已停止结构变更', {
        status: 503,
        cause: error
      });
    }
    const terminal = new Set(['completed', 'failed']);
    const cancelled = new Set(demands.batches.filter((batch) => batch.state === 'cancelled').map((batch) => batch.batchId));
    const conflicting = queue.items.find((item) => {
      const state = progress.items[item.imageId];
      if (cancelled.has(item.batchId) && !['generating', 'claim_pending'].includes(state?.status)) return false;
      if (state && terminal.has(state.status)) return false;
      if (selected.has(item.sourceReference?.imageId ?? item.parentImageId)) return true;
      return item.promptRedraw?.referenceSnapshots?.some((reference) => selected.has(reference.imageId));
    });
    const selectedByDemand = demands.batches.some((batch) => batch.state !== 'cancelled'
      && batch.items.some((item) => selected.has(item.selectedImageId)
        && (!item.frozen || !terminal.has(progress.items[item.frozen.imageId]?.status))));
    if (conflicting || selectedByDemand) {
      fail('GALLERY_IMAGE_IN_USE', '图片正在被返修、Prompt 重绘或衍生批次使用，任务结束后才能变更', {
        status: 409
      });
    }
    try {
      const screenplayRoot = await resolveProjectScreenplayRoot(context.projectRoot);
      const storage = screenplayStoragePaths(screenplayRoot);
      const [generationQueue, generationProgress] = await Promise.all([
        readOptionalRuntimeJson(context, storage.imageQueue, '出图队列'),
        readOptionalRuntimeJson(context, storage.imageProgress, '出图进度')
      ]);
      if (generationQueue !== null || generationProgress !== null) {
        const pendingExternalRegistration = generationProgress === null
          && isPendingExternalRegistrationQueue(generationQueue);
        if (!pendingExternalRegistration && (!generationQueue || !generationProgress
          || !Array.isArray(generationQueue.items)
          || generationProgress.items === null
          || typeof generationProgress.items !== 'object'
          || Array.isArray(generationProgress.items))) {
          throw new Error('普通出图队列或进度结构无效');
        }
        const activeGeneration = pendingExternalRegistration ? null : generationQueue.items.find((item) => {
          const state = generationProgress.items[item?.key];
          if (!state || (state.status !== 'generating' && state.transition === undefined)) return false;
          const assetType = SHEET_TO_TYPE[item?.sheetName];
          return assetType && selectedAssetKeys.has(makeAssetKey(assetType, item.assetId));
        });
        if (activeGeneration) {
          fail('GALLERY_IMAGE_IN_USE', '该资产正在普通出图会话中生成或落库，安全收尾后才能变更图库', {
            status: 409
          });
        }
      }
      await assertRootIdentityUnchanged(context);
    } catch (error) {
      if (error?.code === 'GALLERY_IMAGE_IN_USE') throw error;
      fail('GALLERY_ACTIVITY_UNAVAILABLE', '无法确认普通出图任务占用状态，已停止结构变更', {
        status: 503,
        cause: error
      });
    }
  };
};
