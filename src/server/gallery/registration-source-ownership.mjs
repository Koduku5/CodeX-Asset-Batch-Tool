import { observeExpectedPngIdentity } from './gallery-output-observation.mjs';
import { writeJsonAtomic } from './persistence.mjs';
import { sameFileAcrossRename, sameFileIdentity } from './publication-identity.mjs';

export const matchesReceiptSourceIdentity = (receipt, savedIdentity, observedIdentity) => (
  sameFileIdentity(savedIdentity, observedIdentity)
  || (receipt.storageSource?.path && receipt.storageSource.path !== receipt.source.path
    && sameFileAcrossRename(savedIdentity, observedIdentity))
);

export const observeReceiptSource = (projectRoot, receipt) => (
  observeExpectedPngIdentity(projectRoot, receipt.source.path, receipt.source)
);

export const persistCreatedReceiptSourceOwnership = async ({
  projectRoot,
  paths,
  receipt,
  currentState,
  sourceBeforeStore,
  beforeWrite
}) => {
  const sourceAfterStore = await observeReceiptSource(projectRoot, receipt);
  const exactOwnedSource = sourceBeforeStore.identity && sourceAfterStore.identity
    && sameFileIdentity(sourceBeforeStore.identity, sourceAfterStore.identity);
  const handoffState = currentState ?? {
    version: 1,
    updatedAt: null,
    currentByAsset: {},
    primaryGroupByAsset: {},
    currentByGroup: {},
    outputByGroup: {},
    legacyUnsyncedOutputByGroup: {},
    outputIdentityByGroup: {},
    unownedOutputByGroup: {},
    missingOutputByGroup: {},
    sourceIdentityByImageId: {},
    unownedSourceImageIds: [],
    approvedImageIds: [],
    restoredHistoryImageIds: []
  };
  const sourceIdentityByImageId = { ...(handoffState.sourceIdentityByImageId ?? {}) };
  const unownedSourceImageIds = new Set(handoffState.unownedSourceImageIds ?? []);
  if (exactOwnedSource) {
    sourceIdentityByImageId[receipt.imageId] = sourceAfterStore.identity;
    unownedSourceImageIds.delete(receipt.imageId);
  } else {
    delete sourceIdentityByImageId[receipt.imageId];
    unownedSourceImageIds.add(receipt.imageId);
  }
  await writeJsonAtomic(projectRoot, paths.current, {
    ...handoffState,
    sourceIdentityByImageId,
    unownedSourceImageIds: [...unownedSourceImageIds].sort()
  }, { beforeWrite });
};

export const rebuildReceiptSourceOwnership = async ({ projectRoot, receipts, saved, publishedSources = new Map() }) => {
  const sourceIdentityByImageId = {};
  const unownedSourceImageIds = new Set(saved?.unownedSourceImageIds ?? []);
  const savedSourceIdentities = saved?.sourceIdentityByImageId ?? {};
  for (const receipt of receipts.values()) {
    const observed = await observeReceiptSource(projectRoot, receipt);
    const savedIdentity = savedSourceIdentities[receipt.imageId] ?? null;
    // Accept the executor's durable identity on first handoff, never the identity
    // of whichever same-byte file happens to occupy the path at first read.
    const firstProductPublication = receipt.imageOwner
      && !saved?.currentByGroup?.[receipt.groupId]
      && !saved?.outputByGroup?.[receipt.groupId]
      && !saved?.unownedOutputByGroup?.[receipt.groupId]
      && !saved?.missingOutputByGroup?.[receipt.groupId]
      && !saved?.unownedSourceImageIds?.includes(receipt.imageId);
    if (observed.identity && ((savedIdentity
      && matchesReceiptSourceIdentity(receipt, savedIdentity, observed.identity))
      || (!savedIdentity && firstProductPublication
        && matchesReceiptSourceIdentity(receipt, publishedSources.get(receipt.imageId), observed.identity)))) {
      sourceIdentityByImageId[receipt.imageId] = observed.identity;
      unownedSourceImageIds.delete(receipt.imageId);
    } else {
      unownedSourceImageIds.add(receipt.imageId);
    }
  }
  return { sourceIdentityByImageId, unownedSourceImageIds };
};
