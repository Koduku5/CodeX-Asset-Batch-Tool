import { createHash } from 'node:crypto';
import { join } from 'node:path';

import { GALLERY_TYPES, IMAGE_ID_PATTERN, PROJECT_ID_PATTERN } from './constants.mjs';
import { GalleryServiceError, fail } from './errors.mjs';
import {
  normalizeGalleryPage,
  normalizeGalleryQuery,
  normalizeGalleryTypes
} from './list-contracts.mjs';
import {
  identifyCanonicalProjectRoot,
  readSafeJson,
  rootFromResolution
} from './path-safety.mjs';
import { writeJsonAtomic } from './persistence.mjs';
import { assertProjectId, normalizeClock } from './service-contracts.mjs';
import { buildGalleryStyleCatalog } from './style-operations.mjs';

export const GALLERY_BROWSE_PROJECTION_VERSION = 1;
export const galleryBrowseProjectionPath = (projectRoot) => join(
  projectRoot,
  '.ka/state/gallery/browse-projection.json'
);

const TYPE_ORDER = new Map(GALLERY_TYPES.map((type, index) => [type, index]));
const GENERATION_PATTERN = /^[a-f0-9]{64}$/u;
const INTERACTION_ID_PATTERN = /^[a-f0-9]{32}$/u;
const STYLE_ID_PATTERN = /^style-[a-f0-9]{32}$/u;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const PROJECT_MODES = new Set(['ordinary', 'season']);
const BROWSE_VIEWS = new Set(['styles', 'entities']);
const FILE_OPERATION_KEYS = new Set(['lstat', 'realpath', 'readFile']);
const BROWSE_ITEM_KEYS = Object.freeze([
  'galleryStyleId', 'entityId', 'entity', 'name', 'assetType', 'assetId',
  'imageAssetId', 'currentImageId', 'coverImageId', 'versionCount',
  'pendingReviewCount', 'source', 'sortKey', 'searchText'
]);
const exactKeys = (value, keys) => value && typeof value === 'object'
  && !Array.isArray(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');

const text = (value, maximum, { empty = false } = {}) => (
  typeof value === 'string'
  && (empty || Boolean(value))
  && value.length <= maximum
  && !value.includes('\0')
);
const imageId = (value) => value === null
  || typeof value === 'string' && IMAGE_ID_PATTERN.test(value);
const seasonNumber = (value) => value === null
  || Number.isSafeInteger(value) && value > 0;

const sourceSummary = (style) => {
  const current = style.images?.find((image) => image.imageId === style.currentImageId)
    ?.crossSeasonSource ?? null;
  return {
    creationProjectId: style.creationSource?.projectId ?? null,
    creationSeasonNumber: style.creationSource?.seasonNumber ?? null,
    firstFormalProjectId: style.firstFormalBinding?.projectId ?? null,
    firstFormalSeasonNumber: style.firstFormalBinding?.seasonNumber ?? null,
    firstFormalAssetId: style.firstFormalBinding?.assetId ?? null,
    firstFormalAssetType: style.firstFormalBinding?.assetType ?? null,
    currentImageSource: current ? { ...current } : null
  };
};

const normalizedSearchText = (style) => [
  style.entity.name,
  style.name,
  style.assetId,
  style.imageAssetId,
  style.galleryStyleId
].filter(Boolean).join('\n').toLocaleLowerCase();

const sortKeyFor = ({ assetType, entity, name, galleryStyleId }) => [
  String(TYPE_ORDER.get(assetType)).padStart(2, '0'),
  entity.name.toLocaleLowerCase(),
  name.toLocaleLowerCase(),
  galleryStyleId
].join('\n');

const countPendingReviews = (receipts, approvedImageIds, currentByGroup, currentImageId) => (
  receipts.filter((receipt) => receipt
    && receipt.imageId !== (currentByGroup?.[receipt.groupId] ?? currentImageId)
    && (receipt.imageOwner || receipt.outputPurpose === 'primary')
    && receipt.storedStatus === 'pending'
    && !approvedImageIds.has(receipt.imageId)).length
);

const browseItem = (style, receiptByImageId, approvedImageIds, currentByGroup) => {
  const imageIds = new Set((style.images ?? []).map((image) => image.imageId));
  const pendingReviewCount = countPendingReviews(
    [...imageIds].map((id) => receiptByImageId.get(id)),
    approvedImageIds,
    currentByGroup,
    style.currentImageId
  );
  return {
    galleryStyleId: style.galleryStyleId,
    entityId: style.entityId,
    entity: {
      entityId: style.entity.entityId,
      name: style.entity.name,
      defaultStyleId: style.entity.defaultStyleId,
      defaultReason: style.entity.defaultReason.slice(0, 1024)
    },
    name: style.name,
    assetType: style.assetType,
    assetId: style.assetId,
    imageAssetId: style.imageAssetId,
    currentImageId: style.currentImageId,
    coverImageId: style.coverImageId ?? null,
    versionCount: imageIds.size,
    pendingReviewCount,
    source: sourceSummary(style),
    sortKey: sortKeyFor(style),
    searchText: normalizedSearchText(style)
  };
};

const legacyStyleId = (projectId, assetKey) => `style-${createHash('sha256')
  .update(JSON.stringify([projectId, assetKey])).digest('hex').slice(0, 32)}`;

const newLegacyBrowseItem = (projectId, receipt) => {
  const galleryStyleId = legacyStyleId(projectId, receipt.assetKey);
  const entityId = `legacy-${galleryStyleId}`;
  const name = receipt.assetName;
  const assetType = receipt.assetType;
  const entity = {
    entityId,
    name,
    defaultStyleId: null,
    defaultReason: '来源尚未确认基础形态'
  };
  const item = {
    galleryStyleId,
    entityId,
    entity,
    name,
    assetType,
    assetId: assetType === 'external' ? null : receipt.assetId,
    imageAssetId: receipt.assetId,
    currentImageId: null,
    coverImageId: null,
    versionCount: 0,
    pendingReviewCount: 0,
    source: {
      creationProjectId: projectId,
      creationSeasonNumber: null,
      firstFormalProjectId: assetType === 'external' ? null : projectId,
      firstFormalSeasonNumber: null,
      firstFormalAssetId: assetType === 'external' ? null : receipt.assetId,
      firstFormalAssetType: assetType === 'external' ? null : assetType,
      currentImageSource: null
    },
    sortKey: '',
    searchText: ''
  };
  item.sortKey = sortKeyFor(item);
  item.searchText = normalizedSearchText(item);
  return item;
};

const effectiveItemKey = (item) => `${item.assetType}:${item.imageAssetId}`;
const receiptStorageKey = (receipt) => `${receipt.storageAssetType ?? receipt.assetType}:${receipt.storageAssetId ?? receipt.assetId}`;

export const projectCommittedGalleryBrowseMutation = ({
  projectId,
  projection,
  index,
  updatedAt,
  affectedAssetKeys = null,
  affectedStyleIds = null,
  styleUpdates = []
}) => {
  const current = validateGalleryBrowseProjection(projection, assertProjectId(projectId));
  if (!Array.isArray(index?.receipts) || !Array.isArray(index?.approvedImageIds)
    || !Number.isFinite(Date.parse(updatedAt)) || !Array.isArray(styleUpdates)
    || !(affectedAssetKeys === null || Array.isArray(affectedAssetKeys))
    || !(affectedStyleIds === null || Array.isArray(affectedStyleIds))) {
    fail('GALLERY_BROWSE_PROJECTION_INVALID', '图库浏览局部投影输入无效', { status: 409 });
  }
  const approvedImageIds = new Set(index.approvedImageIds);
  const receiptByImageId = new Map(index.receipts.map((receipt) => [receipt.imageId, receipt]));
  const itemByStyleId = new Map(current.items.map((item) => [item.galleryStyleId, item]));
  const itemByKey = new Map(current.items.map((item) => [effectiveItemKey(item), item]));
  const requestedAssetKeys = affectedAssetKeys === null ? null : new Set(affectedAssetKeys);
  const requestedStyleIds = affectedStyleIds === null ? null : new Set(affectedStyleIds);
  const scoped = requestedAssetKeys !== null || requestedStyleIds !== null || styleUpdates.length > 0;
  const affected = new Set(requestedStyleIds ?? []);
  for (const style of styleUpdates) {
    const item = Object.freeze(browseItem(
      style, receiptByImageId, approvedImageIds, index.currentByGroup
    ));
    const previous = itemByStyleId.get(item.galleryStyleId);
    if (previous) itemByKey.delete(effectiveItemKey(previous));
    itemByStyleId.set(item.galleryStyleId, item);
    itemByKey.set(effectiveItemKey(item), item);
    affected.add(item.galleryStyleId);
  }
  const receiptsByStyleId = new Map();
  for (const receipt of index.receipts) {
    const storageKey = receiptStorageKey(receipt);
    const receiptAffected = !scoped
      || requestedAssetKeys?.has(receipt.assetKey)
      || requestedAssetKeys?.has(storageKey)
      || requestedStyleIds?.has(receipt.imageOwner?.galleryStyleId);
    let item = receipt.imageOwner
      ? itemByStyleId.get(receipt.imageOwner.galleryStyleId)
      : itemByKey.get(receipt.assetKey);
    if (!item && receiptAffected) {
      item = newLegacyBrowseItem(current.projectId, receipt);
      itemByStyleId.set(item.galleryStyleId, item);
      itemByKey.set(effectiveItemKey(item), item);
    }
    if (!item) continue;
    if (receiptAffected) affected.add(item.galleryStyleId);
    const storageItem = itemByKey.get(storageKey);
    if (receiptAffected && storageItem) affected.add(storageItem.galleryStyleId);
    const bucket = receiptsByStyleId.get(item.galleryStyleId) ?? [];
    bucket.push(receipt);
    receiptsByStyleId.set(item.galleryStyleId, bucket);
  }
  if (!scoped) {
    for (const item of current.items) {
      if (item.versionCount > 0) affected.add(item.galleryStyleId);
    }
  } else if (requestedAssetKeys) {
    for (const key of requestedAssetKeys) {
      const item = itemByKey.get(key);
      if (item) affected.add(item.galleryStyleId);
    }
  }
  const items = [...itemByStyleId.values()].map((item) => {
    if (!affected.has(item.galleryStyleId)) return item;
    const receipts = receiptsByStyleId.get(item.galleryStyleId) ?? [];
    const currentReceipt = receipts.find((receipt) => receipt.outputPurpose === 'primary'
      && index.currentByAsset?.[receipt.assetKey] === receipt.imageId) ?? null;
    const groupCurrent = receipts.find((receipt) => (
      index.currentByGroup?.[receipt.groupId] === receipt.imageId
    )) ?? null;
    const formalOrOwned = item.assetId !== null || receipts.some((receipt) => receipt.imageOwner);
    const fallbackCover = formalOrOwned ? [...receipts]
      .filter((receipt) => receipt.integrityStatus === 'available'
        && ['root', 'ok'].includes(receipt.lineageStatus))
      .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt)
        || right.imageId.localeCompare(left.imageId))[0] ?? null : null;
    const displayReceipt = currentReceipt ?? groupCurrent ?? fallbackCover;
    return Object.freeze({
      ...item,
      currentImageId: currentReceipt?.imageId ?? null,
      coverImageId: formalOrOwned ? displayReceipt?.imageId ?? null : null,
      versionCount: new Set(receipts.map((receipt) => receipt.imageId)).size,
      pendingReviewCount: countPendingReviews(
        receipts, approvedImageIds, index.currentByGroup, currentReceipt?.imageId ?? null
      ),
      source: Object.freeze({
        ...item.source,
        currentImageSource: currentReceipt?.crossSeasonSource
          ? Object.freeze({ ...currentReceipt.crossSeasonSource })
          : null
      })
    });
  }).sort(compareSortKeys);
  return Object.freeze({
    version: GALLERY_BROWSE_PROJECTION_VERSION,
    projectId: current.projectId,
    projectMode: current.projectMode,
    generation: generationOf(current.projectMode, items),
    sync: Object.freeze({ status: 'ready', updatedAt }),
    items: Object.freeze(items)
  });
};

