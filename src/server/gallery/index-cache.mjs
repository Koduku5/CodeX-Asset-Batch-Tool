import { lstat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

import {
  IMAGE_ID_PATTERN,
  IMAGE_OUTPUT_RELATIVE_ROOT,
  GALLERY_ORIGIN_KINDS,
  PROMPT_SOURCES,
  TYPE_DIRECTORIES
} from './constants.mjs';
import { GalleryServiceError, fail } from './errors.mjs';
import { listSafeFiles } from './persistence.mjs';
import { validFileIdentity } from './publication-identity.mjs';
import {
  isObject,
  makeGalleryBlobPath,
  normalizeReceipt
} from './receipt-contracts.mjs';
import {
  assertSafePath,
  normalizeProjectRelativePath,
  readSafeJson
} from './path-safety.mjs';
import { resolveProjectScreenplayRoot } from '../project-storage/layout.mjs';
import { screenplayStoragePaths } from '../../../engine/scripts/lib/project-storage-layout.mjs';
import { mapWithConcurrency } from './async-pool.mjs';
import {
  imageGroupIdForReceipt,
  IMAGE_GROUP_ID_PATTERN,
  makePrimaryImageGroupId
} from './service-contracts.mjs';
import { assertStableOutputPathOwnership } from './stable-output-paths.mjs';

const INDEX_VERSION = 9;
const INTEGRITY_STATUSES = new Set(['available', 'missing', 'corrupt']);
const LINEAGE_STATUSES = new Set([
  'root', 'ok', 'missing_parent', 'parent_asset_mismatch', 'parent_group_mismatch',
  'cycle', 'ancestor_invalid'
]);
const PROMPT_SOURCE_SET = new Set(PROMPT_SOURCES);
const ORIGIN_KIND_SET = new Set(GALLERY_ORIGIN_KINDS);

const relativePath = (projectRoot, target) => (
  relative(projectRoot, target).split(sep).join('/')
);

const promptAvailable = (receipt) => typeof receipt.promptAvailable === 'boolean'
  ? receipt.promptAvailable
  : Boolean(receipt.prompt);

export const toIndexReceipt = (receipt) => Object.freeze({
  version: 4,
  kind: 'gallery-image-metadata',
  imageId: receipt.imageId,
  groupId: receipt.groupId ?? null,
  assetKey: receipt.assetKey,
  assetId: receipt.assetId,
  assetName: receipt.assetName,
  assetType: receipt.assetType,
  parentImageId: receipt.parentImageId,
  revisionNumber: receipt.revisionNumber ?? 0,
  parentDeleted: receipt.parentDeleted === true,
  ...(receipt.imageOwner ? { imageOwner: receipt.imageOwner, sourceReference: receipt.sourceReference } : {}),
  ...(receipt.crossSeasonSource ? { crossSeasonSource: receipt.crossSeasonSource } : {}),
  outputPurpose: receipt.outputPurpose ?? 'primary',
  derivation: receipt.derivation ?? null,
  backend: receipt.backend,
  originKind: receipt.originKind,
  sourceName: receipt.sourceName ?? null,
  importId: receipt.importId ?? null,
  storageAssetKey: receipt.storageAssetKey ?? receipt.assetKey,
  storageAssetId: receipt.storageAssetId ?? receipt.assetId,
  storageAssetName: receipt.storageAssetName ?? receipt.assetName,
  storageAssetType: receipt.storageAssetType ?? receipt.assetType,
  binding: receipt.binding ?? null,
  promptSource: receipt.promptSource,
  promptAvailable: promptAvailable(receipt),
  revisionInstructionAvailable: typeof receipt.revisionInstructionAvailable === 'boolean'
    ? receipt.revisionInstructionAvailable
    : Boolean(receipt.revisionInstruction),
  storedStatus: receipt.storedStatus,
  inputFingerprint: receipt.inputFingerprint,
  blobPath: receipt.blobPath,
  source: Object.freeze({ ...receipt.source }),
  ...(receipt.storageSource ? { storageSource: receipt.storageSource } : {}),
  createdAt: receipt.createdAt,
  integrityStatus: INTEGRITY_STATUSES.has(receipt.integrityStatus)
    ? receipt.integrityStatus
    : 'available',
  lineageStatus: LINEAGE_STATUSES.has(receipt.lineageStatus)
    ? receipt.lineageStatus
    : receipt.parentImageId ? 'ok' : 'root'
});

const normalizeIndexReceipt = (value) => {
  if (!isObject(value)
    || value.version !== 4
    || value.kind !== 'gallery-image-metadata'
    || !Number.isSafeInteger(value.revisionNumber) || value.revisionNumber < 0
    || typeof value.parentDeleted !== 'boolean'
    || (value.groupId !== null && !IMAGE_GROUP_ID_PATTERN.test(value.groupId))
    || Object.hasOwn(value, 'prompt')
    || Object.hasOwn(value, 'revisionInstruction')
    || typeof value.promptAvailable !== 'boolean'
    || typeof value.revisionInstructionAvailable !== 'boolean'
    || !ORIGIN_KIND_SET.has(value.originKind)
    || (value.sourceName !== null && typeof value.sourceName !== 'string')
    || (value.importId !== null && !/^[a-f0-9]{32}$/u.test(value.importId))
    || typeof value.storageAssetKey !== 'string'
    || typeof value.storageAssetId !== 'string'
    || typeof value.storageAssetName !== 'string'
    || typeof value.storageAssetType !== 'string'
    || (value.binding !== null && (!isObject(value.binding)
      || value.binding.status !== 'bound'
      || typeof value.binding.externalAssetKey !== 'string'
      || typeof value.binding.boundAt !== 'string'))
    || !PROMPT_SOURCE_SET.has(value.promptSource)
    || value.promptAvailable !== (value.promptSource !== 'unavailable')
    || !INTEGRITY_STATUSES.has(value.integrityStatus)
    || !LINEAGE_STATUSES.has(value.lineageStatus)) {
    fail('GALLERY_INDEX_INVALID', '图库索引元数据无效', { status: 409 });
  }
  const normalized = normalizeReceipt({
    ...value,
    version: value.crossSeasonSource ? 5 : value.imageOwner ? 4 : 3,
    kind: 'gallery-image-receipt',
    assetKey: value.storageAssetKey,
    assetId: value.storageAssetId,
    assetName: value.storageAssetName,
    assetType: value.storageAssetType,
    prompt: value.promptAvailable ? 'index-validation-placeholder' : '',
    revisionInstruction: value.revisionInstructionAvailable ? 'index-validation-placeholder' : '',
    blobPath: value.blobPath
  });
  const expectedGroupId = imageGroupIdForReceipt({
    ...normalized,
    assetKey: value.assetKey
  });
  if (value.groupId !== expectedGroupId) {
    fail('GALLERY_INDEX_INVALID', '图库索引图片组身份无效', { status: 409 });
  }
  if (normalized.blobPath !== makeGalleryBlobPath(normalized.source.sha256)) {
    fail('GALLERY_INDEX_INVALID', '图库索引 blob 路径无效', { status: 409 });
  }
  return toIndexReceipt({
    ...normalized,
    groupId: value.groupId,
    assetKey: value.assetKey,
    assetId: value.assetId,
    assetName: value.assetName,
    assetType: value.assetType,
    storageAssetKey: value.storageAssetKey,
    storageAssetId: value.storageAssetId,
    storageAssetName: value.storageAssetName,
    storageAssetType: value.storageAssetType,
    binding: value.binding,
    ...(value.storageSource ? { storageSource: value.storageSource } : {}),
    promptAvailable: value.promptAvailable,
    integrityStatus: value.integrityStatus,
    lineageStatus: value.lineageStatus,
    revisionNumber: value.revisionNumber,
    parentDeleted: value.parentDeleted
  });
};

export const indexReceiptMatches = (fullReceipt, indexedReceipt) => {
  const candidate = toIndexReceipt({
    ...fullReceipt,
    assetKey: indexedReceipt.assetKey,
    assetId: indexedReceipt.assetId,
    assetName: indexedReceipt.assetName,
    assetType: indexedReceipt.assetType,
    storageAssetKey: indexedReceipt.storageAssetKey,
    storageAssetId: indexedReceipt.storageAssetId,
    storageAssetName: indexedReceipt.storageAssetName,
    storageAssetType: indexedReceipt.storageAssetType,
    binding: indexedReceipt.binding,
    groupId: indexedReceipt.groupId,
    integrityStatus: indexedReceipt.integrityStatus,
    lineageStatus: indexedReceipt.lineageStatus,
    revisionNumber: indexedReceipt.revisionNumber,
    parentDeleted: indexedReceipt.parentDeleted
  });
  return JSON.stringify(candidate) === JSON.stringify(indexedReceipt);
};

const snapshotEntry = async (projectRoot, target) => {
  const path = relativePath(projectRoot, target);
  let info;
  try {
    info = await lstat(target, { bigint: true });
  } catch (error) {
    if (error?.code === 'ENOENT') {
      await assertSafePath(projectRoot, target, { mayBeMissing: true });
      return Object.freeze({ path, missing: true });
    }
    throw error;
  }
  await assertSafePath(projectRoot, target, { type: 'file' });
  if (!info.isFile() || info.isSymbolicLink()) {
    fail('GALLERY_PATH_UNSAFE', '图库快照目标不是安全文件', { status: 409 });
  }
  const identity = info.dev >= 0n && info.ino > 0n && info.birthtimeNs > 0n
    ? `${info.dev}:${info.ino}:${info.birthtimeNs}`
    : null;
  return Object.freeze({
    path,
    size: String(info.size),
    mtimeNs: String(info.mtimeNs),
    ctimeNs: String(info.ctimeNs),
    identity
  });
};

export const captureGalleryFileSnapshot = async (projectRoot, paths, receipts) => {
  const targets = new Map();
  const screenplayRoot = await resolveProjectScreenplayRoot(projectRoot);
  const storage = screenplayStoragePaths(screenplayRoot);
  const directories = [
    paths.receipts,
    ...Object.values(TYPE_DIRECTORIES).map((directoryName) => (
      join(projectRoot, ...IMAGE_OUTPUT_RELATIVE_ROOT, directoryName)
    ))
  ];
  const directoryFiles = await Promise.all(directories.map((directory) => (
    listSafeFiles(projectRoot, directory, { optional: true })
  )));
  for (const files of directoryFiles) {
    for (const file of files) targets.set(relativePath(projectRoot, file.path), file.path);
  }
  for (const target of [storage.imageQueue, storage.imageProgress]) {
    targets.set(relativePath(projectRoot, target), target);
  }
  targets.set(relativePath(projectRoot, paths.current), paths.current);
  targets.set(relativePath(projectRoot, paths.bindings), paths.bindings);
  targets.set(relativePath(projectRoot, paths.trash), paths.trash);
  const aliases = join(projectRoot, '.ka', 'state', 'gallery', 'asset-aliases.json');
  targets.set(relativePath(projectRoot, aliases), aliases);
  for (const name of ['production.json', 'migration.json']) {
    const target = join(projectRoot, '.ka/state/series', name);
    targets.set(relativePath(projectRoot, target), target);
  }
  for (const receipt of receipts) {
    for (const candidate of [receipt.blobPath, receipt.source?.path]) {
      if (typeof candidate !== 'string') continue;
      const target = join(projectRoot, ...candidate.split('/'));
      if (!isAbsolute(target)) continue;
      targets.set(relativePath(projectRoot, target), target);
    }
  }
  const orderedTargets = [...targets].sort(([left], [right]) => left.localeCompare(right));
  const entries = await mapWithConcurrency(
    orderedTargets,
    16,
    ([, target]) => snapshotEntry(projectRoot, target)
  );
  return Object.freeze({ version: 1, entries: Object.freeze(entries) });
};

const validSnapshotShape = (value) => isObject(value)
  && value.version === 1
  && Array.isArray(value.entries)
  && value.entries.every((entry) => isObject(entry)
    && typeof entry.path === 'string'
    && !entry.path.includes('\0')
    && (entry.missing === true
      || (typeof entry.size === 'string'
        && typeof entry.mtimeNs === 'string'
        && typeof entry.ctimeNs === 'string'
        && (entry.identity === null || typeof entry.identity === 'string'))));

const normalizeStoredIndex = (raw) => {
  if (!isObject(raw) || raw.version !== INDEX_VERSION) return null;
  if (!Array.isArray(raw.receipts)
    || !Array.isArray(raw.approvedImageIds)
    || (raw.restoredHistoryImageIds !== undefined
      && !Array.isArray(raw.restoredHistoryImageIds))
    || !isObject(raw.currentByAsset)
    || !isObject(raw.primaryGroupByAsset)
    || !isObject(raw.currentByGroup)
    || !isObject(raw.outputByGroup)
    || !isObject(raw.legacyUnsyncedOutputByGroup)
    || !isObject(raw.outputIdentityByGroup)
    || !isObject(raw.unownedOutputByGroup)
    || (raw.missingOutputByGroup !== undefined && !isObject(raw.missingOutputByGroup))
    || !isObject(raw.sourceIdentityByImageId)
    || !Array.isArray(raw.unownedSourceImageIds)
    || !validSnapshotShape(raw.fileSnapshot)) return null;
  const receipts = raw.receipts.map(normalizeIndexReceipt);
  if (new Set(receipts.map((receipt) => receipt.imageId)).size !== receipts.length) return null;
  const byId = new Map(receipts.map((receipt) => [receipt.imageId, receipt]));
  const currentByAsset = {};
  for (const [assetKey, imageId] of Object.entries(raw.currentByAsset)) {
    const receipt = byId.get(imageId);
    if (!receipt || receipt.assetKey !== assetKey) return null;
    currentByAsset[assetKey] = imageId;
  }
  const primaryGroupByAsset = {};
  const currentByGroup = {};
  const outputByGroup = {};
  const legacyUnsyncedOutputByGroup = {};
  const outputIdentityByGroup = {};
  const unownedOutputByGroup = {};
  const missingOutputByGroup = {};
  const rawMissingOutputByGroup = raw.missingOutputByGroup ?? {};
  for (const [assetKey, groupId] of Object.entries(raw.primaryGroupByAsset)) {
    if (!IMAGE_GROUP_ID_PATTERN.test(groupId)
      || groupId !== makePrimaryImageGroupId(assetKey)
      || !Object.hasOwn(currentByAsset, assetKey)) return null;
    const imageId = raw.currentByGroup[groupId];
    const receipt = byId.get(imageId);
    if (!receipt || receipt.assetKey !== assetKey || receipt.groupId !== groupId
      || receipt.outputPurpose !== 'primary' || currentByAsset[assetKey] !== imageId) return null;
    primaryGroupByAsset[assetKey] = groupId;
    currentByGroup[groupId] = imageId;
    const outputPath = raw.outputByGroup[groupId];
    try {
      if (normalizeProjectRelativePath(outputPath) !== outputPath) return null;
    } catch {
      return null;
    }
    outputByGroup[groupId] = outputPath;
    const ownedIdentity = raw.outputIdentityByGroup[groupId];
    const unownedCurrent = raw.unownedOutputByGroup[groupId];
    const missingCurrent = rawMissingOutputByGroup[groupId];
    if ([ownedIdentity, unownedCurrent, missingCurrent]
      .filter((value) => value !== undefined).length > 1) return null;
    if (ownedIdentity !== undefined) {
      if (!validFileIdentity(ownedIdentity)) return null;
      outputIdentityByGroup[groupId] = ownedIdentity;
    } else if (unownedCurrent !== undefined) {
      if (unownedCurrent !== imageId) return null;
      unownedOutputByGroup[groupId] = unownedCurrent;
    } else if (missingCurrent !== undefined) {
      if (missingCurrent !== imageId) return null;
      missingOutputByGroup[groupId] = missingCurrent;
    }
    const legacyCurrent = raw.legacyUnsyncedOutputByGroup[groupId];
    if (legacyCurrent !== undefined) {
      if (legacyCurrent !== imageId || unownedCurrent !== imageId) return null;
      legacyUnsyncedOutputByGroup[groupId] = legacyCurrent;
    }
  }
  const expectedGroups = new Map();
  for (const receipt of receipts) {
    const versions = expectedGroups.get(receipt.groupId) ?? [];
    versions.push(receipt);
    expectedGroups.set(receipt.groupId, versions);
  }
  for (const [groupId, versions] of expectedGroups) {
    if (Object.hasOwn(currentByGroup, groupId)) continue;
    const imageId = raw.currentByGroup[groupId];
    const receipt = byId.get(imageId);
    if (!receipt || receipt.groupId !== groupId || receipt.outputPurpose === 'primary'
      || versions.some((version) => version.assetKey !== receipt.assetKey
        || version.outputPurpose !== receipt.outputPurpose)) return null;
    if (!['root', 'ok'].includes(receipt.lineageStatus)) return null;
    currentByGroup[groupId] = imageId;
    if (raw.outputByGroup[groupId] || versions.some((item) => item.imageOwner)) {
      const outputPath = raw.outputByGroup[groupId];
      if (typeof outputPath !== 'string') return null;
      try { normalizeProjectRelativePath(outputPath); } catch { return null; }
      outputByGroup[groupId] = outputPath;
      const owned = raw.outputIdentityByGroup[groupId];
      const unowned = raw.unownedOutputByGroup[groupId];
      const missing = rawMissingOutputByGroup[groupId];
      if (owned && validFileIdentity(owned)) outputIdentityByGroup[groupId] = owned;
      else if (unowned === imageId) unownedOutputByGroup[groupId] = unowned;
      else if (missing === imageId) missingOutputByGroup[groupId] = missing;
      else return null;
      const legacyCurrent = raw.legacyUnsyncedOutputByGroup[groupId];
      if (legacyCurrent !== undefined) {
        if (legacyCurrent !== imageId || unowned !== imageId) return null;
        legacyUnsyncedOutputByGroup[groupId] = legacyCurrent;
      }
    }
  }
  if (Object.keys(primaryGroupByAsset).length !== Object.keys(currentByAsset).length
    || Object.keys(currentByGroup).length !== Object.keys(raw.currentByGroup).length
    || Object.keys(outputByGroup).length !== Object.keys(raw.outputByGroup).length
    || Object.keys(legacyUnsyncedOutputByGroup).length
      !== Object.keys(raw.legacyUnsyncedOutputByGroup).length
    || Object.keys(outputIdentityByGroup).length !== Object.keys(raw.outputIdentityByGroup).length
    || Object.keys(unownedOutputByGroup).length
      !== Object.keys(raw.unownedOutputByGroup).length
    || Object.keys(missingOutputByGroup).length
      !== Object.keys(rawMissingOutputByGroup).length) return null;
  try {
    assertStableOutputPathOwnership(
      new Map(receipts.map((receipt) => [receipt.imageId, receipt])),
      outputByGroup
    );
  } catch (error) {
    if (error instanceof GalleryServiceError) return null;
    throw error;
  }
  const approvedImageIds = raw.approvedImageIds.filter((id) => (
    typeof id === 'string' && IMAGE_ID_PATTERN.test(id) && byId.has(id)
  ));
  if (approvedImageIds.length !== raw.approvedImageIds.length) return null;
  const restoredHistoryImageIds = (raw.restoredHistoryImageIds ?? []).filter((id) => (
    typeof id === 'string' && IMAGE_ID_PATTERN.test(id) && byId.has(id)
  ));
  if (restoredHistoryImageIds.length !== (raw.restoredHistoryImageIds ?? []).length
    || new Set(restoredHistoryImageIds).size !== restoredHistoryImageIds.length) return null;
  const sourceIdentityByImageId = {};
  for (const [imageId, identity] of Object.entries(raw.sourceIdentityByImageId)) {
    if (!byId.has(imageId) || !validFileIdentity(identity)) return null;
    sourceIdentityByImageId[imageId] = identity;
  }
  const unownedSourceImageIds = raw.unownedSourceImageIds.filter((imageId) => (
    typeof imageId === 'string'
      && byId.has(imageId)
      && !Object.hasOwn(sourceIdentityByImageId, imageId)
  ));
  if (unownedSourceImageIds.length !== raw.unownedSourceImageIds.length
    || new Set(unownedSourceImageIds).size !== unownedSourceImageIds.length
    || Object.keys(sourceIdentityByImageId).length + unownedSourceImageIds.length
      !== receipts.length) return null;
  return Object.freeze({
    version: INDEX_VERSION,
    rebuiltAt: raw.rebuiltAt,
    currentByAsset,
    primaryGroupByAsset,
    currentByGroup,
    outputByGroup,
    legacyUnsyncedOutputByGroup,
    outputIdentityByGroup,
    unownedOutputByGroup,
    missingOutputByGroup,
    sourceIdentityByImageId,
    unownedSourceImageIds,
    approvedImageIds,
    restoredHistoryImageIds,
    receipts: Object.freeze(receipts),
    diagnostics: Object.freeze(receipts
      .filter((receipt) => receipt.integrityStatus !== 'available'
        || !['root', 'ok'].includes(receipt.lineageStatus))
      .map(({ imageId, integrityStatus, lineageStatus }) => ({
        imageId, integrityStatus, lineageStatus
      }))),
    fileSnapshot: raw.fileSnapshot
  });
};

export const loadFreshStoredIndex = async (projectRoot, paths) => {
  let raw;
  try {
    raw = await readSafeJson(projectRoot, paths.index, { optional: true });
  } catch (error) {
    if (error instanceof GalleryServiceError && [
      'GALLERY_DATA_INVALID', 'GALLERY_DATA_UNSAFE', 'GALLERY_DATA_CHANGED'
    ].includes(error.code)) return null;
    throw error;
  }
  const index = normalizeStoredIndex(raw);
  if (!index) return null;
  const current = await captureGalleryFileSnapshot(projectRoot, paths, index.receipts);
  return JSON.stringify(current) === JSON.stringify(index.fileSnapshot) ? index : null;
};

export { INDEX_VERSION };
