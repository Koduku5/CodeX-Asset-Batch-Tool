import { join } from 'node:path';

import {
  BLOBS_RELATIVE_ROOT,
  GALLERY_RELATIVE_ROOT,
  IMAGE_ID_PATTERN,
  RECEIPTS_RELATIVE_ROOT
} from './constants.mjs';
import { installGalleryBlob, readGalleryBlob } from './blob-store.mjs';
import { GalleryServiceError, fail } from './errors.mjs';
import { observeExpectedPngIdentity } from './gallery-output-observation.mjs';
import {
  captureGalleryFileSnapshot,
  INDEX_VERSION,
  indexReceiptMatches,
  toIndexReceipt
} from './index-cache.mjs';
import { listSafeFiles, writeJsonAtomic, writeJsonImmutable } from './persistence.mjs';
import { sameFileIdentity } from './publication-identity.mjs';
import { isObject, normalizeReceipt, receiptsEquivalent } from './receipt-contracts.mjs';
import { ensureSafeDirectory, readSafeJson } from './path-safety.mjs';
import { mapWithConcurrency } from './async-pool.mjs';
import {
  imageGroupIdForReceipt,
  makePrimaryImageGroupId
} from './service-contracts.mjs';
import {
  assertReceiptRegistrationPathOwnership,
  assertStableOutputPathOwnership,
  chooseStableOutputPath,
  omitCoveredHistoricalAliases
} from './stable-output-paths.mjs';
import {
  observeReceiptSource,
  persistCreatedReceiptSourceOwnership,
  rebuildReceiptSourceOwnership
} from './registration-source-ownership.mjs';

export const galleryPaths = (projectRoot) => Object.freeze({
  root: join(projectRoot, ...GALLERY_RELATIVE_ROOT),
  blobs: join(projectRoot, ...BLOBS_RELATIVE_ROOT),
  receipts: join(projectRoot, ...RECEIPTS_RELATIVE_ROOT),
  index: join(projectRoot, ...GALLERY_RELATIVE_ROOT, 'index.json'),
  current: join(projectRoot, ...GALLERY_RELATIVE_ROOT, 'current.json'),
  currentPublication: join(projectRoot, ...GALLERY_RELATIVE_ROOT, 'current-publication.json'),
  currentOperations: join(projectRoot, ...GALLERY_RELATIVE_ROOT, 'current-operations'),
  bindings: join(projectRoot, ...GALLERY_RELATIVE_ROOT, 'binding-state.v1.json'),
  trash: join(projectRoot, ...GALLERY_RELATIVE_ROOT, 'trash-state.v1.json'),
  trashPurge: join(projectRoot, ...GALLERY_RELATIVE_ROOT, 'trash-purge.v1.json'),
  lifecyclePublication: join(
    projectRoot, ...GALLERY_RELATIVE_ROOT, 'lifecycle-publication.v1.json'
  ),
  mutationLock: join(projectRoot, ...GALLERY_RELATIVE_ROOT, '.mutation.lock')
});

const readReceiptFile = async (
  projectRoot,
  file,
  { beforeWrite = null, strict = false, verifyBlob = true } = {}
) => {
  if (!file.name.endsWith('.json')) return null;
  let raw;
  try {
    raw = await readSafeJson(projectRoot, file.path);
    const normalized = normalizeReceipt(raw);
    if (file.name !== `${normalized.imageId}.json`) {
      fail('INVALID_GALLERY_RECEIPT', '图库回执文件名与 imageId 不一致', { status: 409 });
    }
    let integrityStatus = 'available';
    if (verifyBlob) {
      try {
        await readGalleryBlob(projectRoot, normalized.source);
      } catch (blobError) {
        if (blobError?.code !== 'GALLERY_IMAGE_NOT_FOUND') {
          if (['GALLERY_BLOB_CONFLICT', 'INVALID_GALLERY_IMAGE', 'GALLERY_IMAGE_CHANGED'].includes(blobError?.code)) {
            integrityStatus = 'corrupt';
          } else {
            throw blobError;
          }
        } else {
          try {
            await installGalleryBlob(
              projectRoot,
              normalized.source.path,
              normalized.source,
              { beforeWrite }
            );
          } catch (migrationError) {
            if (migrationError?.code === 'GALLERY_IMAGE_NOT_FOUND') integrityStatus = 'missing';
            else if (['GALLERY_BLOB_CONFLICT', 'INVALID_GALLERY_IMAGE', 'GALLERY_IMAGE_CHANGED'].includes(migrationError?.code)) {
              integrityStatus = 'corrupt';
            } else {
              throw migrationError;
            }
          }
        }
      }
    }
    return Object.freeze({ ...normalized, integrityStatus });
  } catch (error) {
    if (!strict && error instanceof GalleryServiceError && [
      'INVALID_GALLERY_RECEIPT',
      'GALLERY_DATA_INVALID'
    ].includes(error.code)) return null;
    throw error;
  }
};