const generationOf = (projectMode, items) => createHash('sha256')
  .update(JSON.stringify({ projectMode, items }))
  .digest('hex');
const compareSortKeys = (left, right) => left.sortKey < right.sortKey
  ? -1
  : left.sortKey > right.sortKey ? 1 : 0;

export const buildGalleryBrowseProjection = ({
  projectId,
  projectMode = 'ordinary',
  styles,
  index,
  updatedAt
}) => {
  assertProjectId(projectId);
  if (!PROJECT_MODES.has(projectMode) || !Array.isArray(styles)
    || !Array.isArray(index?.receipts) || !Array.isArray(index?.approvedImageIds)
    || !Number.isFinite(Date.parse(updatedAt))) {
    fail('GALLERY_BROWSE_PROJECTION_INVALID', '图库浏览投影输入无效', { status: 409 });
  }
  const receiptByImageId = new Map(index.receipts.map((receipt) => [receipt.imageId, receipt]));
  const approvedImageIds = new Set(index.approvedImageIds);
  const items = styles.map((style) => browseItem(
    style, receiptByImageId, approvedImageIds, index.currentByGroup
  ))
    .sort(compareSortKeys);
  return Object.freeze({
    version: GALLERY_BROWSE_PROJECTION_VERSION,
    projectId,
    projectMode,
    generation: generationOf(projectMode, items),
    sync: Object.freeze({ status: 'ready', updatedAt }),
    items: Object.freeze(items)
  });
};

