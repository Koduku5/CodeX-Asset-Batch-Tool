import { GalleryServiceError } from './errors.mjs';
import { readStableCurrentPng } from './current-publication-images.mjs';
import { pngSnapshotsMatch, sameFileIdentity } from './publication-identity.mjs';

export const inspectCommittedCurrentOutput = async (projectRoot, target, journal) => {
  try {
    const committed = await readStableCurrentPng(projectRoot, target);
    return Object.freeze({
      disposition: pngSnapshotsMatch(committed.snapshot, journal.next.snapshot)
        && journal.publishedIdentity
        && sameFileIdentity(committed.identity, journal.publishedIdentity)
        ? 'owned'
        : 'unowned',
      identity: committed.identity
    });
  } catch (error) {
    if (error instanceof GalleryServiceError && error.code === 'GALLERY_PATH_MISSING') {
      return Object.freeze({ disposition: 'missing', identity: null });
    }
    if (error instanceof GalleryServiceError && [
      'GALLERY_CURRENT_OUTPUT_CONFLICT', 'GALLERY_PATH_UNSAFE', 'INVALID_GALLERY_IMAGE'
    ].includes(error.code)) {
      return Object.freeze({ disposition: 'unowned', identity: null });
    }
    throw error;
  }
};

const withoutGroup = (values, groupId) => Object.fromEntries(
  Object.entries(values ?? {}).filter(([key]) => key !== groupId)
);

export const withOwnedCurrentOutput = (currentState, groupId, identity) => {
  const unownedOutputByGroup = { ...(currentState.unownedOutputByGroup ?? {}) };
  delete unownedOutputByGroup[groupId];
  return {
    ...currentState,
    outputIdentityByGroup: {
      ...(currentState.outputIdentityByGroup ?? {}),
      [groupId]: identity
    },
    unownedOutputByGroup,
    missingOutputByGroup: withoutGroup(currentState.missingOutputByGroup, groupId),
    legacyUnsyncedOutputByGroup: withoutGroup(currentState.legacyUnsyncedOutputByGroup, groupId)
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
    missingOutputByGroup: withoutGroup(currentState.missingOutputByGroup, groupId),
    legacyUnsyncedOutputByGroup: {
      ...(currentState.legacyUnsyncedOutputByGroup ?? {}),
      [groupId]: imageId
    }
  };
};

export const withMissingCurrentOutput = (currentState, groupId, imageId) => ({
  ...currentState,
  outputIdentityByGroup: withoutGroup(currentState.outputIdentityByGroup, groupId),
  unownedOutputByGroup: withoutGroup(currentState.unownedOutputByGroup, groupId),
  missingOutputByGroup: {
    ...(currentState.missingOutputByGroup ?? {}),
    [groupId]: imageId
  },
  legacyUnsyncedOutputByGroup: withoutGroup(currentState.legacyUnsyncedOutputByGroup, groupId)
});
