import {
  createGalleryReceiptRegistration
} from './gallery/receipt-registration.mjs';
import { fail } from './gallery/errors.mjs';
import { join } from 'node:path';

import {
  buildAndStoreIndex,
  loadReceipts,
  prepareGalleryStorage,
  preserveCurrentState,
  readStoredReceipt,
  readCurrentState,
  storeImmutableReceipt,
} from './gallery/gallery-index.mjs';
import { scanHistoricalImages } from './gallery/historical-import.mjs';
import { loadFreshStoredIndex } from './gallery/index-cache.mjs';
import { readLegacySeriesReferences } from './gallery/legacy-series-references.mjs';
import { loadGalleryLifecycleState, projectGalleryReceipts } from './gallery/lifecycle-state.mjs';

import { identifyCanonicalProjectRoot, readVerifiedPng, rootFromResolution, readSafeJson } from './gallery/path-safety.mjs';
import { assertProjectId, generationCoverage, imageGroupIdForReceipt, makePrimaryImageGroupId, normalizeClock, sourceCoverageKey } from './gallery/service-contracts.mjs';
import { createGalleryReadOperations } from './gallery/service-read-operations.mjs';
import { createGalleryMutationGuard } from './gallery/mutation-guards.mjs';
import { createGalleryOutputMutations } from './gallery/output-mutations.mjs';
import { createGalleryExternalAssetOperations } from './gallery/external-asset-operations.mjs';
import { createGalleryTrashOperations } from './gallery/trash-operations.mjs';
import { recoverGalleryMutationJournals } from './gallery/mutation-recovery.mjs';
import { createPurgeTombstoneProjection, createRawReceiptLoader } from './gallery/purge-tombstone-projection.mjs';
import { createGalleryCurrentOperations } from './gallery/service-current-operations.mjs';
import { readDerivedGroupOrder } from './gallery/derived-group-order.mjs';
import { completeLifecyclePublication, readLifecyclePublication } from './gallery/lifecycle-publication.mjs';
import { completeLifecycleRecovery } from './gallery/lifecycle-recovery.mjs';
import { applyRestorePublicationState } from './gallery/lifecycle-restore-state.mjs';
import { makeGallerySerializer } from './gallery/serialization.mjs';
import { createGalleryMutationSerializer } from './gallery/mutation-serialization.mjs';
import { createGalleryStyleOperations } from './gallery/style-operations.mjs';
import { historicalAliasCoveredByReceipt } from './gallery/stable-output-paths.mjs';
import { commitGalleryBindings, recoverBindingPublication } from './gallery/binding-publication.mjs';
import { createGalleryBrowseOperations } from './gallery/browse-projection.mjs';
import { createGalleryProjectionInvalidationOwner } from './gallery/projection-invalidation.mjs';
export { GalleryServiceError } from './gallery/errors.mjs';
export {
  GALLERY_TYPES,
  IMAGE_ID_PATTERN,
  MAX_GALLERY_IMAGE_BYTES
} from './gallery/constants.mjs';