const validSource = (source) => source && [
  source.creationProjectId,
  source.firstFormalProjectId
].every((value) => value === null
  || typeof value === 'string' && PROJECT_ID_PATTERN.test(value)) && [
  source.creationSeasonNumber,
  source.firstFormalSeasonNumber
].every(seasonNumber) && (source.currentImageSource === null || (
  exactKeys(source.currentImageSource, ['projectId', 'galleryStyleId', 'imageId', 'sha256'])
  && PROJECT_ID_PATTERN.test(source.currentImageSource.projectId)
  && STYLE_ID_PATTERN.test(source.currentImageSource.galleryStyleId)
  && IMAGE_ID_PATTERN.test(source.currentImageSource.imageId)
  && SHA256_PATTERN.test(source.currentImageSource.sha256)
));

const validateBrowseItem = (item) => {
  if (!exactKeys(item, BROWSE_ITEM_KEYS)
    || !exactKeys(item.entity, ['entityId', 'name', 'defaultStyleId', 'defaultReason'])
    || !exactKeys(item.source, [
      'creationProjectId', 'creationSeasonNumber', 'firstFormalProjectId',
      'firstFormalSeasonNumber', 'firstFormalAssetId', 'firstFormalAssetType',
      'currentImageSource'
    ])
    || !STYLE_ID_PATTERN.test(item.galleryStyleId)
    || !text(item.entityId, 256) || item.entity?.entityId !== item.entityId
    || !text(item.entity.name, 1024)
    || !(item.entity.defaultStyleId === null || STYLE_ID_PATTERN.test(item.entity.defaultStyleId))
    || !text(item.entity.defaultReason, 1024, { empty: true })
    || !text(item.name, 1024) || !GALLERY_TYPES.includes(item.assetType)
    || !(item.assetId === null || text(item.assetId, 256))
    || !text(item.imageAssetId, 256)
    || !imageId(item.currentImageId) || !imageId(item.coverImageId)
    || !Number.isSafeInteger(item.versionCount) || item.versionCount < 0
    || !Number.isSafeInteger(item.pendingReviewCount) || item.pendingReviewCount < 0
    || item.pendingReviewCount > item.versionCount
    || !(item.source.firstFormalAssetId === null || text(item.source.firstFormalAssetId, 256))
    || !(item.source.firstFormalAssetType === null
      || GALLERY_TYPES.includes(item.source.firstFormalAssetType))
    || ((item.source.firstFormalAssetId === null)
      !== (item.source.firstFormalAssetType === null))
    || ((item.source.firstFormalProjectId === null)
      !== (item.source.firstFormalAssetId === null))
    || (item.source.creationProjectId === null
      && item.source.creationSeasonNumber !== null)
    || !validSource(item.source)
    || !text(item.sortKey, 4096) || !text(item.searchText, 8192, { empty: true })) {
    fail('GALLERY_BROWSE_PROJECTION_INVALID', '图库浏览投影条目无效', { status: 409 });
  }
  return Object.freeze({
    ...item,
    entity: Object.freeze({ ...item.entity }),
    source: Object.freeze({ ...item.source })
  });
};