export const loadReceipts = async (projectRoot, paths, { beforeWrite = null } = {}) => {
  const files = await listSafeFiles(projectRoot, paths.receipts);
  const loaded = await mapWithConcurrency(files, 8, (file) => (
    readReceiptFile(projectRoot, file, { beforeWrite })
  ));
  const receipts = new Map();
  for (const receipt of loaded) {
    if (!receipt) continue;
    if (receipts.has(receipt.imageId)) {
      fail('GALLERY_RECEIPT_CONFLICT', '图库存在重复 imageId', { status: 409 });
    }
    receipts.set(receipt.imageId, receipt);
  }
  return receipts;
};

export const storeImmutableReceipt = async (
  projectRoot,
  paths,
  receipt,
  { beforeWrite = null } = {}
) => {
  const currentState = await readCurrentState(projectRoot, paths);
  const receiptGroupId = imageGroupIdForReceipt(receipt);
  const sourceBeforeStore = await observeReceiptSource(projectRoot, receipt);
  const trashState = await readSafeJson(projectRoot, paths.trash, { optional: true });
  const trashedImageIds = new Set(Array.isArray(trashState?.entries)
    ? trashState.entries.flatMap((entry) => (
      Array.isArray(entry?.imageIds) ? entry.imageIds.filter((id) => IMAGE_ID_PATTERN.test(id)) : []
    ))
    : []);
  const receiptFiles = await listSafeFiles(projectRoot, paths.receipts);
  const existingReceipts = (await mapWithConcurrency(receiptFiles, 8, (file) => (
    readReceiptFile(projectRoot, file, { verifyBlob: false })
  ))).filter((existing) => existing && !trashedImageIds.has(existing.imageId));
  await assertReceiptRegistrationPathOwnership({
    receipt,
    groupId: receiptGroupId,
    currentState,
    existingReceipts,
    readOwnerReceipt: (ownerImageId) => IMAGE_ID_PATTERN.test(ownerImageId)
      ? readReceiptFile(projectRoot, {
        name: `${ownerImageId}.json`,
        path: join(paths.receipts, `${ownerImageId}.json`)
      }, { strict: true, verifyBlob: false })
      : null
  });
  const target = join(paths.receipts, `${receipt.imageId}.json`);
  const created = await writeJsonImmutable(projectRoot, target, receipt, { beforeWrite });
  if (created) {
    await persistCreatedReceiptSourceOwnership({
      projectRoot,
      paths,
      receipt,
      currentState,
      sourceBeforeStore,
      beforeWrite
    });
    return receipt;
  }
  const existingRaw = await readSafeJson(projectRoot, target);
  const existing = normalizeReceipt(existingRaw);
  if (!receiptsEquivalent(existing, receipt)) {
    fail('GALLERY_RECEIPT_CONFLICT', '不可变图库回执已存在且内容不同', { status: 409 });
  }
  return existing;
};

export const readCurrentState = async (projectRoot, paths) => {
  try {
    const value = await readSafeJson(projectRoot, paths.current, { optional: true });
    if (!isObject(value) || value.version !== 1 || !isObject(value.currentByAsset)
      || !Array.isArray(value.approvedImageIds)) return null;
    return value;
  } catch (error) {
    if (error instanceof GalleryServiceError && [
      'GALLERY_DATA_INVALID', 'GALLERY_DATA_UNSAFE', 'GALLERY_DATA_CHANGED'
    ].includes(error.code)) return null;
    throw error;
  }
};

