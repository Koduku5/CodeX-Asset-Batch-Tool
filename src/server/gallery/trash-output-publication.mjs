const applyDeliveryResult = (state, groupId, currentImageId, publication) => {
  delete state.outputIdentityByGroup[groupId];
  delete state.unownedOutputByGroup[groupId];
  delete state.missingOutputByGroup[groupId];
  delete state.legacyUnsyncedOutputByGroup[groupId];
  if (publication?.disposition === 'published') {
    state.outputIdentityByGroup[groupId] = publication.identity;
  } else if (publication?.disposition === 'unowned') {
    state.unownedOutputByGroup[groupId] = currentImageId;
    state.legacyUnsyncedOutputByGroup[groupId] = currentImageId;
  } else if (publication?.disposition === 'missing') {
    state.missingOutputByGroup[groupId] = currentImageId;
  }
};

export const publishDeletedAssetOutputs = async ({
  context,
  rawReceipts,
  outputByGroup,
  outputOwnershipByGroup,
  deletionId,
  replaceOutputMirrorFromBlob,
  removeOutputMirrorIfOwned
}) => {
  const deliveryState = {
    outputIdentityByGroup: { ...(context.index.outputIdentityByGroup ?? {}) },
    unownedOutputByGroup: { ...(context.index.unownedOutputByGroup ?? {}) },
    missingOutputByGroup: { ...(context.index.missingOutputByGroup ?? {}) },
    legacyUnsyncedOutputByGroup: {
      ...(context.index.legacyUnsyncedOutputByGroup ?? {})
    }
  };
  for (const [groupId, outputPath] of Object.entries(outputByGroup)) {
    const currentImageId = context.index.currentByGroup[groupId] ?? null;
    const currentReceipt = currentImageId
      ? context.index.receipts.find((receipt) => receipt.imageId === currentImageId)
      : null;
    const ownership = outputOwnershipByGroup[groupId] ?? null;
    if (!currentReceipt) {
      delete deliveryState.outputIdentityByGroup[groupId];
      delete deliveryState.unownedOutputByGroup[groupId];
      delete deliveryState.missingOutputByGroup[groupId];
      delete deliveryState.legacyUnsyncedOutputByGroup[groupId];
      if (!ownership) continue;
      await removeOutputMirrorIfOwned(context, outputPath, [{
        snapshot: rawReceipts.get(ownership.imageId)?.source,
        identity: ownership.identity
      }]);
      continue;
    }
    if ((currentReceipt.outputPurpose ?? 'primary') !== 'primary') continue;
    if (!ownership && (deliveryState.outputIdentityByGroup[groupId]
      || deliveryState.unownedOutputByGroup[groupId] === currentImageId)) continue;
    const publication = await replaceOutputMirrorFromBlob(
      context,
      currentReceipt,
      ownership ? [{
        snapshot: rawReceipts.get(ownership.imageId)?.source,
        identity: ownership.identity
      }] : [],
      outputPath,
      { deletionId, groupId }
    );
    applyDeliveryResult(deliveryState, groupId, currentImageId, publication);
  }
  return deliveryState;
};
