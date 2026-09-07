import { fail } from './errors.mjs';
import { installGalleryBlob } from './blob-store.mjs';
import { storeImmutableReceipt } from './gallery-index.mjs';
import { restoreStorageIdentity } from './lifecycle-state.mjs';
import { normalizeReceipt, receiptSourcePath } from './receipt-contracts.mjs';
import { assertProjectId, normalizeClock, findReceipt, imageGroupIdForReceipt, reviewStatus } from './service-contracts.mjs';

export const createGalleryReceiptRegistration = ({
  serializeWithCacheSafety,
  runWithRootCheckpoint,
  invalidateChangedRoot,
  readVerifiedPngImpl,
  assertRootIdentityUnchanged,
  reconcileAndCache,
  rebuildAndCache,
  clock,
  registrationFault
}) => {
  const registerReceipt = async ({ projectId, receipt } = {}) => {
    const id = assertProjectId(projectId);
    return serializeWithCacheSafety(id, async (prepared) => {
      return runWithRootCheckpoint(prepared, async ({ projectRoot }) => {
        invalidateChangedRoot(id, prepared);
        const verified = await readVerifiedPngImpl(projectRoot, receiptSourcePath(receipt));
        await assertRootIdentityUnchanged(prepared);
        const normalized = normalizeReceipt(receipt, {
          snapshot: verified.snapshot,
          fallbackCreatedAt: normalizeClock(clock)
        });
        const context = await reconcileAndCache(prepared,
          { allowStored: true, rejectPurgedImageId: normalized.imageId, registeringSourcePath: normalized.source.path });
        await assertRootIdentityUnchanged(context);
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
        const checkpoint = () => assertRootIdentityUnchanged(context);
        await checkpoint();
        await installGalleryBlob(
          projectRoot,
          normalized.source.path,
          normalized.source,
          { beforeWrite: checkpoint }
        );
        await checkpoint();
        await registrationFault('after_blob_install');
        const stored = await storeImmutableReceipt(
          projectRoot,
          context.paths,
          normalized,
          { beforeWrite: checkpoint }
        );
        await checkpoint();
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
    }, { invalidateOnError: true });
  };

  return { registerReceipt };
};
