import { createHash } from 'node:crypto';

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
  IMAGE_GROUP_ID_PATTERN,
  normalizeImageIds
} from './service-contracts.mjs';
import { mapWithConcurrency } from './async-pool.mjs';
import { fail } from './errors.mjs';
import { readOrCreateGalleryThumbnail } from './thumbnail-store.mjs';
import { readOrCreateGalleryPreview } from './preview-store.mjs';

const GENERATION_PATTERN = /^[a-f0-9]{64}$/u;
const DEFAULT_IMAGE_GROUP_HISTORY_PAGE_SIZE = 24;

const assertAssetId = (value) => {
  if (typeof value !== 'string' || !value.trim() || value.length > 128
    || value.includes('\0') || value.includes('/')) {
    fail('INVALID_GALLERY_ASSET_ID', '图库资产编号无效');
  }
  return value;
};

const versionDto = (receipt, index, groupId) => ({
  imageId: receipt.imageId,
  groupId,
  assetId: receipt.assetId,
  parentImageId: receipt.parentImageId,
  ...(receipt.sourceReference ? { sourceImageId: receipt.sourceReference.imageId } : {}),
  createdAt: receipt.createdAt,
  backend: receipt.backend,
  originKind: receipt.originKind,
  sourceName: receipt.sourceName ?? null,
  importId: receipt.importId ?? null,
  storageAssetId: receipt.storageAssetId ?? receipt.assetId,
  storageAssetType: receipt.storageAssetType ?? receipt.assetType,
  ...(receipt.binding ? { binding: receipt.binding } : {}),
  promptSource: receipt.promptSource,
  promptAvailable: receipt.promptAvailable,
  revisionInstruction: null,
  reviewStatus: index.currentByGroup[groupId] === receipt.imageId
    ? 'current'
    : (receipt.imageOwner || receipt.outputPurpose === 'primary')
      && receipt.storedStatus === 'pending'
      && !index.approvedImageIds.includes(receipt.imageId)
      ? 'pending'
      : 'history',
  width: receipt.source.width ?? null,
  height: receipt.source.height ?? null,
  integrityStatus: receipt.integrityStatus,
  lineageStatus: receipt.lineageStatus,
  ...(receipt.outputPurpose !== 'primary' ? { outputPurpose: receipt.outputPurpose } : {}),
  ...(receipt.derivation ? {
    derivationPresetId: receipt.derivation.presetId,
    derivationPresetVersion: receipt.derivation.presetVersion,
    derivationTitle: receipt.derivation.presetTitle
  } : {})
});

const imageGroupsForAsset = (index, assetId) => {
  const matched = new Map();
  for (const receipt of index.receipts) {
    if (receipt.assetId !== assetId) continue;
    const versions = matched.get(receipt.assetKey) ?? [];
    versions.push(receipt);
    matched.set(receipt.assetKey, versions);
  }
  if (!matched.size) fail('GALLERY_ASSET_NOT_FOUND', '图库资产不存在', { status: 404 });
  if (matched.size !== 1) fail('GALLERY_ASSET_CONFLICT', '图库资产编号存在冲突', { status: 409 });
  const [[, versions]] = matched;
  const grouped = new Map();
  for (const receipt of versions) {
    const groupVersions = grouped.get(receipt.groupId) ?? [];
    groupVersions.push(receipt);
    grouped.set(receipt.groupId, groupVersions);
  }
  return [...grouped].map(([groupId, groupVersions]) => {
    const currentVersionId = index.currentByGroup[groupId];
    const current = groupVersions.find((item) => item.imageId === currentVersionId);
    const purposes = new Set(groupVersions.map((item) => item.outputPurpose));
    if (!groupId || !current || purposes.size !== 1) {
      fail('GALLERY_GROUP_STATE_INVALID', '图片组当前版本状态无效', { status: 409 });
    }
    return { groupId, current, versions: groupVersions, purpose: current.outputPurpose };
  }).sort((left, right) => (
    Number(right.purpose === 'primary') - Number(left.purpose === 'primary')
    || left.purpose.localeCompare(right.purpose)
  ));
};

const imageGroupById = (index, groupId) => {
  if (typeof groupId !== 'string' || !IMAGE_GROUP_ID_PATTERN.test(groupId)) {
    fail('INVALID_GALLERY_GROUP_ID', '图片组编号无效');
  }
  const versions = index.receipts.filter((receipt) => (
    receipt.groupId === groupId
  ));
  const currentVersionId = index.currentByGroup[groupId];
  const current = versions.find((item) => item.imageId === currentVersionId);
  if (!versions.length || !current) {
    fail('GALLERY_IMAGE_GROUP_NOT_FOUND', '图片组不存在', { status: 404 });
  }
  const purposes = new Set(versions.map((item) => item.outputPurpose));
  if (purposes.size !== 1) {
    fail('GALLERY_GROUP_STATE_INVALID', '图片组用途状态无效', { status: 409 });
  }
  return { groupId, current, versions, purpose: current.outputPurpose };
};