export const validateGalleryBrowseProjection = (value, expectedProjectId) => {
  if (!exactKeys(value, [
    'version', 'projectId', 'projectMode', 'generation', 'sync', 'items'
  ]) || !exactKeys(value.sync, ['status', 'updatedAt'])
    || value.version !== GALLERY_BROWSE_PROJECTION_VERSION
    || value.projectId !== expectedProjectId || !PROJECT_MODES.has(value.projectMode)
    || !GENERATION_PATTERN.test(value.generation) || value.sync?.status !== 'ready'
    || !Number.isFinite(Date.parse(value.sync.updatedAt)) || !Array.isArray(value.items)) {
    fail('GALLERY_BROWSE_PROJECTION_INVALID', '图库浏览投影无效', { status: 409 });
  }
  const items = value.items.map(validateBrowseItem);
  if (new Set(items.map((item) => item.galleryStyleId)).size !== items.length
    || items.some((item, index) => index > 0
      && compareSortKeys(items[index - 1], item) > 0)
    || generationOf(value.projectMode, items) !== value.generation) {
    fail('GALLERY_BROWSE_PROJECTION_INVALID', '图库浏览投影代际或排序无效', { status: 409 });
  }
  return Object.freeze({
    version: GALLERY_BROWSE_PROJECTION_VERSION,
    projectId: value.projectId,
    projectMode: value.projectMode,
    generation: value.generation,
    sync: Object.freeze({ ...value.sync }),
    items: Object.freeze(items)
  });
};