const chooseInitialCurrent = (versions) => {
  const explicitlyCurrent = versions.filter((receipt) => receipt.storedStatus === 'current');
  const candidates = explicitlyCurrent.length ? explicitlyCurrent : versions;
  return [...candidates].sort((left, right) => (
    Date.parse(right.createdAt) - Date.parse(left.createdAt)
    || right.imageId.localeCompare(left.imageId)
  ))[0]?.imageId ?? null;
};

const annotateLineage = (receipts) => {
  const memo = new Map();
  const resolving = new Set();
  const visit = (imageId) => {
    if (memo.has(imageId)) return memo.get(imageId);
    if (resolving.has(imageId)) return 'cycle';
    const receipt = receipts.get(imageId);
    if (!receipt?.parentImageId) {
      memo.set(imageId, 'root');
      return 'root';
    }
    const parent = receipts.get(receipt.parentImageId);
    if (!parent) {
      memo.set(imageId, 'missing_parent');
      return 'missing_parent';
    }
    if (parent.assetKey !== receipt.assetKey) {
      memo.set(imageId, 'parent_asset_mismatch');
      return 'parent_asset_mismatch';
    }
    if (receipt.originKind === 'revision' && parent.groupId !== receipt.groupId) {
      memo.set(imageId, 'parent_group_mismatch');
      return 'parent_group_mismatch';
    }
    resolving.add(imageId);
    const parentStatus = visit(parent.imageId);
    resolving.delete(imageId);
    const status = parentStatus === 'root' || parentStatus === 'ok'
      ? 'ok'
      : parentStatus === 'cycle'
        ? 'cycle'
        : 'ancestor_invalid';
    memo.set(imageId, status);
    return status;
  };
  return new Map([...receipts].map(([imageId, receipt]) => [
    imageId,
    Object.freeze({
      ...receipt,
      integrityStatus: receipt.integrityStatus ?? 'available',
      lineageStatus: visit(imageId)
    })
  ]));
};

const chooseDerivedCurrent = ({
  versions,
  savedImageId,
  orderedImageIds,
  advancingImageId,
  restoredHistoryImageIds
}) => {
  const eligible = versions.filter((receipt) => ['root', 'ok'].includes(receipt.lineageStatus));
  const advancing = eligible.find((receipt) => receipt.imageId === advancingImageId);
  if (advancing) return advancing;
  const ordinary = eligible.filter((receipt) => !restoredHistoryImageIds.has(receipt.imageId));
  const candidates = ordinary.length ? ordinary : eligible;
  const leaves = candidates.filter((candidate) => !candidates.some((receipt) => (
    receipt.parentImageId === candidate.imageId
  )));
  if (leaves.length === 1) return leaves[0];
  const saved = leaves.find((receipt) => receipt.imageId === savedImageId);
  if (saved) return saved;
  const ranked = leaves.filter((receipt) => orderedImageIds.has(receipt.imageId));
  if (ranked.length) return [...ranked].sort((left, right) => (
    orderedImageIds.get(right.imageId) - orderedImageIds.get(left.imageId)
  ))[0];
  if (!eligible.length) return null;
  fail('GALLERY_GROUP_CURRENT_AMBIGUOUS', '衍生图片组缺少可证明的当前版本顺序', { status: 409 });
};

export const readStoredReceipt = async (
  projectRoot,
  paths,
  imageId,
  { expected = null } = {}
) => {
  if (typeof imageId !== 'string' || !IMAGE_ID_PATTERN.test(imageId)) {
    fail('INVALID_GALLERY_IMAGE_ID', '图库 imageId 格式无效');
  }
  const receipt = await readReceiptFile(projectRoot, {
    name: `${imageId}.json`,
    path: join(paths.receipts, `${imageId}.json`)
  }, { strict: true, verifyBlob: false });
  if (expected && !indexReceiptMatches(receipt, expected)) {
    fail('GALLERY_INDEX_STALE', '图库索引与不可变回执不一致', { status: 409 });
  }
  return receipt;
};