const compareGroupHistory = (left, right) => (
  Date.parse(right.createdAt) - Date.parse(left.createdAt)
  || right.imageId.localeCompare(left.imageId)
);

const imageGroupHistoryGeneration = (group) => {
  const hash = createHash('sha256')
    .update(group.groupId).update('\0')
    .update(group.current.imageId).update('\0');
  for (const version of [...group.versions].sort(compareGroupHistory)) {
    hash.update(version.imageId).update('\0');
  }
  return hash.digest('hex');
};

export const buildImageGroupHistoryPage = ({
  projectId,
  index,
  groupId,
  page,
  expectedGeneration = null
}) => {
  const group = imageGroupById(index, groupId);
  const generation = imageGroupHistoryGeneration(group);
  if (expectedGeneration !== null && expectedGeneration !== generation) {
    fail('GALLERY_IMAGE_GROUP_HISTORY_CHANGED', '图片组历史已变化，请刷新后继续浏览', {
      status: 409
    });
  }
  const history = group.versions
    .filter((item) => item.imageId !== group.current.imageId)
    .sort(compareGroupHistory);
  if (page.offset > history.length) {
    fail('INVALID_GALLERY_PAGE', '图片组历史分页偏移超出结果边界');
  }
  const versions = history
    .slice(page.offset, page.offset + page.limit)
    .map((item) => versionDto(item, index, group.groupId));
  const consumed = page.offset + versions.length;
  return {
    version: 1,
    projectId,
    groupId: group.groupId,
    purpose: group.purpose,
    generation,
    versions,
    page: {
      offset: page.offset,
      limit: page.limit,
      total: history.length,
      nextOffset: consumed < history.length ? consumed : null
    }
  };
};

const revisionHistoryItem = (item, index) => ({
  imageId: item.imageId,
  assetId: item.assetId,
  assetName: item.assetName,
  assetType: item.assetType,
  groupId: item.groupId,
  currentImageId: index.currentByGroup[item.groupId] ?? null,
  purpose: item.outputPurpose ?? 'primary',
  purposeTitle: item.derivation?.presetTitle ?? null,
  revisionNumber: item.revisionNumber ?? 0,
  createdAt: item.createdAt,
  parentImageId: item.parentImageId,
  parentDeleted: item.parentDeleted === true,
  integrityStatus: item.integrityStatus,
  lineageStatus: item.lineageStatus
});

export const buildGalleryRevisionHistoryPage = ({
  projectId,
  index,
  selectedTypes,
  search,
  page,
  expectedGeneration = null
}) => {
  if (expectedGeneration !== null && (typeof expectedGeneration !== 'string'
    || !GENERATION_PATTERN.test(expectedGeneration))) {
    fail('INVALID_GALLERY_PAGE', '返修历史 generation 无效');
  }
  if (page.offset > 0 && expectedGeneration === null) {
    fail('INVALID_GALLERY_PAGE', '返修历史后续页必须绑定 generation');
  }
  const items = index.receipts.filter((item) => (
    index.currentByGroup[item.groupId] !== item.imageId
    && (!selectedTypes || selectedTypes.has(item.assetType))
    && (!search || `${item.assetId} ${item.assetName}`.toLocaleLowerCase().includes(search))
  )).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)
    || b.imageId.localeCompare(a.imageId))
    .map((item) => revisionHistoryItem(item, index));
  const generation = createHash('sha256').update(JSON.stringify(items)).digest('hex');
  if (expectedGeneration !== null && expectedGeneration !== generation) {
    fail('GALLERY_REVISION_HISTORY_CHANGED', '返修历史已变化，请从第一页重载', {
      status: 409
    });
  }
  if (page.offset > items.length) {
    fail('INVALID_GALLERY_PAGE', '返修历史分页偏移超出结果边界');
  }
  const selected = items.slice(page.offset, page.offset + page.limit);
  const consumed = page.offset + selected.length;
  return Object.freeze({
    version: 2,
    projectId,
    generation,
    items: Object.freeze(selected),
    page: Object.freeze({
      offset: page.offset,
      limit: page.limit,
      total: items.length,
      nextOffset: consumed < items.length ? consumed : null
    })
  });
};

const groupSummary = (group, index) => ({
  groupId: group.groupId,
  groupType: group.purpose === 'primary' ? 'primary' : 'derived',
  purpose: group.purpose,
  assetId: group.current.assetId,
  assetName: group.current.assetName,
  assetType: group.current.assetType,
  currentVersionId: group.current.imageId,
  currentVersion: versionDto(group.current, index, group.groupId),
  versionCount: group.versions.length,
  historyVersionCount: group.versions.length - 1
});

