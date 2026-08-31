export const trashEntryDto = (entry, receipts) => {
  const identityVersions = entry.versions;
  const imageIds = identityVersions.map((version) => version.imageId);
  const versions = imageIds.map((imageId) => receipts.get(imageId)).filter(Boolean);
  return Object.freeze({
    deletionId: entry.deletionId,
    scope: entry.scope,
    imageIds: Object.freeze(imageIds),
    previewImageId: versions[0]?.imageId ?? null,
    assetId: entry.assetId,
    assetName: entry.assetName,
    assetType: entry.assetType,
    originKinds: Object.freeze([...new Set(versions.map((receipt) => receipt.originKind))]),
    versionCount: versions.length,
    descendantCount: Math.max(0, imageIds.length - 1),
    deletedAt: entry.deletedAt,
    purgeAt: entry.purgeAt,
    canRestore: identityVersions.length > 0 && versions.length === identityVersions.length,
    versions: Object.freeze(identityVersions.map((version) => Object.freeze({
      imageId: version.imageId,
      versionId: version.versionId,
      assetKey: version.assetKey,
      groupId: version.groupId,
      purpose: version.purpose,
      parentImageId: version.parentImageId,
      sourceImageId: version.sourceImageId,
      wasCurrent: version.wasCurrent
    })))
  });
};
