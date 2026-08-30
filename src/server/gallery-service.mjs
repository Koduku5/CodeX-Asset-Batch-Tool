import { fail } from './gallery/errors.mjs';
import { installGalleryBlob } from './gallery/blob-store.mjs';
import {
  buildAndStoreIndex,
  loadReceipts,
  prepareGalleryStorage,
  readStoredReceipt,
  storeImmutableReceipt,
  updateCurrentState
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
  assertImageId,
  assertProjectId,
  findReceipt,
  generationCoverage,
  normalizeClock,
  reviewStatus,
  sourceCoverageKey
} from './gallery/service-contracts.mjs';
import { createGalleryReadOperations } from './gallery/service-read-operations.mjs';
import { createGalleryMutationGuard } from './gallery/mutation-guards.mjs';
import { createGalleryOutputMutations } from './gallery/output-mutations.mjs';
import { createGalleryExternalAssetOperations } from './gallery/external-asset-operations.mjs';
import { createGalleryTrashOperations } from './gallery/trash-operations.mjs';
import { makePrimaryImageGroupId } from './gallery/image-group-contracts.mjs';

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
  if (typeof loadReceiptsImpl !== 'function'
    || typeof buildAndStoreIndexImpl !== 'function'
    || typeof scanHistoricalImagesImpl !== 'function'
    || typeof readVerifiedPngImpl !== 'function'
    || typeof readStoredReceiptImpl !== 'function'
    || (generateThumbnailImpl !== undefined && typeof generateThumbnailImpl !== 'function')) {
    throw new TypeError('gallery dependencies must be functions');
  }
  const serialize = makeSerializer();
  const indexCache = new Map();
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
    const lifecycle = await loadGalleryLifecycleState(projectRoot, paths);
    await checkpoint();
    if (allowStored) {
      const stored = await loadFreshStoredIndex(projectRoot, paths);
      await checkpoint();
      if (stored) return { id, projectRoot, rootIdentity, paths, lifecycle, index: stored };
    }
    const receipts = await loadReceiptsImpl(projectRoot, paths, { beforeWrite: checkpoint });
    await checkpoint();
    const historical = await scanHistoricalImagesImpl(projectRoot, { beforeWrite: checkpoint });
    await checkpoint();
    const coveredGenerationSources = generationCoverage(receipts);
    for (const imported of historical) {
      if (receipts.has(imported.imageId)) continue;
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
      { beforeWrite: checkpoint }
    );
    await checkpoint();
    return { id, projectRoot, rootIdentity, paths, lifecycle, index };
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
        { beforeWrite: checkpoint, ...buildOptions }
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
  const { publishImportedOutput, replaceOutputMirrorFromBlob } = createGalleryOutputMutations({
    assertRootIdentityUnchanged,
    readVerifiedPng: readVerifiedPngImpl
  });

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
        const context = await reconcileAndCache(prepared, { allowStored: true });
        await assertRootIdentityUnchanged(context);
        if (normalized.parentImageId) {
          const parent = findReceipt(context.index, normalized.parentImageId);
          if ((parent.storageAssetKey ?? parent.assetKey) !== normalized.assetKey) {
            fail('GALLERY_PARENT_MISMATCH', '返修版本与父版本不属于同一资产', { status: 409 });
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
        const receipts = new Map(context.index.receipts.map((item) => [
          item.imageId, restoreStorageIdentity(item)
        ]));
        receipts.set(stored.imageId, stored);
        const next = await rebuildAndCache(context, receipts, normalizeClock(clock));
        const groupId = normalized.outputPurpose === 'primary'
          ? makePrimaryImageGroupId(normalized.assetKey)
          : null;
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

  const setCurrent = async ({ projectId, imageId } = {}) => {
    const idValue = assertImageId(imageId);
    const id = assertProjectId(projectId);
    return serializeWithCacheSafety(id, async () => {
      const prepared = await prepare(id);
      return runWithRootCheckpoint(prepared, async ({ projectRoot }) => {
        invalidateChangedRoot(id, prepared);
        const context = await reconcileAndCache(prepared, { allowStored: true });
        const checkpoint = () => assertRootIdentityUnchanged(context);
        await checkpoint();
        const receipt = findReceipt(context.index, idValue);
        if ((receipt.outputPurpose ?? 'primary') !== 'primary') {
          fail('GALLERY_PURPOSE_NOT_CURRENT', '三视图衍生版本不能设为角色主图', { status: 409 });
        }
        // `receipt` comes from the projected index, so its assetKey is the
        // effective target identity for a bound external image. Keep this
        // activity check inside the same project serializer as current/output
        // publication; the route's gallery-mutation admission prevents an
        // ordinary claim from opening a race between this check and the write.
        await assertImagesNotReferencedByActiveWork(context, [receipt.imageId]);
        const nowIso = normalizeClock(clock);
        const previousCurrent = context.index.receipts.find((item) => (
          item.imageId === context.index.currentByAsset[receipt.assetKey]
        ));
        const currentState = await updateCurrentState(
          projectRoot,
          context.paths,
          context.index,
          receipt,
          nowIso,
          { beforeWrite: checkpoint }
        );
        await checkpoint();
        const receipts = new Map(context.index.receipts.map((item) => [
          item.imageId, restoreStorageIdentity(item)
        ]));
        let next;
        try {
          next = await rebuildAndCache(context, receipts, nowIso, {
            currentState,
            persistCurrent: false
          });
        } catch (error) {
          if ([
            'PROJECT_ROOT_CHANGED',
            'PROJECT_ROOT_UNAVAILABLE',
            'PROJECT_ROOT_UNSAFE'
          ].includes(error?.code)) throw error;
        }
        if (next) {
          await replaceOutputMirrorFromBlob(
            next,
            findReceipt(next.index, receipt.imageId),
            new Set(previousCurrent ? [previousCurrent.source.sha256] : [])
          );
        }
        return {
          version: 1,
          projectId: id,
          assetId: receipt.assetId,
          imageId: receipt.imageId,
          currentImageId: next?.index.currentByAsset[receipt.assetKey] ?? receipt.imageId
        };
      });
    }, { invalidateOnError: true });
  };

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
      readStoredReceipt: readStoredReceiptImpl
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
