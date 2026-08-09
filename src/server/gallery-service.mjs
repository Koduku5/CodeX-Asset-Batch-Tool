import {
  GALLERY_TYPES,
  IMAGE_ID_PATTERN,
  PROJECT_ID_PATTERN,
  PROMPT_PREVIEW_LENGTH
} from './gallery/constants.mjs';
import { GalleryServiceError, fail } from './gallery/errors.mjs';
import {
  buildAndStoreIndex,
  loadReceipts,
  prepareGalleryStorage,
  storeImmutableReceipt,
  updateCurrentState
} from './gallery/gallery-index.mjs';
import { scanHistoricalImages } from './gallery/historical-import.mjs';
import {
  cleanText,
  normalizeReceipt,
  receiptSourcePath
} from './gallery/receipt-contracts.mjs';
import {
  identifyCanonicalProjectRoot,
  readVerifiedPng,
  rootFromResolution
} from './gallery/path-safety.mjs';

export { GalleryServiceError } from './gallery/errors.mjs';
export {
  GALLERY_TYPES,
  IMAGE_ID_PATTERN,
  MAX_GALLERY_IMAGE_BYTES
} from './gallery/constants.mjs';

const TYPE_SET = new Set(GALLERY_TYPES);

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

const normalizeTypes = (types) => {
  if (types === undefined || types === null) return null;
  if (!Array.isArray(types) || types.some((type) => !TYPE_SET.has(type))) {
    fail('INVALID_GALLERY_FILTER', '图库资产类型筛选无效');
  }
  return new Set(types);
};

const normalizeQuery = (query) => {
  if (query === undefined || query === null) return '';
  if (typeof query !== 'string' || query.length > 256) {
    fail('INVALID_GALLERY_QUERY', '图库搜索条件无效');
  }
  return query.trim().toLocaleLowerCase();
};

const reviewStatus = (receipt, index) => {
  if (index.currentByAsset[receipt.assetKey] === receipt.imageId) return 'current';
  if (receipt.storedStatus === 'pending' && !index.approvedImageIds.includes(receipt.imageId)) {
    return 'pending';
  }
  return 'history';
};

const promptPreview = (prompt) => {
  if (!prompt) return null;
  return [...prompt].slice(0, PROMPT_PREVIEW_LENGTH).join('');
};

const versionDto = (receipt, index) => {
  const preview = promptPreview(receipt.prompt);
  return {
    imageId: receipt.imageId,
    parentImageId: receipt.parentImageId,
    createdAt: receipt.createdAt,
    backend: receipt.backend,
    promptSource: receipt.promptSource,
    promptAvailable: Boolean(receipt.prompt),
    ...(preview ? { promptPreview: preview } : {}),
    revisionInstruction: receipt.revisionInstruction,
    reviewStatus: reviewStatus(receipt, index),
    width: receipt.source.width ?? null,
    height: receipt.source.height ?? null
  };
};

const stateDto = ({ projectId, index, types = null, query = '' }) => {
  const grouped = new Map();
  for (const receipt of index.receipts) {
    if (!grouped.has(receipt.assetKey)) grouped.set(receipt.assetKey, []);
    grouped.get(receipt.assetKey).push(receipt);
  }
  const assets = [];
  for (const versions of grouped.values()) {
    const currentImageId = index.currentByAsset[versions[0].assetKey];
    const current = versions.find((item) => item.imageId === currentImageId) ?? versions[0];
    if (types && !types.has(current.assetType)) continue;
    if (query && !`${current.assetId}\0${current.assetName}`.toLocaleLowerCase().includes(query)) continue;
    const ordered = [...versions].sort((left, right) => (
      Date.parse(right.createdAt) - Date.parse(left.createdAt)
      || right.imageId.localeCompare(left.imageId)
    ));
    assets.push({
      assetId: current.assetId,
      assetName: current.assetName,
      assetType: current.assetType,
      currentImageId,
      pendingReviewCount: ordered.filter((item) => reviewStatus(item, index) === 'pending').length,
      versions: ordered.map((item) => versionDto(item, index))
    });
  }
  const typeOrder = new Map(GALLERY_TYPES.map((type, indexValue) => [type, indexValue]));
  assets.sort((left, right) => (
    typeOrder.get(left.assetType) - typeOrder.get(right.assetType)
    || left.assetId.localeCompare(right.assetId)
    || left.assetName.localeCompare(right.assetName)
  ));
  return { version: 1, projectId, assets };
};

