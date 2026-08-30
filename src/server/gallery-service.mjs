import { fail } from './gallery/errors.mjs';
import { installGalleryBlob } from './gallery/blob-store.mjs';
import {
  buildAndStoreIndex,
  loadReceipts,
  prepareGalleryStorage,
  readStoredReceipt,
  readCurrentState,
  storeImmutableReceipt,
} from './gallery/gallery-index.mjs';
import { scanHistoricalImages } from './gallery/historical-import.mjs';
import { loadFreshStoredIndex } from './gallery/index-cache.mjs';
import {
  loadGalleryLifecycleState,
  projectGalleryReceipts,
  restoreStorageIdentity
} from './gallery/lifecycle-state.mjs';
import {
  normalizeReceipt,
  receiptSourcePath
} from './gallery/receipt-contracts.mjs';
import {
  identifyCanonicalProjectRoot,
  readVerifiedPng,
  rootFromResolution
} from './gallery/path-safety.mjs';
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
import { recoverCurrentVersionPublication } from './gallery/current-version-publication.mjs';
import { createGalleryCurrentOperations } from './gallery/service-current-operations.mjs';
import { readDerivedGroupOrder } from './gallery/derived-group-order.mjs';
import {
  completeLifecyclePublication,
  readLifecyclePublication
} from './gallery/lifecycle-publication.mjs';

export { GalleryServiceError } from './gallery/errors.mjs';
export {
  GALLERY_TYPES,
  IMAGE_ID_PATTERN,
  MAX_GALLERY_IMAGE_BYTES
} from './gallery/constants.mjs';