const assertInteractionId = (value) => {
  if (typeof value !== 'string' || !INTERACTION_ID_PATTERN.test(value)) {
    fail('INVALID_GALLERY_INTERACTION_ID', '图库交互编号无效');
  }
  return value;
};

const traceHeaders = (trace) => Object.freeze({
  'server-timing': `gallery-browse;dur=${trace.elapsedMs.toFixed(2)}`,
  'x-ka-gallery-interaction-id': trace.interactionId,
  'x-ka-gallery-request-count': String(trace.requestCount),
  'x-ka-gallery-payload-bytes': String(trace.payloadBytes),
  'x-ka-gallery-directory-traversals': '0',
  'x-ka-gallery-recursive-scans': '0',
  'x-ka-gallery-season-rebuilds': '0',
  'x-ka-gallery-model-calls': '0',
  'x-ka-gallery-production-note-generations': '0',
  'x-ka-gallery-original-image-reads': '0',
  'x-ka-gallery-image-encode-tasks': '0',
  'x-ka-gallery-lstats': String(trace.fileOperations.lstat),
  'x-ka-gallery-realpaths': String(trace.fileOperations.realpath),
  'x-ka-gallery-json-reads': String(trace.fileOperations.readFile)
});

export const createGalleryBrowseOperations = ({
  resolveProjectRoot,
  projectOperations,
  assertRootIdentityUnchanged,
  clock,
  onTrace = () => {},
  getMaintenanceStatus = () => null
}) => {
  if (typeof getMaintenanceStatus !== 'function') {
    throw new TypeError('gallery maintenance status reader must be a function');
  }
  const resolveReadRoot = async (projectId, observe) => {
    const resolution = await resolveProjectRoot(projectId);
    return identifyCanonicalProjectRoot(rootFromResolution(resolution), {
      onFileOperation: observe
    });
  };

  const publishProjection = async (context, onProgress = () => {}) => {
    const catalog = await buildGalleryStyleCatalog(context);
    onProgress({ phase: 'publishing', processed: 0, total: catalog.styles.length });
    const metadata = await readSafeJson(
      context.projectRoot,
      join(context.projectRoot, '.ka/project.json'),
      { optional: true }
    );
    const projection = buildGalleryBrowseProjection({
      projectId: context.id,
      projectMode: metadata?.seriesAssets?.enabled === true ? 'season' : 'ordinary',
      styles: catalog.styles,
      index: context.index,
      updatedAt: normalizeClock(clock)
    });
    await writeJsonAtomic(
      context.projectRoot,
      galleryBrowseProjectionPath(context.projectRoot),
      projection,
      { beforeWrite: () => assertRootIdentityUnchanged(context) }
    );
    onProgress({
      phase: 'publishing',
      processed: catalog.styles.length,
      total: catalog.styles.length
    });
    return Object.freeze({
      version: GALLERY_BROWSE_PROJECTION_VERSION,
      projectId: context.id,
      generation: projection.generation,
      itemCount: projection.items.length
    });
  };

  const listBrowseWithTrace = async ({
    projectId,
    types,
    query,
    limit = 48,
    offset = 0,
    expectedGeneration = null,
    view = 'styles',
    entityId = null,
    interactionId
  } = {}) => {
    const startedAt = performance.now();
    const id = assertProjectId(projectId);
    const interaction = assertInteractionId(interactionId);
    const selectedTypes = normalizeGalleryTypes(types);
    const search = normalizeGalleryQuery(query);
    const page = normalizeGalleryPage({ limit, offset });
    if (!BROWSE_VIEWS.has(view)
      || !(entityId === null || text(entityId, 256))
      || (view === 'entities' && entityId !== null)) {
      fail('INVALID_GALLERY_QUERY', '图库浏览视图条件无效');
    }
    if (expectedGeneration !== null && (typeof expectedGeneration !== 'string'
      || !GENERATION_PATTERN.test(expectedGeneration))) {
      fail('INVALID_GALLERY_PAGE', '图库浏览 generation 无效');
    }
    if (page.offset > 0 && expectedGeneration === null) {
      fail('INVALID_GALLERY_PAGE', '图库浏览后续页必须绑定 generation');
    }
    const fileOperations = { lstat: 0, realpath: 0, readFile: 0 };
    const observe = (operation) => {
      if (FILE_OPERATION_KEYS.has(operation)) fileOperations[operation] += 1;
    };
    const root = await resolveReadRoot(id, observe);
    let raw;
    try {
      raw = await readSafeJson(root.projectRoot, galleryBrowseProjectionPath(root.projectRoot), {
        onFileOperation: observe
      });
    } catch (error) {
      if (error instanceof GalleryServiceError && error.code === 'GALLERY_DATA_MISSING') {
        fail('GALLERY_BROWSE_PROJECTION_MISSING', '图库浏览投影尚未建立', {
          status: 409,
          cause: error
        });
      }
      if (error instanceof GalleryServiceError && [
        'GALLERY_DATA_INVALID', 'GALLERY_DATA_CHANGED', 'GALLERY_DATA_UNSAFE'
      ].includes(error.code)) {
        fail('GALLERY_BROWSE_PROJECTION_INVALID', '图库浏览投影损坏', {
          status: 409,
          cause: error
        });
      }
      throw error;
    }
    const projection = validateGalleryBrowseProjection(raw, id);
    const verifiedRoot = await resolveReadRoot(id, observe);
    if (root.projectRoot !== verifiedRoot.projectRoot
      || root.rootIdentity !== verifiedRoot.rootIdentity) {
      fail('PROJECT_ROOT_CHANGED', '项目运行目录在图库浏览期间发生变化', { status: 409 });
    }
    if (expectedGeneration && projection.generation !== expectedGeneration) {
      fail('GALLERY_BROWSE_GENERATION_CHANGED', '图库浏览投影已更新，请重新载入第一页', {
        status: 409
      });
    }
    const visible = projection.items.filter((item) => (
      (item.versionCount > 0
        || projection.projectMode === 'season'
          && item.source.creationProjectId !== null
          && item.source.creationProjectId !== id)
      && (!selectedTypes || selectedTypes.has(item.assetType))
      && (entityId === null || item.entityId === entityId)
      && (!search || item.searchText.includes(search))
    ));
    const matches = view === 'styles'
      ? visible
      : [...visible.reduce((groups, item) => {
        const group = groups.get(item.entityId);
        if (group) group.push(item);
        else groups.set(item.entityId, [item]);
        return groups;
      }, new Map()).values()].map((styles) => {
        const representative = styles.find((item) => (
          item.galleryStyleId === item.entity.defaultStyleId
          && (item.currentImageId || item.coverImageId)
        )) ?? styles.find((item) => item.currentImageId || item.coverImageId)
          ?? styles.find((item) => item.galleryStyleId === item.entity.defaultStyleId)
          ?? styles[0];
        return Object.freeze({ ...representative, entityStyleCount: styles.length });
      }).sort((left, right) => {
        const leftKey = `${left.entity.name.toLocaleLowerCase()}\n${left.entityId}`;
        const rightKey = `${right.entity.name.toLocaleLowerCase()}\n${right.entityId}`;
        return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
      });
    if (page.offset > matches.length) {
      fail('INVALID_GALLERY_PAGE', '图库浏览分页偏移无效');
    }
    const pageItems = matches.slice(page.offset, page.offset + page.limit);
    const items = view === 'styles'
      ? pageItems.map((item) => Object.freeze({ ...item, entityStyleCount: null }))
      : pageItems;
    const nextOffset = page.offset + items.length < matches.length
      ? page.offset + items.length
      : null;
    const maintenance = getMaintenanceStatus(id);
    const sync = maintenance && ['pending', 'running', 'failed'].includes(maintenance.state)
      ? Object.freeze({
        status: maintenance.state === 'failed' ? 'failed' : 'syncing',
        updatedAt: projection.sync.updatedAt,
        phase: maintenance.phase,
        processed: maintenance.processed,
        total: maintenance.total,
        error: maintenance.error
      })
      : projection.sync;
    const result = Object.freeze({
      version: GALLERY_BROWSE_PROJECTION_VERSION,
      projectId: id,
      projectMode: projection.projectMode,
      generation: projection.generation,
      sync,
      items: Object.freeze(items),
      page: Object.freeze({
        offset: page.offset,
        limit: page.limit,
        total: matches.length,
        nextOffset
      })
    });
    const trace = Object.freeze({
      version: 1,
      interactionId: interaction,
      projectId: id,
      operation: 'gallery-browse-read',
      elapsedMs: Math.max(0, performance.now() - startedAt),
      payloadBytes: Buffer.byteLength(JSON.stringify(result), 'utf8'),
      requestCount: 1,
      recursiveDirectoryScanCount: 0,
      seasonRebuildCount: 0,
      modelCallCount: 0,
      productionNoteGenerationCount: 0,
      originalImageReadCount: 0,
      imageEncodeTaskCount: 0,
      fileOperations: Object.freeze({ ...fileOperations })
    });
    try { await onTrace(trace); } catch { /* Observation cannot fail a healthy read. */ }
    return Object.freeze({ page: result, trace, headers: traceHeaders(trace) });
  };

  const calibrateAndPublishBrowseProjection = ({ projectId, interactionId = null, onProgress = () => {} } = {}) => {
    const id = assertProjectId(projectId);
    if (interactionId !== null) assertInteractionId(interactionId);
    if (typeof onProgress !== 'function') throw new TypeError('gallery progress callback is required');
    return projectOperations.read(id, async (context) => {
      onProgress({
        phase: 'calibrating',
        processed: context.index.receipts.length,
        total: context.index.receipts.length
      });
      return publishProjection(context, onProgress);
    }, { freshness: 'reconciled' });
  };

  // Mutations have already rebuilt and cached their authoritative index. This
  // path publishes from that exact committed state without another reconcile
  // scan; only explicit maintenance uses rebuildBrowseProjection.
  const refreshBrowseProjection = ({
    projectId,
    affectedAssetKeys = null,
    affectedStyleIds = null,
    styleUpdates = []
  } = {}) => projectOperations.read(
    assertProjectId(projectId),
    async (context) => {
      const raw = await readSafeJson(
        context.projectRoot,
        galleryBrowseProjectionPath(context.projectRoot)
      );
      const projection = projectCommittedGalleryBrowseMutation({
        projectId: context.id,
        projection: raw,
        index: context.index,
        updatedAt: normalizeClock(clock),
        affectedAssetKeys,
        affectedStyleIds,
        styleUpdates
      });
      await writeJsonAtomic(
        context.projectRoot,
        galleryBrowseProjectionPath(context.projectRoot),
        projection,
        { beforeWrite: () => assertRootIdentityUnchanged(context) }
      );
      return Object.freeze({
        version: GALLERY_BROWSE_PROJECTION_VERSION,
        projectId: context.id,
        generation: projection.generation,
        itemCount: projection.items.length
      });
    }, { freshness: 'existing', onMissing: () => fail(
      'GALLERY_BROWSE_PROJECTION_DEFERRED', '图库权威索引尚待恢复，浏览投影稍后同步', { status: 409 }
    ) });

  return Object.freeze({
    listBrowse: async (input) => (await listBrowseWithTrace(input)).page,
    listBrowseWithTrace,
    calibrateAndPublishBrowseProjection,
    refreshBrowseProjection
  });
};