export function createGalleryReadOperations({
  withReconciledIndex,
  withCachedIndex,
  readStoredReceipt,
  readVerifiedPng,
  generateThumbnail,
  generatePreview,
  assertRootIdentityUnchanged
}) {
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

  const listRevisionHistory = async ({
    projectId, types, query, limit = 48, offset = 0, expectedGeneration = null
  } = {}) => {
    const selectedTypes = normalizeGalleryTypes(types);
    const search = normalizeGalleryQuery(query);
    const page = normalizeGalleryPage({ limit, offset });
    return withCachedIndex(projectId, ({ id, index }) => buildGalleryRevisionHistoryPage({
      projectId: id,
      index,
      selectedTypes,
      search,
      page,
      expectedGeneration
    }));
  };

  const listImageGroups = async ({ projectId, assetId } = {}) => {
    const requestedAssetId = assertAssetId(assetId);
    return withCachedIndex(projectId, ({ id, index }) => {
      const groups = imageGroupsForAsset(index, requestedAssetId);
      return {
        version: 3,
        projectId: id,
        assetId: requestedAssetId,
        groups: groups.map((group) => groupSummary(group, index))
      };
    });
  };

  const getImageGroup = async ({ projectId, groupId } = {}) => withCachedIndex(
    projectId,
    ({ id, index }) => {
      const group = imageGroupById(index, groupId);
      const history = group.versions
        .filter((item) => item.imageId !== group.current.imageId)
        .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt)
          || right.imageId.localeCompare(left.imageId));
      return {
        version: 3,
        projectId: id,
        groupId: group.groupId,
        groupType: group.purpose === 'primary' ? 'primary' : 'derived',
        purpose: group.purpose,
        assetId: group.current.assetId,
        assetName: group.current.assetName,
        assetType: group.current.assetType,
        currentVersionId: group.current.imageId,
        currentVersion: versionDto(group.current, index, group.groupId),
        historyVersions: history.map((item) => versionDto(item, index, group.groupId))
      };
    }
  );

  const getImageGroupCurrentVersion = async ({ projectId, groupId } = {}) => withCachedIndex(
    projectId,
    ({ id, index }) => {
      const group = imageGroupById(index, groupId);
      return {
        version: 3,
        projectId: id,
        groupId: group.groupId,
        purpose: group.purpose,
        currentVersionId: group.current.imageId,
        currentVersion: versionDto(group.current, index, group.groupId)
      };
    }
  );

  const listImageGroupHistory = async ({
    projectId,
    groupId,
    limit = DEFAULT_IMAGE_GROUP_HISTORY_PAGE_SIZE,
    offset = 0,
    expectedGeneration = null
  } = {}) => {
    const page = normalizeGalleryPage({ limit, offset });
    if (expectedGeneration !== null && (typeof expectedGeneration !== 'string'
      || !GENERATION_PATTERN.test(expectedGeneration))) {
      fail('INVALID_GALLERY_PAGE', '图片组历史 generation 无效');
    }
    if (page.offset > 0 && expectedGeneration === null) {
      fail('INVALID_GALLERY_PAGE', '后续图片组历史分页必须绑定 generation');
    }
    return withCachedIndex(projectId, ({ id, index }) => buildImageGroupHistoryPage({
      projectId: id,
      index,
      groupId,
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

  const readPreview = async ({ projectId, imageId } = {}) => {
    const idValue = assertImageId(imageId);
    const source = await withCachedIndex(projectId, async ({
      id, projectRoot, rootIdentity, paths, index
    }) => {
      const indexed = findReceipt(index, idValue);
      const receipt = await readStoredReceipt(projectRoot, paths, idValue, { expected: indexed });
      return Object.freeze({ id, projectRoot, rootIdentity, source: receipt.source });
    });
    const verified = await readOrCreateGalleryPreview(source.projectRoot, source.source, {
      ...(generatePreview ? { generate: generatePreview } : {})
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
        assetKey: indexed.storageAssetKey,
        assetId: indexed.storageAssetId,
        assetName: indexed.storageAssetName,
        assetType: indexed.storageAssetType,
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
        groupId: indexed.groupId,
        ...(receipt.imageOwner ? { imageOwner: receipt.imageOwner, sourceReference: receipt.sourceReference } : {}),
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
    list,
    listVersions,
    listRevisionHistory,
    listImageGroups,
    getImageGroup,
    getImageGroupCurrentVersion,
    listImageGroupHistory,
    getImage,
    readImage,
    readThumbnail,
    readPreview,
    getRevisionSource,
    getRevisionSources,
    reconcile
  });
}