const findReceipt = (index, imageId) => {
  const receipt = index.receipts.find((item) => item.imageId === imageId);
  if (!receipt) fail('GALLERY_IMAGE_NOT_FOUND', '图库图片不存在', { status: 404 });
  return receipt;
};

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
  if (typeof loadReceiptsImpl !== 'function'
    || typeof scanHistoricalImagesImpl !== 'function'
    || typeof readVerifiedPngImpl !== 'function') {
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

  const reconcileInternal = async ({ id, projectRoot, rootIdentity }) => {
    const rootContext = { id, projectRoot, rootIdentity };
    const checkpoint = () => assertRootIdentityUnchanged(rootContext);
    await checkpoint();
    const paths = await prepareGalleryStorage(projectRoot, { beforeWrite: checkpoint });
    await checkpoint();
    const receipts = await loadReceiptsImpl(projectRoot, paths);
    await checkpoint();
    const historical = await scanHistoricalImagesImpl(projectRoot);
    await checkpoint();
    for (const imported of historical) {
      if (receipts.has(imported.imageId)) continue;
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

  const reconcileAndCache = async (prepared) => cacheContext(
    await reconcileInternal(prepared)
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

  const withReconciledIndex = async (projectId, operation) => {
    const id = assertProjectId(projectId);
    return serializeWithCacheSafety(id, async () => {
      const prepared = await prepare(id);
      invalidateChangedRoot(id, prepared);
      const context = await reconcileAndCache(prepared);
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

  const reconcile = async ({ projectId } = {}) => withReconciledIndex(projectId, ({ id, index }) => (
    stateDto({ projectId: id, index })
  ));

  const list = async ({ projectId, types, query } = {}) => {
    const selectedTypes = normalizeTypes(types);
    const search = normalizeQuery(query);
    return withReconciledIndex(projectId, ({ id, index }) => stateDto({
      projectId: id,
      index,
      types: selectedTypes,
      query: search
    }));
  };

  const getImage = async ({ projectId, imageId } = {}) => {
    const idValue = assertImageId(imageId);
    return withCachedIndex(projectId, async ({ id, projectRoot, index }) => {
      const receipt = findReceipt(index, idValue);
      await readVerifiedPngImpl(projectRoot, receipt.source.path, { expected: receipt.source });
      return {
        version: 1,
        projectId: id,
        imageId: receipt.imageId,
        prompt: receipt.prompt,
        promptSource: receipt.promptSource,
        promptAvailable: Boolean(receipt.prompt)
      };
    });
  };

  const readImage = async ({ projectId, imageId } = {}) => {
    const idValue = assertImageId(imageId);
    return withCachedIndex(projectId, async ({ projectRoot, index }) => {
      const receipt = findReceipt(index, idValue);
      const verified = await readVerifiedPngImpl(projectRoot, receipt.source.path, {
        expected: receipt.source
      });
      return {
        bytes: verified.bytes,
        etag: `"${verified.snapshot.sha256}"`,
        lastModified: new Date(verified.mtimeMs).toUTCString()
      };
    });
  };

  const getRevisionSources = async ({ projectId, imageIds } = {}) => {
    const idValues = normalizeImageIds(imageIds);
    return withCachedIndex(projectId, async ({ projectRoot, index }) => Promise.all(idValues.map(async (idValue) => {
      const receipt = findReceipt(index, idValue);
      const verified = await readVerifiedPngImpl(projectRoot, receipt.source.path, {
        expected: receipt.source
      });
      return Object.freeze({
        projectRoot,
        sourcePath: receipt.source.path,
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
        const context = await reconcileAndCache(prepared);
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
        const context = await reconcileAndCache(prepared);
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
    getImage,
    readImage,
    getRevisionSource,
    getRevisionSources,
    setCurrent,
    registerReceipt,
    reconcile
  });
}
