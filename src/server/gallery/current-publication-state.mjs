import { GalleryServiceError } from './errors.mjs';
import { assertExpectedCurrentPng } from './current-publication-images.mjs';
import { sameFileIdentity } from './publication-identity.mjs';

export const committedCurrentOutputOwned = async (projectRoot, target, journal) => {
  try {
    const committed = await assertExpectedCurrentPng(
      projectRoot, target, journal.next.snapshot, '已提交输出主图'
    );
    return Boolean(journal.publishedIdentity
      && sameFileIdentity(committed.identity, journal.publishedIdentity));
  } catch (error) {
    if (error instanceof GalleryServiceError && [
      'GALLERY_CURRENT_OUTPUT_CONFLICT',
      'GALLERY_PATH_MISSING',
      'GALLERY_PATH_UNSAFE'
    ].includes(error.code)) return false;
    throw error;
  }
};

export const withOwnedCurrentOutput = (currentState, groupId, imageId, identity) => {
  const unownedOutputByGroup = { ...(currentState.unownedOutputByGroup ?? {}) };
  delete unownedOutputByGroup[groupId];
  return {
    ...currentState,
    outputIdentityByGroup: {
      ...(currentState.outputIdentityByGroup ?? {}),
      [groupId]: identity
    },
    unownedOutputByGroup,
    legacyUnsyncedOutputByGroup: Object.fromEntries(
      Object.entries(currentState.legacyUnsyncedOutputByGroup ?? {})
        .filter(([key, value]) => key !== groupId || value !== imageId)
    )
  };
};

export const withUnownedCurrentOutput = (currentState, groupId, imageId) => {
  const outputIdentityByGroup = { ...(currentState.outputIdentityByGroup ?? {}) };
  delete outputIdentityByGroup[groupId];
  return {
    ...currentState,
    outputIdentityByGroup,
    unownedOutputByGroup: {
      ...(currentState.unownedOutputByGroup ?? {}),
      [groupId]: imageId
    },
    legacyUnsyncedOutputByGroup: {
      ...(currentState.legacyUnsyncedOutputByGroup ?? {}),
      [groupId]: imageId
    }
  };
};