const makeSerializer = () => {
  const tails = new Map();
  return async (key, operation) => {
    const previous = tails.get(key) ?? Promise.resolve();
    const running = previous.catch(() => {}).then(operation);
    tails.set(key, running);
    try {
      return await running;
    } finally {
      if (tails.get(key) === running) tails.delete(key);
    }
  };
};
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
  const serialize = makeSerializer();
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

  const repairLifecycleOutputs = async (context, receipts, checkpoint) => {
    const { index, lifecycle } = context;
    for (const [assetKey, groupId] of Object.entries(index.primaryGroupByAsset)) {
      const currentImageId = index.currentByGroup[groupId];
      const currentReceipt = index.receipts.find((receipt) => receipt.imageId === currentImageId);
      const outputPath = index.outputByGroup[groupId];
      if (!currentReceipt || !outputPath
        || index.legacyUnsyncedOutputByGroup?.[groupId] === currentImageId) continue;
      const replaceableSnapshots = new Set(index.receipts
        .filter((receipt) => receipt.assetKey === assetKey && receipt.outputPurpose === 'primary')
        .map((receipt) => receipt.source.sha256));
      for (const entry of lifecycle.trash.entries) {
        for (const version of entry.versions.filter((version) => version.groupId === groupId)) {
          const raw = receipts.get(version.imageId);
          if (raw) replaceableSnapshots.add(raw.source.sha256);
        }
      }
      await replaceOutputMirrorFromBlob(
        context,
        currentReceipt,
        replaceableSnapshots,
        outputPath
      );
      await checkpoint();
    }
    const livePrimaryGroups = new Set(Object.values(index.primaryGroupByAsset));
    for (const entry of lifecycle.trash.entries) {
      for (const [groupId, outputPath] of Object.entries(entry.outputByGroup)) {
        if (livePrimaryGroups.has(groupId)) continue;
        const ownedSnapshots = new Set(entry.versions
          .filter((version) => version.groupId === groupId)
          .map((version) => receipts.get(version.imageId)?.source.sha256)
          .filter(Boolean));
        await removeOutputMirrorIfOwned(context, outputPath, ownedSnapshots);
        await checkpoint();
      }
    }
  };

  const prepare = async (projectId) => {
    const id = assertProjectId(projectId);
    const resolution = await resolveProjectRoot(id);
    const identified = await identifyCanonicalProjectRoot(rootFromResolution(resolution));
    await ensureProjectLayout(identified);
    return { id, ...identified };
  };

  const reconcileInternal = async (
    { id, projectRoot, rootIdentity },
    { allowStored = true } = {}
  ) => {
    const rootContext = { id, projectRoot, rootIdentity };
    const checkpoint = () => assertRootIdentityUnchanged(rootContext);
    await checkpoint();
    const paths = await prepareGalleryStorage(projectRoot, { beforeWrite: checkpoint });
    await checkpoint();
    await recoverCurrentVersionPublication({ projectRoot, paths, beforeWrite: checkpoint });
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
    if (allowStored) {
      const stored = await loadFreshStoredIndex(projectRoot, paths);
      await checkpoint();
      if (stored) {
        const context = {
          id, projectRoot, rootIdentity, paths, lifecycle, derivedOrderByImageId, index: stored
        };
        if (lifecyclePublication) {
          const receipts = await loadReceiptsImpl(projectRoot, paths, { beforeWrite: checkpoint });
          await repairLifecycleOutputs(context, receipts, checkpoint);
        }
        if (lifecyclePublication) {
          await completeLifecyclePublication(
            projectRoot, paths, lifecyclePublication.deletionId, { beforeWrite: checkpoint }
          );
        }
        return context;
      }
    }
    const receipts = await loadReceiptsImpl(projectRoot, paths, { beforeWrite: checkpoint });
    await checkpoint();
    const currentState = await readCurrentState(projectRoot, paths);
    const outputMainPaths = new Set(Object.entries(currentState?.outputByGroup ?? {})
      .filter(([groupId]) => receipts.has(currentState.currentByGroup?.[groupId]))
      .map(([, outputPath]) => outputPath));
    const historical = await scanHistoricalImagesImpl(projectRoot, { beforeWrite: checkpoint });
    await checkpoint();
    const coveredGenerationSources = generationCoverage(receipts);
    for (const imported of historical) {
      if (receipts.has(imported.imageId)) continue;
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
      { beforeWrite: checkpoint, derivedOrderByImageId }
    );
    await checkpoint();
    const context = {
      id, projectRoot, rootIdentity, paths, lifecycle, derivedOrderByImageId, index
    };
    if (lifecyclePublication) {
      await repairLifecycleOutputs(context, receipts, checkpoint);
    }
    if (lifecyclePublication) {
      await completeLifecyclePublication(
        projectRoot, paths, lifecyclePublication.deletionId, { beforeWrite: checkpoint }
      );
    }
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

  const serializeWithCacheSafety = (
    id,
    operation,
    { invalidateOnError = false } = {}
  ) => serialize(id, async () => {
    try {
      return await operation();
    } catch (error) {
      if (invalidateOnError || [
        'PROJECT_ROOT_CHANGED',
        'PROJECT_ROOT_UNAVAILABLE',
        'PROJECT_ROOT_UNSAFE'
      ].includes(error?.code)) {
        indexCache.delete(id);
      }
      throw error;
    }
  });

  const rebuildAndCache = async (context, receipts, nowIso, buildOptions = {}) => {
    try {
      const checkpoint = () => assertRootIdentityUnchanged(context);
      await checkpoint();
      const index = await buildAndStoreIndexImpl(
        context.projectRoot,
        context.paths,
        projectGalleryReceipts(receipts, context.lifecycle),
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

  const loadAllRawReceipts = async (context) => {
    const checkpoint = () => assertRootIdentityUnchanged(context);
    await checkpoint();
    const receipts = await loadReceiptsImpl(context.projectRoot, context.paths, {
      beforeWrite: checkpoint
    });
    await checkpoint();
    return receipts;
  };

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
    readVerifiedPng: readVerifiedPngImpl
  });
  const { publishImportedOutput } = outputMutations;
  replaceOutputMirrorFromBlob = outputMutations.replaceOutputMirrorFromBlob;
  removeOutputMirrorIfOwned = outputMutations.removeOutputMirrorIfOwned;

  const prepareCached = async (id) => {
    const prepared = await prepare(id);
    const cached = invalidateChangedRoot(id, prepared);
    if (cached) return cached;
    return reconcileAndCache(prepared);
  };

  const withReconciledIndex = async (projectId, operation, { allowStored = true } = {}) => {
    const id = assertProjectId(projectId);
    return serializeWithCacheSafety(id, async () => {
      const prepared = await prepare(id);
      invalidateChangedRoot(id, prepared);
      const context = await reconcileAndCache(prepared, { allowStored });
      return runWithRootCheckpoint(context, operation);
    }, { invalidateOnError: true });
  };

  const withCachedIndex = async (projectId, operation) => {
    const id = assertProjectId(projectId);
    return serializeWithCacheSafety(id, async () => {
      const context = await prepareCached(id);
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
    return serializeWithCacheSafety(id, async () => {
      const prepared = await prepare(id);
      return runWithRootCheckpoint(prepared, async ({ projectRoot }) => {
        invalidateChangedRoot(id, prepared);
        const verified = await readVerifiedPngImpl(projectRoot, receiptSourcePath(receipt));
        await assertRootIdentityUnchanged(prepared);
        const normalized = normalizeReceipt(receipt, {
          snapshot: verified.snapshot,
          fallbackCreatedAt: normalizeClock(clock)
        });
        await installGalleryBlob(
          projectRoot,
          normalized.source.path,
          normalized.source,
          { beforeWrite: () => assertRootIdentityUnchanged(prepared) }
        );
        await assertRootIdentityUnchanged(prepared);
        await registrationFault('after_blob_install');
        const context = await reconcileAndCache(prepared, { allowStored: true });
        await assertRootIdentityUnchanged(context);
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
      withCachedIndex,
      readStoredReceipt: readStoredReceiptImpl,
      lifecycleFault
    });
  return Object.freeze({
    ...galleryReads,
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