export const buildAndStoreIndex = async (
  projectRoot,
  paths,
  receipts,
  nowIso,
  {
    beforeWrite = null,
    currentState: suppliedCurrentState = null,
    persistCurrent = true,
    derivedOrderByImageId = new Map(),
    advanceDerivedImageId = null
  } = {}
) => {
  const activeReceipts = omitCoveredHistoricalAliases(receipts);
  const metadata = new Map([...activeReceipts].map(([imageId, receipt]) => [
    imageId,
    toIndexReceipt({
      ...receipt,
      groupId: imageGroupIdForReceipt(receipt)
    })
  ]));
  const indexedReceipts = annotateLineage(metadata);
  const saved = suppliedCurrentState ?? await readCurrentState(projectRoot, paths);
  const migratingStoredLegacyCurrent = suppliedCurrentState === null && saved !== null
    && !Object.hasOwn(saved, 'outputByGroup');
  const approved = new Set((saved?.approvedImageIds ?? []).filter((id) => IMAGE_ID_PATTERN.test(id)));
  const restoredHistoryImageIds = new Set((saved?.restoredHistoryImageIds ?? [])
    .filter((id) => IMAGE_ID_PATTERN.test(id)));
  const { sourceIdentityByImageId, unownedSourceImageIds } =
    await rebuildReceiptSourceOwnership({ projectRoot, receipts: indexedReceipts, saved });
  const grouped = new Map();
  for (const receipt of indexedReceipts.values()) {
    if (!grouped.has(receipt.assetKey)) grouped.set(receipt.assetKey, []);
    grouped.get(receipt.assetKey).push(receipt);
  }
  const currentByAsset = {};
  const primaryGroupByAsset = {};
  const currentByGroup = {};
  const outputByGroup = {};
  const legacyUnsyncedOutputByGroup = {};
  const outputIdentityByGroup = {};
  const unownedOutputByGroup = {};
  const missingOutputByGroup = {};
  for (const [assetKey, versions] of grouped) {
    const primaryVersions = versions.filter((item) => item.outputPurpose === 'primary');
    if (!primaryVersions.length) continue;
    const groupId = makePrimaryImageGroupId(assetKey);
    const requested = saved?.currentByGroup?.[groupId] ?? saved?.currentByAsset?.[assetKey];
    const requestedReceipt = primaryVersions.find((item) => item.imageId === requested);
    const newestDeclaredCurrent = [...primaryVersions]
      .filter((item) => item.storedStatus === 'current'
        && !restoredHistoryImageIds.has(item.imageId))
      .sort((left, right) => (
        Date.parse(right.createdAt) - Date.parse(left.createdAt)
        || right.imageId.localeCompare(left.imageId)
      ))[0] ?? null;
    // A generation receipt is written only after PNG, prompt evidence and the
    // immutable receipt have all committed.  If that receipt is newer than the
    // last explicit gallery selection, it becomes the current version. A later
    // user selection keeps authority and is never silently overwritten.
    const currentImageId = newestDeclaredCurrent
      && (!saved?.updatedAt || Date.parse(newestDeclaredCurrent.createdAt) > Date.parse(saved.updatedAt))
      ? newestDeclaredCurrent.imageId
      : requestedReceipt?.imageId ?? chooseInitialCurrent(primaryVersions);
    currentByAsset[assetKey] = currentImageId;
    primaryGroupByAsset[assetKey] = groupId;
    currentByGroup[groupId] = currentImageId;
    const requestedOutput = saved?.outputByGroup?.[groupId];
    const outputPath = chooseStableOutputPath(
      primaryVersions, requestedOutput, currentImageId
    );
    outputByGroup[groupId] = outputPath;
    const currentReceipt = primaryVersions.find((item) => item.imageId === currentImageId);
    const savedLegacyUnsynced = saved?.legacyUnsyncedOutputByGroup?.[groupId]
      === currentImageId;
    const migratingUnsynced = migratingStoredLegacyCurrent && requestedOutput === undefined
      && currentReceipt.source.path !== outputPath;
    const observed = await observeExpectedPngIdentity(
      projectRoot, outputPath, currentReceipt.source
    );
    const observedIdentity = observed.identity;
    const savedIdentity = saved?.outputIdentityByGroup?.[groupId] ?? null;
    const savedUnowned = saved?.unownedOutputByGroup?.[groupId] === currentImageId;
    const savedMissing = saved?.missingOutputByGroup?.[groupId] === currentImageId;
    const knownGroup = saved?.primaryGroupByAsset?.[assetKey] === groupId;
    if (savedIdentity && observedIdentity && sameFileIdentity(savedIdentity, observedIdentity)) {
      outputIdentityByGroup[groupId] = observedIdentity;
    } else if (observed.disposition === 'missing') {
      missingOutputByGroup[groupId] = currentImageId;
    } else if (!knownGroup && !savedUnowned && !savedMissing && !savedLegacyUnsynced
      && observedIdentity
      && (saved === null || (!unownedSourceImageIds.has(currentImageId)
        && sameFileIdentity(sourceIdentityByImageId[currentImageId], observedIdentity)))) {
      outputIdentityByGroup[groupId] = observedIdentity;
    } else {
      unownedOutputByGroup[groupId] = currentImageId;
      if (savedLegacyUnsynced || migratingUnsynced) {
        legacyUnsyncedOutputByGroup[groupId] = currentImageId;
      }
    }
    const derivedByPurpose = new Map();
    for (const version of versions.filter((item) => item.outputPurpose !== 'primary')) {
      const groupVersions = derivedByPurpose.get(version.outputPurpose) ?? [];
      groupVersions.push(version);
      derivedByPurpose.set(version.outputPurpose, groupVersions);
    }
    for (const groupVersions of derivedByPurpose.values()) {
      const groupId = groupVersions[0].groupId;
      const derivedCurrent = chooseDerivedCurrent({
        versions: groupVersions,
        savedImageId: saved?.currentByGroup?.[groupId] ?? null,
        orderedImageIds: derivedOrderByImageId,
        advancingImageId: advanceDerivedImageId,
        restoredHistoryImageIds
      });
      if (derivedCurrent) currentByGroup[groupId] = derivedCurrent.imageId;
    }
  }
  assertStableOutputPathOwnership(indexedReceipts, outputByGroup);
  const currentState = {
    version: 1,
    updatedAt: nowIso,
    currentByAsset,
    primaryGroupByAsset,
    currentByGroup,
    outputByGroup,
    legacyUnsyncedOutputByGroup,
    outputIdentityByGroup,
    unownedOutputByGroup,
    missingOutputByGroup,
    sourceIdentityByImageId,
    unownedSourceImageIds: [...unownedSourceImageIds].filter((id) => indexedReceipts.has(id)).sort(),
    approvedImageIds: [...approved].filter((id) => indexedReceipts.has(id)).sort(),
    restoredHistoryImageIds: [...restoredHistoryImageIds]
      .filter((id) => indexedReceipts.has(id)).sort()
  };
  const orderedReceipts = [...indexedReceipts.values()].sort((left, right) => (
    left.assetKey.localeCompare(right.assetKey)
    || Date.parse(left.createdAt) - Date.parse(right.createdAt)
    || left.imageId.localeCompare(right.imageId)
  ));
  const diagnostics = orderedReceipts
      .filter((receipt) => receipt.integrityStatus !== 'available'
        || !['root', 'ok'].includes(receipt.lineageStatus))
      .map((receipt) => ({
        imageId: receipt.imageId,
        integrityStatus: receipt.integrityStatus,
        lineageStatus: receipt.lineageStatus
      }));
  if (persistCurrent) {
    await writeJsonAtomic(projectRoot, paths.current, currentState, { beforeWrite });
  }
  const fileSnapshot = await captureGalleryFileSnapshot(projectRoot, paths, orderedReceipts);
  const index = {
    version: INDEX_VERSION,
    rebuiltAt: nowIso,
    currentByAsset,
    primaryGroupByAsset,
    currentByGroup,
    outputByGroup,
    legacyUnsyncedOutputByGroup,
    outputIdentityByGroup,
    unownedOutputByGroup,
    missingOutputByGroup,
    sourceIdentityByImageId,
    unownedSourceImageIds: currentState.unownedSourceImageIds,
    approvedImageIds: currentState.approvedImageIds,
    restoredHistoryImageIds: currentState.restoredHistoryImageIds,
    receipts: orderedReceipts,
    diagnostics,
    fileSnapshot
  };
  await writeJsonAtomic(projectRoot, paths.index, index, { beforeWrite });
  return index;
};

