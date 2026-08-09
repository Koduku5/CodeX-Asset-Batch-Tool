import {
  GALLERY_TYPES,
  IMAGE_ID_PATTERN,
  PROJECT_ID_PATTERN
} from './gallery/constants.mjs';
import { GalleryServiceError, fail } from './gallery/errors.mjs';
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
  buildGalleryList,
  buildGalleryVersionPage,
  normalizeGalleryPage,
  normalizeGalleryQuery,
  normalizeGalleryTypes
} from './gallery/list-contracts.mjs';
import {
  cleanText,
  makeImportedImageId,
  normalizeReceipt,
  receiptSourcePath
} from './gallery/receipt-contracts.mjs';
import {
  identifyCanonicalProjectRoot,
  readVerifiedPng,
  rootFromResolution
} from './gallery/path-safety.mjs';
import { readOrCreateGalleryThumbnail } from './gallery/thumbnail-store.mjs';

export { GalleryServiceError } from './gallery/errors.mjs';
export {
  GALLERY_TYPES,
  IMAGE_ID_PATTERN,
  MAX_GALLERY_IMAGE_BYTES
} from './gallery/constants.mjs';

const assertProjectId = (value) => {
  if (typeof value !== 'string' || !PROJECT_ID_PATTERN.test(value)) {
    fail('INVALID_PROJECT_ID', '项目编号格式无效');
  }
  return value;
};

const assertImageId = (value) => {
  if (typeof value !== 'string' || !IMAGE_ID_PATTERN.test(value)) {
    fail('INVALID_GALLERY_IMAGE_ID', '图库 imageId 格式无效');
  }
  return value;
};

const normalizeImageIds = (value) => {
  if (!Array.isArray(value) || value.length < 1 || value.length > 50) {
    fail('INVALID_GALLERY_SELECTION', '返修图片选择必须包含 1 至 50 张图片');
  }
  const ids = value.map(assertImageId);
  if (new Set(ids).size !== ids.length) {
    fail('INVALID_GALLERY_SELECTION', '返修图片选择不得包含重复 imageId');
  }
  return ids;
};

const normalizeClock = (clock) => {
  const value = clock();
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError('clock must return a valid date');
  return date.toISOString();
};

const reviewStatus = (receipt, index) => {
  if (index.currentByAsset[receipt.assetKey] === receipt.imageId) return 'current';
  if (receipt.storedStatus === 'pending' && !index.approvedImageIds.includes(receipt.imageId)) {
    return 'pending';
  }
  return 'history';
};

const findReceipt = (index, imageId) => {
  const receipt = index.receipts.find((item) => item.imageId === imageId);
  if (!receipt) fail('GALLERY_IMAGE_NOT_FOUND', '图库图片不存在', { status: 404 });
  return receipt;
};

const sourceCoverageKey = (receipt) => [
  receipt.assetKey,
  receipt.source.path,
  receipt.source.sha256,
  receipt.source.size
].join('\0');

