import {
  buildGalleryList,
  buildGalleryVersionPage,
  normalizeGalleryPage,
  normalizeGalleryQuery,
  normalizeGalleryTypes
} from './list-contracts.mjs';
import {
  assertImageId,
  findReceipt,
  normalizeImageIds
} from './service-contracts.mjs';
import { mapWithConcurrency } from './async-pool.mjs';
import { readOrCreateGalleryThumbnail } from './thumbnail-store.mjs';
import { createImageGroupReadOperations } from './image-group-read-operations.mjs';

export function createGalleryReadOperations({
  withReconciledIndex,
  withCachedIndex,
  readStoredReceipt,
  readVerifiedPng,
  generateThumbnail,
  assertRootIdentityUnchanged
}) {
  const imageGroupReads = createImageGroupReadOperations({ withCachedIndex });
  const listContext = async (context, {
    selectedTypes, search, page, expectedGeneration = null
  }) => buildGalleryList({
    projectId: context.id,
    index: context.index,
    types: selectedTypes,
    query: search,
    page,
    expectedGeneration,
    loadReceipt: (indexed) => readStoredReceipt(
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
      const receipt = await readStoredReceipt(projectRoot, paths, idValue, { expected: indexed });
      await readVerifiedPng(projectRoot, receipt.blobPath, { expected: receipt.source });
      return {
        version: receipt.promptLineage ? 2 : 1,
        projectId: id,
        imageId: receipt.imageId,
        prompt: receipt.prompt,
        promptSource: receipt.promptSource,
        promptAvailable: Boolean(receipt.prompt),
        revisionInstruction: receipt.revisionInstruction || null,
        ...(receipt.promptLineage ? { promptLineage: receipt.promptLineage } : {})
      };
    });
  };

  const readImage = async ({ projectId, imageId } = {}) => {
    const idValue = assertImageId(imageId);
    return withCachedIndex(projectId, async ({ projectRoot, paths, index }) => {
      const indexed = findReceipt(index, idValue);
      const receipt = await readStoredReceipt(projectRoot, paths, idValue, { expected: indexed });
      const verified = await readVerifiedPng(projectRoot, receipt.blobPath, {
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
    const source = await withCachedIndex(projectId, async ({
      id, projectRoot, rootIdentity, paths, index
    }) => {
      const indexed = findReceipt(index, idValue);
      const receipt = await readStoredReceipt(projectRoot, paths, idValue, { expected: indexed });
      return Object.freeze({ id, projectRoot, rootIdentity, source: receipt.source });
    });
    const verified = await readOrCreateGalleryThumbnail(source.projectRoot, source.source, {
      ...(generateThumbnail ? { generate: generateThumbnail } : {})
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
    return withCachedIndex(projectId, async ({
      projectRoot, rootIdentity, paths, index
    }) => mapWithConcurrency(idValues, 8, async (idValue) => {
      const indexed = findReceipt(index, idValue);
      const receipt = await readStoredReceipt(projectRoot, paths, idValue, { expected: indexed });
      const verified = await readVerifiedPng(projectRoot, receipt.blobPath, {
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
        effectiveAssetKey: indexed.assetKey,
        effectiveAssetId: indexed.assetId,
        effectiveAssetName: indexed.assetName,
        effectiveAssetType: indexed.assetType,
        binding: indexed.binding ?? null,
        originKind: indexed.originKind,
        sourceName: indexed.sourceName ?? null,
        importId: indexed.importId ?? null,
        backend: receipt.backend,
        prompt: receipt.prompt,
        promptSource: receipt.promptSource,
        parentImageId: receipt.parentImageId,
        outputPurpose: receipt.outputPurpose ?? 'primary',
        derivation: receipt.derivation ?? null,
        createdAt: receipt.createdAt
      });
    }));
  };

  const getRevisionSource = async ({ projectId, imageId } = {}) => {
    assertImageId(imageId);
    const [source] = await getRevisionSources({ projectId, imageIds: [imageId] });
    return source;
  };

  return Object.freeze({
    ...imageGroupReads,
    list,
    listVersions,
    getImage,
    readImage,
    readThumbnail,
    getRevisionSource,
    getRevisionSources,
    reconcile
  });
}