export const prepareGalleryStorage = async (
  projectRoot,
  { beforeWrite = null } = {}
) => {
  const paths = galleryPaths(projectRoot);
  await ensureSafeDirectory(projectRoot, paths.receipts, { beforeCreate: beforeWrite });
  return paths;
};

export const makeCurrentState = (index, receipt, nowIso) => {
  const approved = new Set(index.approvedImageIds);
  approved.add(receipt.imageId);
  const groupId = receipt.groupId ?? makePrimaryImageGroupId(receipt.assetKey);
  const legacyUnsyncedOutputByGroup = { ...index.legacyUnsyncedOutputByGroup };
  delete legacyUnsyncedOutputByGroup[groupId];
  const outputIdentityByGroup = { ...(index.outputIdentityByGroup ?? {}) };
  delete outputIdentityByGroup[groupId];
  const unownedOutputByGroup = { ...(index.unownedOutputByGroup ?? {}) };
  delete unownedOutputByGroup[groupId];
  const missingOutputByGroup = { ...(index.missingOutputByGroup ?? {}) };
  delete missingOutputByGroup[groupId];
  return {
    version: 1,
    updatedAt: nowIso,
    currentByAsset: { ...index.currentByAsset, [receipt.assetKey]: receipt.imageId },
    primaryGroupByAsset: {
      ...index.primaryGroupByAsset,
      [receipt.assetKey]: groupId
    },
    currentByGroup: { ...index.currentByGroup, [groupId]: receipt.imageId },
    outputByGroup: { ...index.outputByGroup },
    legacyUnsyncedOutputByGroup,
    outputIdentityByGroup,
    unownedOutputByGroup,
    missingOutputByGroup,
    sourceIdentityByImageId: { ...(index.sourceIdentityByImageId ?? {}) },
    unownedSourceImageIds: [...(index.unownedSourceImageIds ?? [])],
    approvedImageIds: [...approved].sort(),
    restoredHistoryImageIds: [...(index.restoredHistoryImageIds ?? [])]
  };
};