const generationCoverage = (receipts) => new Set([...receipts.values()]
  .filter((receipt) => ['builtin', 'api'].includes(receipt.backend)
    && receipt.parentImageId === null
    && receipt.imageId !== makeImportedImageId({
      assetKey: receipt.assetKey,
      sha256: receipt.source.sha256
    }))
  .map(sourceCoverageKey));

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
  dependencies = {}
} = {}) {
  if (typeof resolveProjectRoot !== 'function') throw new TypeError('resolveProjectRoot is required');
  if (typeof clock !== 'function') throw new TypeError('clock must be a function');
  const loadReceiptsImpl = dependencies.loadReceipts ?? loadReceipts;
  const scanHistoricalImagesImpl = dependencies.scanHistoricalImages ?? scanHistoricalImages;
  const readVerifiedPngImpl = dependencies.readVerifiedPng ?? readVerifiedPng;
  const readStoredReceiptImpl = dependencies.readStoredReceipt ?? readStoredReceipt;
  const generateThumbnailImpl = dependencies.generateThumbnail;
  if (typeof loadReceiptsImpl !== 'function'
    || typeof scanHistoricalImagesImpl !== 'function'
    || typeof readVerifiedPngImpl !== 'function'
    || typeof readStoredReceiptImpl !== 'function'
    || (generateThumbnailImpl !== undefined && typeof generateThumbnailImpl !== 'function')) {
    throw new TypeError('gallery dependencies must be functions');
  }
  const serialize = makeSerializer();
  const indexCache = new Map();

  const prepare = async (projectId) => {
    const id = assertProjectId(projectId);
    const resolution = await resolveProjectRoot(id);
    const identified = await identifyCanonicalProjectRoot(rootFromResolution(resolution));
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
    if (allowStored) {
      const stored = await loadFreshStoredIndex(projectRoot, paths);
      await checkpoint();
      if (stored) return { id, projectRoot, rootIdentity, paths, index: stored };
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
    const index = await buildAndStoreIndex(
      projectRoot,
      paths,
      receipts,
      normalizeClock(clock),
      { beforeWrite: checkpoint }
    );
    await checkpoint();
    return { id, projectRoot, rootIdentity, paths, index };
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
    if (cached && !sameRootIdentity(cached, prepared)) indexCache.delete(id);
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

  const rebuildAndCache = async (context, receipts, nowIso) => {
    try {
      const checkpoint = () => assertRootIdentityUnchanged(context);
      await checkpoint();
      const index = await buildAndStoreIndex(
        context.projectRoot,
        context.paths,
        receipts,
        nowIso,
        { beforeWrite: checkpoint }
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

  const listContext = async (context, {
    selectedTypes, search, page, expectedGeneration = null
  }) => buildGalleryList({
    projectId: context.id,
    index: context.index,
    types: selectedTypes,
    query: search,
    page,
    expectedGeneration,
    loadReceipt: (indexed) => readStoredReceiptImpl(
      context.projectRoot,
      context.paths,
      indexed.imageId,
      { expected: indexed }
    )
  });

  const reconcile = async ({ projectId } = {}) => withReconciledIndex(
    projectId,
    (context) => listContext(context, { selectedTypes: null, search: '', page: null }),
    { allowStored: false }
  );

  const list = async ({
    projectId, types, query, limit, offset, refresh = false, expectedGeneration = null
  } = {}) => {
    const request = {
      selectedTypes: normalizeGalleryTypes(types),
      search: normalizeGalleryQuery(query),
      page: normalizeGalleryPage({ limit, offset }),
      expectedGeneration
    };
    const operation = (context) => listContext(context, request);
    if (!request.page) {
      return withReconciledIndex(projectId, operation, { allowStored: true });
    }
    return refresh
      ? withReconciledIndex(projectId, operation, { allowStored: false })
      : withCachedIndex(projectId, operation);
  };

  const getImage = async ({ projectId, imageId } = {}) => {
    const idValue = assertImageId(imageId);
    return withCachedIndex(projectId, async ({ id, projectRoot, paths, index }) => {
      const indexed = findReceipt(index, idValue);
      const receipt = await readStoredReceiptImpl(projectRoot, paths, idValue, { expected: indexed });
      await readVerifiedPngImpl(projectRoot, receipt.blobPath, { expected: receipt.source });
      return {
        version: 1,
        projectId: id,
        imageId: receipt.imageId,
        prompt: receipt.prompt,
        promptSource: receipt.promptSource,
        promptAvailable: Boolean(receipt.prompt),
        revisionInstruction: receipt.revisionInstruction || null
      };
    });
  };

  const readImage = async ({ projectId, imageId } = {}) => {
    const idValue = assertImageId(imageId);
    return withCachedIndex(projectId, async ({ projectRoot, paths, index }) => {
      const indexed = findReceipt(index, idValue);
      const receipt = await readStoredReceiptImpl(projectRoot, paths, idValue, { expected: indexed });
      const verified = await readVerifiedPngImpl(projectRoot, receipt.blobPath, {
        expected: receipt.source
      });
      return {
        bytes: verified.bytes,
        etag: `"${verified.snapshot.sha256}"`,
        lastModified: new Date(verified.mtimeMs).toUTCString()
      };
    });
  };

  const listVersions = async ({
    projectId, assetId, limit = 50, offset = 0, expectedGeneration = null
  } = {}) => {
    const page = normalizeGalleryPage({ limit, offset });
    return withCachedIndex(projectId, ({ id, index }) => buildGalleryVersionPage({
      projectId: id,
      index,
      assetId,
      page,
      expectedGeneration
    }));
  };

  const readThumbnail = async ({ projectId, imageId } = {}) => {
    const idValue = assertImageId(imageId);
    const source = await withCachedIndex(projectId, async ({ id, projectRoot, rootIdentity, paths, index }) => {
      const indexed = findReceipt(index, idValue);
      const receipt = await readStoredReceiptImpl(projectRoot, paths, idValue, { expected: indexed });
      return Object.freeze({ id, projectRoot, rootIdentity, source: receipt.source });
    });
    const verified = await readOrCreateGalleryThumbnail(source.projectRoot, source.source, {
      ...(generateThumbnailImpl ? { generate: generateThumbnailImpl } : {})
    });
    await assertRootIdentityUnchanged(source);
    return {
      bytes: verified.bytes,
      etag: `"${verified.snapshot.sha256}"`,
      lastModified: new Date(verified.mtimeMs).toUTCString()
    };
  };

  const getRevisionSources = async ({ projectId, imageIds } = {}) => {
    const idValues = normalizeImageIds(imageIds);
    return withCachedIndex(projectId, async ({ projectRoot, rootIdentity, paths, index }) => Promise.all(idValues.map(async (idValue) => {
      const indexed = findReceipt(index, idValue);
      const receipt = await readStoredReceiptImpl(projectRoot, paths, idValue, { expected: indexed });
      const verified = await readVerifiedPngImpl(projectRoot, receipt.blobPath, {
        expected: receipt.source
      });
      return Object.freeze({
        projectRoot,
        rootIdentity,
        sourcePath: receipt.blobPath,
        imageId: receipt.imageId,
        size: verified.snapshot.size,
        sha256: verified.snapshot.sha256,
        width: verified.snapshot.width,
        height: verified.snapshot.height,
        assetKey: receipt.assetKey,
        assetId: receipt.assetId,
        assetName: receipt.assetName,
        assetType: receipt.assetType,
        backend: receipt.backend,
        prompt: receipt.prompt,
        promptSource: receipt.promptSource,
        parentImageId: receipt.parentImageId,
        createdAt: receipt.createdAt
      });
    })));
  };

  const getRevisionSource = async ({ projectId, imageId } = {}) => {
    assertImageId(imageId);
    const [source] = await getRevisionSources({ projectId, imageIds: [imageId] });
    return source;
  };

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
        const context = await reconcileAndCache(prepared, { allowStored: false });
        await assertRootIdentityUnchanged(context);
        if (normalized.parentImageId) {
          const parent = findReceipt(context.index, normalized.parentImageId);
          if (parent.assetKey !== normalized.assetKey) {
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
        const receipts = new Map(context.index.receipts.map((item) => [item.imageId, item]));
        receipts.set(stored.imageId, stored);
        const next = await rebuildAndCache(context, receipts, normalizeClock(clock));
        return {
          version: 1,
          projectId: id,
          imageId: normalized.imageId,
          assetId: normalized.assetId,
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
        const context = await reconcileAndCache(prepared, { allowStored: false });
        const checkpoint = () => assertRootIdentityUnchanged(context);
        await checkpoint();
        const receipt = findReceipt(context.index, idValue);
        const nowIso = normalizeClock(clock);
        await updateCurrentState(
          projectRoot,
          context.paths,
          context.index,
          receipt,
          nowIso,
          { beforeWrite: checkpoint }
        );
        await checkpoint();
        const receipts = new Map(context.index.receipts.map((item) => [item.imageId, item]));
        const next = await rebuildAndCache(context, receipts, nowIso);
        return {
          version: 1,
          projectId: id,
          assetId: receipt.assetId,
          imageId: receipt.imageId,
          currentImageId: next.index.currentByAsset[receipt.assetKey]
        };
      });
    }, { invalidateOnError: true });
  };

  return Object.freeze({
    list,
    listVersions,
    getImage,
    readImage,
    readThumbnail,
    getRevisionSource,
    getRevisionSources,
    setCurrent,
    registerReceipt,
    reconcile
  });
}
