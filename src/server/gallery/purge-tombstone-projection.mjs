import { fail } from './errors.mjs';

export const createPurgeTombstoneProjection = (recovery) => {
  const imageIds = new Set(recovery.purgedImageIds);
  const exclude = (loaded) => {
    const receipts = loaded instanceof Map ? loaded : loaded.receipts;
    for (const imageId of imageIds) receipts.delete(imageId);
    return loaded;
  };
  return Object.freeze({
    exclude,
    excludesStored: (stored) => !stored.receipts.some((receipt) => (
      imageIds.has(receipt.imageId)
    )),
    assertMutable: (imageId) => {
      if (imageIds.has(imageId)) {
        fail('GALLERY_IMAGE_PERMANENTLY_DELETED',
          `图库版本已被永久清理：${imageId}`, { status: 409 });
      }
    },
    has: (imageId) => imageIds.has(imageId)
  });
};

export const createRawReceiptLoader = ({ loadReceipts, assertRootIdentityUnchanged }) => (
  async (context, { includeOwnership = false } = {}) => {
    const checkpoint = () => assertRootIdentityUnchanged(context);
    await checkpoint();
    const loaded = await loadReceipts(context.projectRoot, context.paths, {
      beforeWrite: checkpoint,
      includeOwnership
    });
    await checkpoint();
    return context.purgeTombstones.exclude(loaded);
  }
);
