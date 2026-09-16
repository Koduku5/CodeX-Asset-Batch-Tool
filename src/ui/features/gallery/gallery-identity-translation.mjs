export const translateGalleryStyleIdentity = (style) => ({
  galleryStyleId: style.galleryStyleId,
  imageFamilyId: style.imageAssetId,
  initialImageId: style.currentImageId ?? style.coverImageId ?? null,
  formalAssetId: style.assetId ?? null,
  creationSource: style.creationSource ?? null,
  firstFormalBinding: style.firstFormalBinding ?? null,
  currentImageSource: style.currentImageSource ?? null
});

export const translateGalleryImageIdentity = (style, asset, version) => {
  const identity = style ? translateGalleryStyleIdentity(style) : null;
  const formal = Boolean(identity?.formalAssetId) && style.assetType !== 'external';
  const unboundExternal = !formal && style?.assetType === 'external'
    && asset.storageAssetType === 'external';
  const boundExternal = Boolean(version.binding) && version.storageAssetType === 'external'
    && typeof version.storageAssetId === 'string';
  return {
    displayFormalAssetId: formal ? identity.formalAssetId : null,
    canImportFormalVersion: formal,
    bindExternalAssetId: unboundExternal ? asset.storageAssetId : null,
    unbindExternalAssetId: boundExternal ? version.storageAssetId : null,
    displayedImageSource: version.imageId === style?.currentImageId ? identity?.currentImageSource ?? null : null
  };
};
