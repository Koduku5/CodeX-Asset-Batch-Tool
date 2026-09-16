import assert from 'node:assert/strict';
import test from 'node:test';

import {
  translateGalleryImageIdentity,
  translateGalleryStyleIdentity
} from '../src/ui/features/gallery/gallery-identity-translation.mjs';

const imageId = `img-${'1'.repeat(64)}`;
const styleId = `style-${'3'.repeat(32)}`;
const version = (storageAssetId, storageAssetType, binding = null) => ({
  imageId, storageAssetId, storageAssetType, binding
});
const asset = (assetId, assetType, storageAssetId = assetId, storageAssetType = assetType) => ({
  assetId, assetType, storageAssetId, storageAssetType
});

test('gallery identity translation keeps formal, image-family, source, and mutation targets distinct', () => {
  const currentImageSource = {
    projectId: 'source-season', galleryStyleId: `style-${'4'.repeat(32)}`,
    imageId: `img-${'2'.repeat(64)}`, sha256: '5'.repeat(64)
  };
  const formalId = 'CHAR-009-EP2-S01';
  const externalId = 'external-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const style = { galleryStyleId: styleId, assetType: 'characters', assetId: formalId,
    imageAssetId: formalId, currentImageId: imageId, coverImageId: imageId, currentImageSource };
  const translatedStyle = translateGalleryStyleIdentity(style);
  assert.deepEqual([translatedStyle.galleryStyleId, translatedStyle.imageFamilyId,
    translatedStyle.initialImageId, translatedStyle.formalAssetId, translatedStyle.currentImageSource],
  [styleId, formalId, imageId, formalId, currentImageSource]);
  assert.deepEqual(translateGalleryImageIdentity(style,
    asset(formalId, 'characters', externalId, 'external'),
    version(externalId, 'external', { externalAssetKey: `external:${externalId}` })), {
    displayFormalAssetId: 'CHAR-009-EP2-S01',
    canImportFormalVersion: true,
    bindExternalAssetId: null,
    unbindExternalAssetId: externalId,
    displayedImageSource: currentImageSource
  });
});

test('gallery identity translation separates unbound imports from free visuals', () => {
  const externalAssetId = 'external-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const base = { galleryStyleId: styleId, assetId: null, currentImageId: imageId, coverImageId: imageId };
  const imported = translateGalleryImageIdentity(
    { ...base, assetType: 'external', imageAssetId: externalAssetId },
    asset(externalAssetId, 'external'), version(externalAssetId, 'external'));
  const free = translateGalleryImageIdentity(
    { ...base, assetType: 'characters', imageAssetId: styleId },
    asset(styleId, 'characters'), version(styleId, 'characters'));
  assert.deepEqual([imported.displayFormalAssetId, imported.bindExternalAssetId,
    imported.unbindExternalAssetId, imported.canImportFormalVersion],
  [null, externalAssetId, null, false]);
  assert.deepEqual([free.displayFormalAssetId, free.bindExternalAssetId,
    free.unbindExternalAssetId, free.canImportFormalVersion], [null, null, null, false]);
});
