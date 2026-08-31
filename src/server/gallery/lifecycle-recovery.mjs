import { completeLifecyclePublication } from './lifecycle-publication.mjs';
import { galleryNamespaceKey } from './stable-output-paths.mjs';

export const cleanupDeletedSources = async ({
  context,
  receipts,
  entry,
  checkpoint,
  removeOwnedPng
}) => {
  if (!entry) return;
  const liveSourcePaths = new Set(context.index.receipts.map((receipt) => (
    galleryNamespaceKey(receipt.source.path)
  )));
  for (const version of entry.versions) {
    const receipt = receipts.get(version.imageId);
    if (!receipt
      || liveSourcePaths.has(galleryNamespaceKey(receipt.source.path))
      || !version.sourceIdentity) continue;
    try {
      await removeOwnedPng(context, receipt.source.path, receipt.source, version.sourceIdentity);
      await checkpoint();
    } catch (error) {
      if (![
        'ENOENT', 'GALLERY_IMAGE_NOT_FOUND', 'GALLERY_PATH_MISSING',
        'GALLERY_IMAGE_CHANGED', 'INVALID_GALLERY_IMAGE'
      ].includes(error?.code)) throw error;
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
  const deliveryState = {
    outputIdentityByGroup: { ...(index.outputIdentityByGroup ?? {}) },
    unownedOutputByGroup: { ...(index.unownedOutputByGroup ?? {}) },
    missingOutputByGroup: { ...(index.missingOutputByGroup ?? {}) },
    legacyUnsyncedOutputByGroup: { ...(index.legacyUnsyncedOutputByGroup ?? {}) }
  };
  const entry = lifecycle.trash.entries.find((item) => (
    item.deletionId === publication.deletionId
  ));
  for (const [assetKey, groupId] of Object.entries(index.primaryGroupByAsset)) {
    const currentImageId = index.currentByGroup[groupId];
    const currentReceipt = index.receipts.find((receipt) => receipt.imageId === currentImageId);
    const outputPath = index.outputByGroup[groupId];
    if (!currentReceipt || !outputPath) continue;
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
    const affected = Boolean(entry?.outputByGroup?.[groupId]
      || publication.restore?.previousCurrentByGroup?.[groupId]);
    if (!affected || deliveryState.outputIdentityByGroup[groupId]) continue;
    if (deliveryState.unownedOutputByGroup[groupId] === currentImageId
      && replaceableSnapshots.length === 0
      && publication.output?.groupId !== groupId) continue;
    const result = await replaceOutputMirrorFromBlob(
      context,
      currentReceipt,
      replaceableSnapshots,
      outputPath,
      { deletionId: publication.deletionId, groupId }
    );
    delete deliveryState.outputIdentityByGroup[groupId];
    delete deliveryState.unownedOutputByGroup[groupId];
    delete deliveryState.missingOutputByGroup[groupId];
    delete deliveryState.legacyUnsyncedOutputByGroup[groupId];
    if (result.disposition === 'published') {
      deliveryState.outputIdentityByGroup[groupId] = result.identity;
    } else if (result.disposition === 'unowned') {
      deliveryState.unownedOutputByGroup[groupId] = currentImageId;
      deliveryState.legacyUnsyncedOutputByGroup[groupId] = currentImageId;
    } else if (result.disposition === 'missing') {
      deliveryState.missingOutputByGroup[groupId] = currentImageId;
    }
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
  return deliveryState;
};

export const completeLifecycleRecovery = async ({
  context,
  receipts,
  publication,
  checkpoint,
  replaceOutputMirrorFromBlob,
  removeOutputMirrorIfOwned,
  removeOwnedPng,
  persistDeliveryState = null
}) => {
  if (!publication) return;
  if (publication.ownedRemoval) {
    await removeOwnedPng(
      context,
      publication.ownedRemoval.targetPath,
      publication.ownedRemoval.expectedSnapshot,
      publication.ownedRemoval.expectedIdentity
    );
    await checkpoint();
  }
  const deliveryState = await repairLifecycleOutputs({
    context,
    receipts,
    checkpoint,
    replaceOutputMirrorFromBlob,
    removeOutputMirrorIfOwned,
    publication
  });
  if (persistDeliveryState) await persistDeliveryState(deliveryState);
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