export function createGalleryService({
  resolveProjectRoot,
  clock = () => new Date(),
  dependencies = {},
  migrateProjectLayout = null
} = {}) {
  if (typeof resolveProjectRoot !== 'function') throw new TypeError('resolveProjectRoot is required');
  if (typeof clock !== 'function') throw new TypeError('clock must be a function');
  if (migrateProjectLayout !== null && typeof migrateProjectLayout !== 'function') {
    throw new TypeError('migrateProjectLayout must be a function');
  }
  const loadReceiptsImpl = dependencies.loadReceipts ?? loadReceipts;
  const buildAndStoreIndexImpl = dependencies.buildAndStoreIndex ?? buildAndStoreIndex;
  const scanHistoricalImagesImpl = dependencies.scanHistoricalImages ?? scanHistoricalImages;
  const readVerifiedPngImpl = dependencies.readVerifiedPng ?? readVerifiedPng;
  const readStoredReceiptImpl = dependencies.readStoredReceipt ?? readStoredReceipt;
  const generateThumbnailImpl = dependencies.generateThumbnail;
  const generatePreviewImpl = dependencies.generatePreview;
  const currentVersionFault = dependencies.currentVersionFault ?? (async () => {});
  const lifecycleFault = dependencies.lifecycleFault ?? (async () => {});
  const registrationFault = dependencies.registrationFault ?? (async () => {});
  const onBrowseTrace = dependencies.onBrowseTrace ?? (async () => {});
  const onProjectionInvalidationFailure = dependencies.onProjectionInvalidationFailure
    ?? (async () => {});
  const projectionMaintenanceFault = dependencies.projectionMaintenanceFault ?? (async () => {});
  if (typeof loadReceiptsImpl !== 'function'
    || typeof buildAndStoreIndexImpl !== 'function'
    || typeof scanHistoricalImagesImpl !== 'function'
    || typeof readVerifiedPngImpl !== 'function'
    || typeof readStoredReceiptImpl !== 'function'
    || (generateThumbnailImpl !== undefined && typeof generateThumbnailImpl !== 'function')
    || (generatePreviewImpl !== undefined && typeof generatePreviewImpl !== 'function')
    || typeof currentVersionFault !== 'function'
    || typeof lifecycleFault !== 'function'
    || typeof registrationFault !== 'function'
    || typeof onBrowseTrace !== 'function'
    || typeof onProjectionInvalidationFailure !== 'function'
    || typeof projectionMaintenanceFault !== 'function') {
    throw new TypeError('gallery dependencies must be functions');
  }
  const serialize = makeGallerySerializer();
  const indexCache = new Map();
  let replaceOutputMirrorFromBlob;
  let removeOutputMirrorIfOwned;
  const preparedLayouts = new Map();
  const ensureProjectLayout = async ({ projectRoot, rootIdentity }) => {
    if (migrateProjectLayout === null) return;
    if (preparedLayouts.get(projectRoot) === rootIdentity) return;
    const migration = await migrateProjectLayout(projectRoot);
    if (migration?.deferred) {
      fail('PROJECT_LAYOUT_BUSY', '项目存储正在被任务占用，暂时无法迁移图库', { status: 409 });
    }
    preparedLayouts.set(projectRoot, rootIdentity);
  };

  const prepare = async (projectId) => {
    const id = assertProjectId(projectId);
    const resolution = await resolveProjectRoot(id);
    const identified = await identifyCanonicalProjectRoot(rootFromResolution(resolution));
    const seasonMigration = await readSafeJson(identified.projectRoot,
      join(identified.projectRoot, '.ka/state/series/migration.json'), { optional: true });
    if (seasonMigration && !seasonMigration.complete) {
      fail('SEASON_MIGRATION_PENDING', '季号迁移尚未完成，恢复完成后图库将重新可用', { status: 409 });
    }
    const seriesReview = await readSafeJson(identified.projectRoot,
      join(identified.projectRoot, '.ka/state/series/review-active.json'), { optional: true });
    if (seriesReview && !seriesReview.complete) {
      fail('SERIES_REVIEW_PENDING', '跨季审核正在恢复，完成后图库将重新可用', { status: 409 });
    }
    await ensureProjectLayout(identified);
    return { id, ...identified };
  };

  const reconcileInternal = async (
    { id, projectRoot, rootIdentity },
    { allowStored = true, rejectPurgedImageId = null, registeringSourcePath = null } = {}
  ) => {
    const rootContext = { id, projectRoot, rootIdentity };
    const checkpoint = () => assertRootIdentityUnchanged(rootContext);
    await checkpoint();
    const paths = await prepareGalleryStorage(projectRoot, { beforeWrite: checkpoint });
    await checkpoint();
    const purgeRecovery = await recoverGalleryMutationJournals({
      projectRoot, paths, beforeWrite: checkpoint, currentVersionFault, lifecycleFault
    });
    const bindingRecovered = await recoverBindingPublication({ projectRoot, paths, beforeWrite: checkpoint });
    const purgeTombstones = createPurgeTombstoneProjection(purgeRecovery);
    if (rejectPurgedImageId) purgeTombstones.assertMutable(rejectPurgedImageId);
    await checkpoint();
    const lifecycle = await loadGalleryLifecycleState(projectRoot, paths);
    let lifecyclePublication = await readLifecyclePublication(projectRoot, paths);
    if (lifecyclePublication) {
      const entryExists = lifecycle.trash.entries.some((entry) => (
        entry.deletionId === lifecyclePublication.deletionId
      ));
      const committed = lifecyclePublication.operation === 'delete' ? entryExists : !entryExists;
      if (!committed) {
        await completeLifecyclePublication(
          projectRoot, paths, lifecyclePublication.deletionId, { beforeWrite: checkpoint }
        );
        lifecyclePublication = null;
      }
    }
    const derivedOrderByImageId = await readDerivedGroupOrder(projectRoot);
    await checkpoint();
    if (allowStored && !lifecyclePublication && !bindingRecovered) {
      const stored = await loadFreshStoredIndex(projectRoot, paths);
      await checkpoint();
      if (stored && purgeTombstones.excludesStored(stored)) {
        const context = {
          id, projectRoot, rootIdentity, paths, lifecycle, purgeTombstones,
          derivedOrderByImageId, index: stored
        };
        return context;
      }
    }
    const receipts = await loadReceiptsImpl(projectRoot, paths, { beforeWrite: checkpoint });
    purgeTombstones.exclude(receipts);
    await checkpoint();
    if (!lifecyclePublication && [...receipts.values()].some((receipt) => receipt.originKind === 'external_import')) {
      await commitGalleryBindings({ context: { projectRoot, paths, lifecycle }, receipts,
        bindings: lifecycle.bindings, beforeWrite: checkpoint, repairOnly: true });
    }
    const currentState = applyRestorePublicationState({
      currentState: await readCurrentState(projectRoot, paths),
      publication: lifecyclePublication,
      receipts: projectGalleryReceipts(receipts, lifecycle),
      groupIdForReceipt: imageGroupIdForReceipt
    });
    const outputMainPaths = new Set(Object.entries(currentState?.outputByGroup ?? {})
      .filter(([groupId]) => receipts.has(currentState.currentByGroup?.[groupId]))
      .map(([, outputPath]) => outputPath));
    const referenceOnly = await readLegacySeriesReferences(projectRoot);
    for (const receipt of projectGalleryReceipts(receipts, lifecycle).values()) {
      if (referenceOnly.has(receipt.imageId)) outputMainPaths.add(receipt.source.path);
    }
    if (registeringSourcePath) outputMainPaths.add(registeringSourcePath);
    const historical = lifecyclePublication
      ? []
      : await scanHistoricalImagesImpl(projectRoot, {
        beforeWrite: checkpoint,
        trashEntries: lifecycle.trash.entries,
        suppressedOutputPaths: outputMainPaths,
        isImageIdSuppressed: purgeTombstones.has
      });
    await checkpoint();
    const coveredGenerationSources = generationCoverage(receipts);
    for (const imported of historical) {
      if (purgeTombstones.has(imported.imageId) || receipts.has(imported.imageId)) continue;
      if (outputMainPaths.has(imported.source.path)) continue;
      if (coveredGenerationSources.has(sourceCoverageKey(imported))) continue;
      if ([...receipts.values()].some((receipt) => historicalAliasCoveredByReceipt(imported, receipt))) continue;
      await storeImmutableReceipt(projectRoot, paths, imported, { beforeWrite: checkpoint });
      await checkpoint();
      receipts.set(imported.imageId, imported);
    }
    await checkpoint();
    const index = await buildAndStoreIndexImpl(
      projectRoot,
      paths,
      projectGalleryReceipts(receipts, lifecycle),
      normalizeClock(clock),
      {
        beforeWrite: checkpoint,
        derivedOrderByImageId,
        ...(lifecyclePublication?.restore ? { currentState } : {})
      }
    );
    await checkpoint();
    let context = {
      id, projectRoot, rootIdentity, paths, lifecycle, purgeTombstones, derivedOrderByImageId, index
    };
    await completeLifecycleRecovery({
      context,
      receipts,
      publication: lifecyclePublication,
      checkpoint,
      replaceOutputMirrorFromBlob,
      removeOutputMirrorIfOwned,
      removeOwnedPng,
      persistDeliveryState: async (deliveryState) => {
        const nowIso = normalizeClock(clock);
        context = await rebuildAndCache(context, receipts, nowIso, {
          currentState: preserveCurrentState(context.index, nowIso, deliveryState)
        });
      }
    });
    return context;
  };

  const cacheContext = (context) => {
    const cached = Object.freeze(context);
    indexCache.set(context.id, cached);
    return cached;
  };

  const reconcileAndCache = async (prepared, options) => cacheContext(
    await reconcileInternal(prepared, options)
  );

  const sameRootIdentity = (cached, prepared) => Boolean(
    prepared.rootIdentity
      && cached?.projectRoot === prepared.projectRoot
      && cached.rootIdentity === prepared.rootIdentity
  );

  const invalidateChangedRoot = (id, prepared) => {
    const cached = indexCache.get(id);
    if (cached && !sameRootIdentity(cached, prepared)) {
      indexCache.delete(id);
      preparedLayouts.delete(cached.projectRoot);
    }
    return cached && sameRootIdentity(cached, prepared) ? cached : null;
  };

  const assertRootIdentityUnchanged = async (context) => {
    if (!context.rootIdentity) return;
    const current = await prepare(context.id);
    if (!sameRootIdentity(context, current)) {
      fail('PROJECT_ROOT_CHANGED', '项目运行目录在图库操作期间发生变化', { status: 409 });
    }
  };

  const runWithRootCheckpoint = async (context, operation) => {
    let result;
    try {
      result = await operation(context);
    } catch (error) {
      await assertRootIdentityUnchanged(context);
      throw error;
    }
    await assertRootIdentityUnchanged(context);
    return result;
  };

  const serializeWithCacheSafety = createGalleryMutationSerializer({
    serialize,
    prepare,
    prepareMutationStorage: async (prepared) => {
      const checkpoint = () => assertRootIdentityUnchanged(prepared);
      await prepareGalleryStorage(prepared.projectRoot, { beforeWrite: checkpoint });
      await checkpoint();
    },
    invalidateCache: (id) => indexCache.delete(id)
  });

  const rebuildAndCache = async (context, receipts, nowIso, buildOptions = {}) => {
    try {
      const checkpoint = () => assertRootIdentityUnchanged(context);
      await checkpoint();
      const index = await buildAndStoreIndexImpl(
        context.projectRoot,
        context.paths,
        projectGalleryReceipts(context.purgeTombstones.exclude(receipts), context.lifecycle),
        nowIso,
        { beforeWrite: checkpoint, derivedOrderByImageId: context.derivedOrderByImageId, ...buildOptions }
      );
      await checkpoint();
      return cacheContext({ ...context, index });
    } catch (error) {
      if (indexCache.get(context.id) === context) {
        indexCache.delete(context.id);
      }
      throw error;
    }
  };

  const loadAllRawReceipts = createRawReceiptLoader({
    loadReceipts: loadReceiptsImpl,
    assertRootIdentityUnchanged
  });

  const contextWithLifecycle = (context, lifecycle) => Object.freeze({
    ...context,
    lifecycle
  });

  const publicMutationResult = (context, receipt, extra = {}) => Object.freeze({
    version: 1,
    projectId: context.id,
    imageId: receipt?.imageId ?? null,
    assetId: receipt?.assetId ?? null,
    assetType: receipt?.assetType ?? null,
    currentImageId: receipt
      ? context.index.currentByAsset[receipt.assetKey] ?? null
      : null,
    ...extra
  });

  const assertImagesNotReferencedByActiveWork = createGalleryMutationGuard({
    assertRootIdentityUnchanged
  });
  const outputMutations = createGalleryOutputMutations({
    assertRootIdentityUnchanged,
    readVerifiedPng: readVerifiedPngImpl,
    lifecycleFault
  });
  const { publishImportedOutput } = outputMutations;
  const { captureOwnedPng, removeOwnedPng } = outputMutations;
  replaceOutputMirrorFromBlob = outputMutations.replaceOutputMirrorFromBlob;
  removeOutputMirrorIfOwned = outputMutations.removeOutputMirrorIfOwned;

  const prepareCached = async (id, lockedRoot = null) => {
    const prepared = lockedRoot ?? await prepare(id);
    const cached = invalidateChangedRoot(id, prepared);
    if (cached) return cached;
    return reconcileAndCache(prepared);
  };

  const withReconciledIndex = async (projectId, operation, { allowStored = true } = {}) => {
    const id = assertProjectId(projectId);
    return serializeWithCacheSafety(id, async (prepared) => {
      invalidateChangedRoot(id, prepared);
      const context = await reconcileAndCache(prepared, { allowStored });
      return runWithRootCheckpoint(context, operation);
    }, { invalidateOnError: true });
  };

  const withCachedIndex = async (projectId, operation) => {
    const id = assertProjectId(projectId);
    return serializeWithCacheSafety(id, async (prepared) => {
      const context = await prepareCached(id, prepared);
      return runWithRootCheckpoint(context, operation);
    });
  };

  const withProjectionIndex = async (projectId, operation) => {
    const id = assertProjectId(projectId);
    return serializeWithCacheSafety(id, async (prepared) => {
      const context = invalidateChangedRoot(id, prepared);
      if (!context) {
        fail('GALLERY_BROWSE_PROJECTION_DEFERRED', '图库权威索引尚待恢复，浏览投影稍后同步', {
          status: 409
        });
      }
      return runWithRootCheckpoint(context, operation);
    });
  };

  const galleryReads = createGalleryReadOperations({
    withReconciledIndex,
    withCachedIndex,
    readStoredReceipt: readStoredReceiptImpl,
    readVerifiedPng: readVerifiedPngImpl,
    generateThumbnail: generateThumbnailImpl,
    generatePreview: generatePreviewImpl,
    assertRootIdentityUnchanged
  });

  const { registerReceipt } = createGalleryReceiptRegistration({
    serializeWithCacheSafety,
    runWithRootCheckpoint,
    invalidateChangedRoot,
    readVerifiedPngImpl,
    assertRootIdentityUnchanged,
    reconcileAndCache,
    rebuildAndCache,
    clock,
    registrationFault
  });

  const { setCurrent } = createGalleryCurrentOperations({
    serializeWithCacheSafety,
    prepare,
    runWithRootCheckpoint,
    invalidateChangedRoot,
    reconcileAndCache,
    assertRootIdentityUnchanged,
    assertImagesNotReferencedByActiveWork,
    rebuildAndCache,
    clock,
    currentVersionFault
  });

  const lifecycleRuntime = {
    serializeWithCacheSafety,
    prepare,
    runWithRootCheckpoint,
    invalidateChangedRoot,
    reconcileAndCache,
    assertRootIdentityUnchanged,
    readVerifiedPng: readVerifiedPngImpl,
    loadAllRawReceipts,
    clock,
    contextWithLifecycle,
    rebuildAndCache,
    publicMutationResult,
    assertImagesNotReferencedByActiveWork
  };
  const { importExternalImage, bindExternalAsset, unbindExternalAsset } =
    createGalleryExternalAssetOperations({
      ...lifecycleRuntime,
      publishImportedOutput,
      bindingFault: dependencies.bindingFault
    });
  const { deleteImages, listTrash, restoreTrash, readTrashImage, permanentlyDeleteTrash } =
    createGalleryTrashOperations({
      ...lifecycleRuntime,
      replaceOutputMirrorFromBlob,
      removeOutputMirrorIfOwned,
      captureOwnedPng,
      removeOwnedPng,
      withCachedIndex,
      readStoredReceipt: readStoredReceiptImpl,
      lifecycleFault
    });
  const styleOperations = createGalleryStyleOperations({
    withReconciledIndex,
    withCachedIndex,
    assertRootIdentityUnchanged,
    clock
  });
  let projectionInvalidation = null;
  const browseOperations = createGalleryBrowseOperations({
    resolveProjectRoot,
    withReconciledIndex,
    withProjectionIndex,
    assertRootIdentityUnchanged,
    clock,
    onTrace: onBrowseTrace,
    getMaintenanceStatus: (projectId) => projectionInvalidation?.peekStatus(projectId) ?? null
  });
  projectionInvalidation = createGalleryProjectionInvalidationOwner({
    resolveContext: prepare,
    calibrateAndPublish: browseOperations.calibrateAndPublishBrowseProjection,
    refreshProjection: browseOperations.refreshBrowseProjection,
    clock,
    onFailure: onProjectionInvalidationFailure,
    fault: projectionMaintenanceFault
  });
  const committedMutation = (operation, projectionInput, intentInput) => (input = {}) => projectionInvalidation.commit({
    projectId: input.projectId,
    operation: () => operation(input),
    ...(projectionInput ? { projectionInput: (result) => projectionInput(result, input) } : {}),
    ...(intentInput ? { intentInput: () => intentInput(input) } : {})
  });
  const {
    refreshBrowseProjection: _refreshBrowseProjection,
    calibrateAndPublishBrowseProjection: _calibrateAndPublishBrowseProjection,
    ...publicBrowseOperations
  } = browseOperations;
  const {
    registerStyle,
    registerSharedStyle,
    attachSharedSource,
    ...publicStyleOperations
  } = styleOperations;
  const styleProjectionInput = (style) => ({ styleUpdates: style ? [style] : [] });
  const styleIntentInput = (input) => {
    const galleryStyleId = input.style?.galleryStyleId ?? input.galleryStyleId ?? null;
    return {
      full: galleryStyleId === null,
      affectedStyleIds: [galleryStyleId].filter(Boolean)
    };
  };
  return Object.freeze({
    ...galleryReads,
    ...publicStyleOperations,
    registerStyle: committedMutation(registerStyle, styleProjectionInput, styleIntentInput),
    registerSharedStyle: committedMutation(registerSharedStyle, styleProjectionInput, styleIntentInput),
    attachSharedSource: committedMutation(attachSharedSource, styleProjectionInput, styleIntentInput),
    ...publicBrowseOperations,
    rebuildBrowseProjection: ({ projectId, interactionId } = {}) => projectionInvalidation.runMaintenance({
      projectId, interactionId, reason: 'refresh'
    }),
    getBrowseMaintenanceStatus: (input) => projectionInvalidation.getStatus(input),
    recoverPendingProjectionIntents: (input) => projectionInvalidation.recoverPending(input),
    setCurrent: committedMutation(setCurrent),
    registerReceipt: committedMutation(registerReceipt, (_result, input) => ({
      affectedAssetKeys: [input.receipt?.assetKey].filter(Boolean),
      affectedStyleIds: [input.receipt?.imageOwner?.galleryStyleId].filter(Boolean)
    }), (input) => ({
      full: false,
      affectedAssetKeys: [input.receipt?.assetKey].filter(Boolean),
      affectedStyleIds: [input.receipt?.imageOwner?.galleryStyleId].filter(Boolean)
    })),
    importExternalImage: committedMutation(importExternalImage, null, (input) => ({
      full: false,
      affectedAssetKeys: input.importId ? [`external:external-${input.importId}`] : []
    })),
    bindExternalAsset: committedMutation(bindExternalAsset, null, (input) => ({
      full: true,
      affectedAssetKeys: [
        input.externalAssetId ? `external:${input.externalAssetId}` : null,
        input.targetAssetType && input.targetAssetId
          ? `${input.targetAssetType}:${input.targetAssetId}` : null
      ].filter(Boolean)
    })),
    unbindExternalAsset: committedMutation(unbindExternalAsset, null, (input) => ({
      full: true,
      affectedAssetKeys: input.externalAssetId ? [`external:${input.externalAssetId}`] : []
    })),
    deleteImages: committedMutation(deleteImages),
    listTrash,
    restoreTrash: committedMutation(restoreTrash),
    readTrashImage,
    permanentlyDeleteTrash: committedMutation(permanentlyDeleteTrash)
  });
}
