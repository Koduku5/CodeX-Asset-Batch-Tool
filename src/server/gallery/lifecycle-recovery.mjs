import { completeLifecyclePublication } from './lifecycle-publication.mjs';

export const cleanupDeletedSources = async ({
  context,
  receipts,
  entry,
  checkpoint,
  removeOwnedPng
}) => {
  if (!entry) return;
  const liveSourcePaths = new Set(context.index.receipts.map((receipt) => receipt.source.path));
  for (const version of entry.versions) {
    const receipt = receipts.get(version.imageId);
    if (!receipt || liveSourcePaths.has(receipt.source.path) || !version.sourceIdentity) continue;
    try {
      await removeOwnedPng(context, receipt.source.path, receipt.source, version.sourceIdentity);
      await checkpoint();
    } catch (error) {
      if (!['GALLERY_IMAGE_NOT_FOUND', 'GALLERY_PATH_MISSING'].includes(error?.code)) throw error;
    }
  }
};

const repairLifecycleOutputs = async ({
  context,
  receipts,
  checkpoint,
  replaceOutputMirrorFromBlob,
  removeOutputMirrorIfOwned,
  publication
}) => {
  const { index, lifecycle } = context;
  for (const [assetKey, groupId] of Object.entries(index.primaryGroupByAsset)) {
    const currentImageId = index.currentByGroup[groupId];
    const currentReceipt = index.receipts.find((receipt) => receipt.imageId === currentImageId);
    const outputPath = index.outputByGroup[groupId];
    if (!currentReceipt || !outputPath
      || index.legacyUnsyncedOutputByGroup?.[groupId] === currentImageId) continue;
    const replaceableSnapshots = [];
    for (const entry of lifecycle.trash.entries) {
      const ownership = publication?.outputOwnershipByGroup[groupId]
        ?? entry.outputOwnershipByGroup[groupId];
      if (ownership) {
        const raw = receipts.get(ownership.imageId);
        if (raw) replaceableSnapshots.push({
          snapshot: raw.source,
          identity: ownership.identity
        });
      }
    }
    if (replaceableSnapshots.length === 0 && publication?.operation !== 'restore') continue;
    await replaceOutputMirrorFromBlob(
      context,
      currentReceipt,
      replaceableSnapshots,
      outputPath,
      { deletionId: publication.deletionId, groupId }
    );
    await checkpoint();
  }
  const livePrimaryGroups = new Set(Object.values(index.primaryGroupByAsset));
  for (const entry of lifecycle.trash.entries) {
    for (const [groupId, outputPath] of Object.entries(entry.outputByGroup)) {
      if (livePrimaryGroups.has(groupId)) continue;
      const ownership = publication?.outputOwnershipByGroup[groupId]
        ?? entry.outputOwnershipByGroup[groupId];
      if (!ownership) continue;
      const ownedSnapshots = ownership ? [{
        snapshot: receipts.get(ownership.imageId)?.source,
        identity: ownership.identity
      }] : [];
      await removeOutputMirrorIfOwned(context, outputPath, ownedSnapshots);
      await checkpoint();
    }
  }
};

export const completeLifecycleRecovery = async ({
  context,
  receipts,
  publication,
  checkpoint,
  replaceOutputMirrorFromBlob,
  removeOutputMirrorIfOwned,
  removeOwnedPng
}) => {
  if (!publication) return;
  await repairLifecycleOutputs({
    context,
    receipts,
    checkpoint,
    replaceOutputMirrorFromBlob,
    removeOutputMirrorIfOwned,
    publication
  });
  if (publication.operation === 'delete') {
    await cleanupDeletedSources({
      context,
      receipts,
      entry: context.lifecycle.trash.entries.find((item) => (
        item.deletionId === publication.deletionId
      )),
      checkpoint,
      removeOwnedPng
    });
  }
  await completeLifecyclePublication(
    context.projectRoot,
    context.paths,
    publication.deletionId,
    { beforeWrite: checkpoint }
  );
};