export const preserveCurrentState = (
  index,
  nowIso,
  {
    currentByAsset = index.currentByAsset,
    currentByGroup = index.currentByGroup,
    outputByGroup = index.outputByGroup,
    restoredHistoryImageIds = index.restoredHistoryImageIds ?? [],
    outputIdentityByGroup = index.outputIdentityByGroup ?? {},
    unownedOutputByGroup = index.unownedOutputByGroup ?? {},
    missingOutputByGroup = index.missingOutputByGroup ?? {},
    legacyUnsyncedOutputByGroup = index.legacyUnsyncedOutputByGroup ?? {},
    sourceIdentityByImageId = index.sourceIdentityByImageId ?? {},
    unownedSourceImageIds = index.unownedSourceImageIds ?? []
  } = {}
) => ({
  version: 1,
  updatedAt: nowIso,
  currentByAsset: { ...currentByAsset },
  primaryGroupByAsset: { ...index.primaryGroupByAsset },
  currentByGroup: { ...currentByGroup },
  outputByGroup: { ...outputByGroup },
  legacyUnsyncedOutputByGroup: { ...legacyUnsyncedOutputByGroup },
  outputIdentityByGroup: { ...outputIdentityByGroup },
  unownedOutputByGroup: { ...unownedOutputByGroup },
  missingOutputByGroup: { ...missingOutputByGroup },
  sourceIdentityByImageId: { ...sourceIdentityByImageId },
  unownedSourceImageIds: [...unownedSourceImageIds],
  approvedImageIds: [...index.approvedImageIds],
  restoredHistoryImageIds: [...restoredHistoryImageIds]
});

export const updateCurrentState = async (
  projectRoot,
  paths,
  index,
  receipt,
  nowIso,
  { beforeWrite = null } = {}
) => {
  const currentState = makeCurrentState(index, receipt, nowIso);
  await writeJsonAtomic(projectRoot, paths.current, currentState, { beforeWrite });
  return currentState;
};
