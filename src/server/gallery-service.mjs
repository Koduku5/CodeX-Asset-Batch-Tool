import { fail } from './gallery/errors.mjs';
import { join } from 'node:path';
import { installGalleryBlob } from './gallery/blob-store.mjs';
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
import { loadGalleryLifecycleState, projectGalleryReceipts, restoreStorageIdentity } from './gallery/lifecycle-state.mjs';
import { normalizeReceipt, receiptSourcePath } from './gallery/receipt-contracts.mjs';
import { identifyCanonicalProjectRoot, readVerifiedPng, rootFromResolution, readSafeJson } from './gallery/path-safety.mjs';
import {
  assertProjectId,
  findReceipt,
  generationCoverage,
  imageGroupIdForReceipt,
  makePrimaryImageGroupId,
  normalizeClock,
  reviewStatus,
  sourceCoverageKey
} from './gallery/service-contracts.mjs';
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
  const currentVersionFault = dependencies.currentVersionFault ?? (async () => {});
  const lifecycleFault = dependencies.lifecycleFault ?? (async () => {});
  const registrationFault = dependencies.registrationFault ?? (async () => {});
  if (typeof loadReceiptsImpl !== 'function'
    || typeof buildAndStoreIndexImpl !== 'function'
    || typeof scanHistoricalImagesImpl !== 'function'
    || typeof readVerifiedPngImpl !== 'function'
    || typeof readStoredReceiptImpl !== 'function'
    || (generateThumbnailImpl !== undefined && typeof generateThumbnailImpl !== 'function')
    || typeof currentVersionFault !== 'function'
    || typeof lifecycleFault !== 'function'
    || typeof registrationFault !== 'function') {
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
    if (allowStored && !lifecyclePublication) {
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
    const currentState = applyRestorePublicationState({
      currentState: await readCurrentState(projectRoot, paths),
      publication: lifecyclePublication,
      receipts: projectGalleryReceipts(receipts, lifecycle),
      groupIdForReceipt: imageGroupIdForReceipt
    });
    const outputMainPaths = new Set(Object.entries(currentState?.outputByGroup ?? {})
      .filter(([groupId]) => receipts.has(currentState.currentByGroup?.[groupId]))
      .map(([, outputPath]) => outputPath));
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

  const galleryReads = createGalleryReadOperations({
    withReconciledIndex,
    withCachedIndex,
    readStoredReceipt: readStoredReceiptImpl,
    readVerifiedPng: readVerifiedPngImpl,
    generateThumbnail: generateThumbnailImpl,
    assertRootIdentityUnchanged
  });

  const registerReceipt = async ({ projectId, receipt } = {}) => {
    const id = assertProjectId(projectId);
    return serializeWithCacheSafety(id, async (prepared) => {
      return runWithRootCheckpoint(prepared, async ({ projectRoot }) => {
        invalidateChangedRoot(id, prepared);
        const verified = await readVerifiedPngImpl(projectRoot, receiptSourcePath(receipt));
        await assertRootIdentityUnchanged(prepared);
        const normalized = normalizeReceipt(receipt, {
          snapshot: verified.snapshot,
          fallbackCreatedAt: normalizeClock(clock)
        });
        const context = await reconcileAndCache(prepared,
          { allowStored: true, rejectPurgedImageId: normalized.imageId, registeringSourcePath: normalized.source.path });
        await assertRootIdentityUnchanged(context);
        context.purgeTombstones.assertMutable(normalized.imageId);
        if (normalized.parentImageId) {
          const parent = findReceipt(context.index, normalized.parentImageId);
          if (![parent.storageAssetKey, parent.assetKey].includes(normalized.assetKey)) {
            fail('GALLERY_PARENT_MISMATCH', '返修版本与父版本不属于同一资产', { status: 409 });
          }
          if (normalized.originKind === 'revision'
            && parent.groupId !== imageGroupIdForReceipt(normalized)) {
            fail('GALLERY_PARENT_GROUP_MISMATCH', '返修版本与父版本不属于同一图片组', {
              status: 409
            });
          }
        }
        const checkpoint = () => assertRootIdentityUnchanged(context);
        await checkpoint();
        await installGalleryBlob(
          projectRoot,
          normalized.source.path,
          normalized.source,
          { beforeWrite: checkpoint }
        );
        await checkpoint();
        await registrationFault('after_blob_install');
        const stored = await storeImmutableReceipt(
          projectRoot,
          context.paths,
          normalized,
          { beforeWrite: checkpoint }
        );
        await checkpoint();
        await registrationFault('after_receipt_store');
        const receipts = new Map(context.index.receipts.map((item) => [
          item.imageId, restoreStorageIdentity(item)
        ]));
        receipts.set(stored.imageId, stored);
        const advanceDerivedImageId = normalized.outputPurpose === 'primary' ? null : normalized.imageId;
        const next = await rebuildAndCache(
          context, receipts, normalizeClock(clock), { advanceDerivedImageId }
        );
        await registrationFault('after_group_store');
        const groupId = imageGroupIdForReceipt(normalized);
        return {
          version: 2,
          projectId: id,
          imageId: normalized.imageId,
          assetId: normalized.assetId,
          groupId,
          purpose: normalized.outputPurpose,
          currentVersionId: groupId ? next.index.currentByGroup[groupId] : null,
          currentImageId: next.index.currentByAsset[normalized.assetKey],
          reviewStatus: reviewStatus(normalized, next.index)
        };
      });
    }, { invalidateOnError: true });
  };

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
      publishImportedOutput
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
  return Object.freeze({
    ...galleryReads,
    ...createGalleryStyleOperations({ withReconciledIndex, assertRootIdentityUnchanged, clock }),
    setCurrent,
    registerReceipt,
    importExternalImage,
    bindExternalAsset,
    unbindExternalAsset,
    deleteImages,
    listTrash,
    restoreTrash,
    readTrashImage,
    permanentlyDeleteTrash
  });
}
