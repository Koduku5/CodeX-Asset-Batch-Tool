import { fail } from './errors.mjs';
import { installGalleryBlob } from './blob-store.mjs';
import { storeImmutableReceipt } from './gallery-index.mjs';
import { restoreStorageIdentity } from './lifecycle-state.mjs';
import { normalizeReceipt, receiptSourcePath } from './receipt-contracts.mjs';
import { normalizeClock, findReceipt, imageGroupIdForReceipt, reviewStatus } from './service-contracts.mjs';

export const createGalleryReceiptRegistration = ({
  projectOperations,
  readVerifiedPngImpl,
  rebuildAndCache,
  clock,
  registrationFault
}) => {
  const registerReceipt = async ({ projectId, receipt } = {}) => {
    return projectOperations.change(projectId, async ({ id, projectRoot, checkpoint, reconcile }) => {
        const verified = await readVerifiedPngImpl(projectRoot, receiptSourcePath(receipt));
        await checkpoint();
        const normalized = normalizeReceipt(receipt, {
          snapshot: verified.snapshot,
          fallbackCreatedAt: normalizeClock(clock)
        });
        const context = await reconcile(
          { allowStored: true, rejectPurgedImageId: normalized.imageId, registeringSourcePath: normalized.source.path });
        await checkpoint(context);
        context.purgeTombstones.assertMutable(normalized.imageId);
        if (normalized.parentImageId) {
          const parent = findReceipt(context.index, normalized.parentImageId);
          if (![parent.storageAssetKey, parent.assetKey].includes(normalized.assetKey)) {
            fail('GALLERY_PARENT_MISMATCH', '返修版本与父版本不属于同一资产', { status: 409 });
          }
          if (normalized.originKind === 'revision'
            && parent.groupId !== imageGroupIdForReceipt(normalized)) {
            fail('GALLERY_PARENT_GROUP_MISMATCH', '返修版本与父版本不属于同一图片组', {
              status: 409
            });
          }
        }
        const commitCheckpoint = () => checkpoint(context);
        await commitCheckpoint();
        await installGalleryBlob(
          projectRoot,
          normalized.source.path,
          normalized.source,
          { beforeWrite: commitCheckpoint }
        );
        await commitCheckpoint();
        await registrationFault('after_blob_install');
        const stored = await storeImmutableReceipt(
          projectRoot,
          context.paths,
          normalized,
          { beforeWrite: commitCheckpoint }
        );
        await commitCheckpoint();
        await registrationFault('after_receipt_store');
        const receipts = new Map(context.index.receipts.map((item) => [
          item.imageId, restoreStorageIdentity(item)
        ]));
        receipts.set(stored.imageId, stored);
        const advanceDerivedImageId = normalized.outputPurpose === 'primary' ? null : normalized.imageId;
        const next = await rebuildAndCache(
          context, receipts, normalizeClock(clock), { advanceDerivedImageId }
        );
        await registrationFault('after_group_store');
        const groupId = imageGroupIdForReceipt(normalized);
        return {
          version: 2,
          projectId: id,
          imageId: normalized.imageId,
          assetId: normalized.assetId,
          groupId,
          purpose: normalized.outputPurpose,
          currentVersionId: groupId ? next.index.currentByGroup[groupId] : null,
          currentImageId: next.index.currentByAsset[normalized.assetKey],
          reviewStatus: reviewStatus(normalized, next.index)
        };
    });
  };

  return { registerReceipt };
};
