import { GALLERY_TYPES, IMAGE_ID_PATTERN } from './constants.mjs';
import { readAssetAliases, projectAliasedAsset } from './asset-aliases.mjs';
import { fail } from './errors.mjs';
import { GALLERY_DELETION_ID_PATTERN, IMAGE_GROUP_ID_PATTERN } from './identity-contracts.mjs';
import { validFileIdentity } from './publication-identity.mjs';
import { normalizeProjectRelativePath, readSafeJson } from './path-safety.mjs';
import { writeJsonAtomic } from './persistence.mjs';
import { cleanText, isObject, makeAssetKey } from './receipt-contracts.mjs';
import {
  galleryNamespaceKey,
  omitCoveredHistoricalAliases
} from './stable-output-paths.mjs';

const FORMAL_TYPES = new Set(GALLERY_TYPES.filter((type) => type !== 'external'));
const EXTERNAL_ASSET_KEY = /^external:external-[a-f0-9]{32}$/u;

export const emptyBindingState = () => Object.freeze({
  version: 1,
  updatedAt: null,
  bindings: Object.freeze([])
});

export const emptyTrashState = () => Object.freeze({
  version: 1,
  updatedAt: null,
  entries: Object.freeze([])
});

const validDate = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value));

const normalizeBinding = (value) => {
  if (!isObject(value)
    || !EXTERNAL_ASSET_KEY.test(cleanText(value.externalAssetKey))
    || !FORMAL_TYPES.has(cleanText(value.targetAssetType))
    || !cleanText(value.targetAssetId)
    || !cleanText(value.targetAssetName)
    || cleanText(value.targetAssetKey) !== makeAssetKey(
      cleanText(value.targetAssetType), cleanText(value.targetAssetId)
    )
    || !validDate(value.boundAt)
    || !validDate(value.updatedAt)) {
    fail('GALLERY_BINDING_STATE_INVALID', '图库外部资产绑定状态无效', { status: 409 });
  }
  return Object.freeze({
    externalAssetKey: cleanText(value.externalAssetKey),
    targetAssetKey: cleanText(value.targetAssetKey),
    targetAssetId: cleanText(value.targetAssetId),
    targetAssetName: cleanText(value.targetAssetName),
    targetAssetType: cleanText(value.targetAssetType),
    boundAt: new Date(value.boundAt).toISOString(),
    updatedAt: new Date(value.updatedAt).toISOString()
  });
};

const normalizeTrashEntry = (value) => {
  if (value?.version !== undefined && value.version !== 2) fail('GALLERY_TRASH_STATE_INVALID', '回收站版本无效', { status: 409 });
  if (!isObject(value)
    || !GALLERY_DELETION_ID_PATTERN.test(cleanText(value.deletionId))
    || !['single', 'branch', 'asset'].includes(value.scope)
    || !Array.isArray(value.imageIds)
    || !value.imageIds.length
    || new Set(value.imageIds).size !== value.imageIds.length
    || value.imageIds.some((imageId) => !IMAGE_ID_PATTERN.test(imageId))
    || !validDate(value.deletedAt)
    || !validDate(value.purgeAt)
    || Date.parse(value.purgeAt) <= Date.parse(value.deletedAt)
    || !cleanText(value.assetKey)
    || !cleanText(value.assetId)
    || !cleanText(value.assetName)
    || !GALLERY_TYPES.includes(cleanText(value.assetType))) {
    fail('GALLERY_TRASH_STATE_INVALID', '图库回收站状态无效', { status: 409 });
  }
  const previousCurrentImageId = value.previousCurrentImageId === null
    ? null
    : cleanText(value.previousCurrentImageId);
  if (previousCurrentImageId !== null && !IMAGE_ID_PATTERN.test(previousCurrentImageId)) {
    fail('GALLERY_TRASH_STATE_INVALID', '图库回收站原主图编号无效', { status: 409 });
  }
  const previousCurrentByGroup = value.previousCurrentByGroup === undefined
    ? {}
    : value.previousCurrentByGroup;
  if (!isObject(previousCurrentByGroup)
    || Object.entries(previousCurrentByGroup).some(([groupId, imageId]) => (
      !IMAGE_GROUP_ID_PATTERN.test(groupId)
      || (imageId !== null && !IMAGE_ID_PATTERN.test(cleanText(imageId)))
    ))) {
    fail('GALLERY_TRASH_STATE_INVALID', '图库回收站原图片组 current 状态无效', { status: 409 });
  }
  const versions = value.versions === undefined ? [] : value.versions;
  const coveredAliasImageIds = value.coveredAliasImageIds === undefined
    ? []
    : value.coveredAliasImageIds;
  if (!Array.isArray(coveredAliasImageIds)
    || new Set(coveredAliasImageIds).size !== coveredAliasImageIds.length
    || coveredAliasImageIds.some((imageId) => (
      !IMAGE_ID_PATTERN.test(imageId) || !value.imageIds.includes(imageId)
    ))) {
    fail('GALLERY_TRASH_STATE_INVALID', '图库回收站隐藏别名清单无效', { status: 409 });
  }
  const expectedVersionCount = value.imageIds.length - coveredAliasImageIds.length;
  if (!Array.isArray(versions)
    || versions.length !== 0 && versions.length !== expectedVersionCount) {
    fail('GALLERY_TRASH_STATE_INVALID', '图库回收站版本身份清单无效', { status: 409 });
  }
  const normalizedVersions = versions.map((version) => {
    if (!isObject(version)
      || !IMAGE_ID_PATTERN.test(cleanText(version.imageId))
      || cleanText(version.versionId) !== cleanText(version.imageId)
      || !cleanText(version.assetKey)
      || !IMAGE_GROUP_ID_PATTERN.test(cleanText(version.groupId))
      || !cleanText(version.purpose)
      || (version.parentImageId !== null
        && !IMAGE_ID_PATTERN.test(cleanText(version.parentImageId)))
      || (version.sourceImageId !== null
        && !IMAGE_ID_PATTERN.test(cleanText(version.sourceImageId)))
      || version.sourceImageId !== version.parentImageId
      || typeof version.wasCurrent !== 'boolean'
      || (version.wasApproved !== undefined && typeof version.wasApproved !== 'boolean')
      || (version.sourceIdentity !== undefined
        && version.sourceIdentity !== null
        && !validFileIdentity(version.sourceIdentity))) {
      fail('GALLERY_TRASH_STATE_INVALID', '图库回收站版本身份无效', { status: 409 });
    }
    return Object.freeze({
      imageId: cleanText(version.imageId),
      versionId: cleanText(version.versionId),
      assetKey: cleanText(version.assetKey),
      groupId: cleanText(version.groupId),
      purpose: cleanText(version.purpose),
      parentImageId: version.parentImageId === null ? null : cleanText(version.parentImageId),
      sourceImageId: version.sourceImageId === null ? null : cleanText(version.sourceImageId),
      wasCurrent: version.wasCurrent,
      wasApproved: version.wasApproved === true,
      sourceIdentity: version.sourceIdentity ?? null
    });
  });
  if (normalizedVersions.length && (
    new Set(normalizedVersions.map((version) => version.imageId)).size !== normalizedVersions.length
    || normalizedVersions.some((version) => !value.imageIds.includes(version.imageId)
      || coveredAliasImageIds.includes(version.imageId))
  )) {
    fail('GALLERY_TRASH_STATE_INVALID', '图库回收站版本身份与图片清单不一致', { status: 409 });
  }
  const purgeOwnershipByImageId = value.purgeOwnershipByImageId ?? {};
  if (!isObject(purgeOwnershipByImageId)
    || Object.entries(purgeOwnershipByImageId).some(([imageId, ownership]) => (
      !value.imageIds.includes(imageId)
      || !isObject(ownership)
      || !validFileIdentity(ownership.receiptIdentity)
      || !cleanText(ownership.blobPath)
      || (ownership.blobIdentity !== null && !validFileIdentity(ownership.blobIdentity))
    ))) {
    fail('GALLERY_TRASH_STATE_INVALID', '图库回收站永久清理所有权无效', { status: 409 });
  }
  const normalizedPurgeOwnership = Object.fromEntries(Object.entries(
    purgeOwnershipByImageId
  ).map(([imageId, ownership]) => [imageId, Object.freeze({
    receiptIdentity: Object.freeze({ ...ownership.receiptIdentity }),
    blobPath: normalizeProjectRelativePath(ownership.blobPath),
    blobIdentity: ownership.blobIdentity === null
      ? null
      : Object.freeze({ ...ownership.blobIdentity })
  })]));
  const outputByGroup = value.outputByGroup === undefined ? {} : value.outputByGroup;
  if (!isObject(outputByGroup)
    || Object.entries(outputByGroup).some(([groupId, outputPath]) => (
      !IMAGE_GROUP_ID_PATTERN.test(groupId) || !cleanText(outputPath)
    ))) {
    fail('GALLERY_TRASH_STATE_INVALID', '图库回收站主图输出身份无效', { status: 409 });
  }
  const outputOwnershipByGroup = value.outputOwnershipByGroup === undefined
    ? {}
    : value.outputOwnershipByGroup;
  if (!isObject(outputOwnershipByGroup)
    || Object.entries(outputOwnershipByGroup).some(([groupId, ownership]) => (
      !IMAGE_GROUP_ID_PATTERN.test(groupId)
      || !isObject(ownership)
      || !IMAGE_ID_PATTERN.test(cleanText(ownership.imageId))
      || !validFileIdentity(ownership.identity)
    ))) {
    fail('GALLERY_TRASH_STATE_INVALID', '图库回收站输出写入所有权无效', { status: 409 });
  }
  return Object.freeze({
    ...(value.version === 2 ? { version: 2 } : {}),
    deletionId: cleanText(value.deletionId),
    scope: value.scope,
    imageIds: Object.freeze([...value.imageIds]),
    assetKey: cleanText(value.assetKey),
    assetId: cleanText(value.assetId),
    assetName: cleanText(value.assetName),
    assetType: cleanText(value.assetType),
    previousCurrentImageId,
    previousCurrentByGroup: Object.freeze({ ...previousCurrentByGroup }),
    versions: Object.freeze(normalizedVersions),
    coveredAliasImageIds: Object.freeze([...coveredAliasImageIds]),
    purgeOwnershipByImageId: Object.freeze(normalizedPurgeOwnership),
    outputByGroup: Object.freeze({ ...outputByGroup }),
    outputOwnershipByGroup: Object.freeze({ ...outputOwnershipByGroup }),
    deletedAt: new Date(value.deletedAt).toISOString(),
    purgeAt: new Date(value.purgeAt).toISOString()
  });
};

export const normalizeBindingState = (value) => {
  if (value === null || value === undefined) return emptyBindingState();
  if (!isObject(value) || value.version !== 1 || !Array.isArray(value.bindings)
    || (value.updatedAt !== null && !validDate(value.updatedAt))) {
    fail('GALLERY_BINDING_STATE_INVALID', '图库外部资产绑定状态结构无效', { status: 409 });
  }
  const bindings = value.bindings.map(normalizeBinding);
  if (new Set(bindings.map((item) => item.externalAssetKey)).size !== bindings.length) {
    fail('GALLERY_BINDING_STATE_INVALID', '同一外部资产存在重复绑定', { status: 409 });
  }
  return Object.freeze({
    version: 1,
    updatedAt: value.updatedAt === null ? null : new Date(value.updatedAt).toISOString(),
    bindings: Object.freeze(bindings)
  });
};

export const normalizeTrashState = (value) => {
  if (value === null || value === undefined) return emptyTrashState();
  if (!isObject(value) || value.version !== 1 || !Array.isArray(value.entries)
    || (value.updatedAt !== null && !validDate(value.updatedAt))) {
    fail('GALLERY_TRASH_STATE_INVALID', '图库回收站状态结构无效', { status: 409 });
  }
  const entries = value.entries.map(normalizeTrashEntry);
  if (new Set(entries.map((item) => item.deletionId)).size !== entries.length) {
    fail('GALLERY_TRASH_STATE_INVALID', '图库回收站存在重复删除操作', { status: 409 });
  }
  const imageIds = entries.flatMap((item) => item.imageIds);
  if (new Set(imageIds).size !== imageIds.length) {
    fail('GALLERY_TRASH_STATE_INVALID', '同一图库图片存在重复回收记录', { status: 409 });
  }
  return Object.freeze({
    version: 1,
    updatedAt: value.updatedAt === null ? null : new Date(value.updatedAt).toISOString(),
    entries: Object.freeze(entries)
  });
};

export const assertTrashRestoreRelationships = ({ entry, receipts, groupIdForReceipt }) => {
  const versionsByGroup = new Map();
  for (const version of entry.versions) {
    if (version.assetKey !== entry.assetKey) {
      fail('GALLERY_TRASH_IDENTITY_CONFLICT', '图库回收站资产身份与版本清单不一致', {
        status: 409
      });
    }
    const groupVersions = versionsByGroup.get(version.groupId) ?? [];
    groupVersions.push(version);
    versionsByGroup.set(version.groupId, groupVersions);
  }
  if (Object.keys(entry.previousCurrentByGroup).length !== versionsByGroup.size
    || [...versionsByGroup.keys()].some((groupId) => (
      !Object.hasOwn(entry.previousCurrentByGroup, groupId)
    ))) {
    fail('GALLERY_TRASH_IDENTITY_CONFLICT', '图库回收站 current 组清单与版本组不一致', {
      status: 409
    });
  }
  for (const [groupId, groupVersions] of versionsByGroup) {
    const purposes = new Set(groupVersions.map((version) => version.purpose));
    const deletedCurrents = groupVersions.filter((version) => version.wasCurrent);
    const previousCurrent = entry.previousCurrentByGroup[groupId];
    if (purposes.size !== 1 || deletedCurrents.length > 1
      || (deletedCurrents.length === 1 && previousCurrent !== deletedCurrents[0].imageId)
      || (deletedCurrents.length === 0 && previousCurrent !== null
        && entry.imageIds.includes(previousCurrent))) {
      fail('GALLERY_TRASH_IDENTITY_CONFLICT', '图库回收站删除前 current 与版本身份不一致', {
        status: 409
      });
    }
  }
  const primaryGroups = [...versionsByGroup].filter(([, versions]) => (
    versions[0].purpose === 'primary'
  ));
  if (primaryGroups.length > 1) {
    fail('GALLERY_TRASH_IDENTITY_CONFLICT', '图库回收站包含多个主图组', { status: 409 });
  }
  if (primaryGroups.length === 1) {
    const [primaryGroupId, primaryVersions] = primaryGroups[0];
    if (entry.previousCurrentImageId !== entry.previousCurrentByGroup[primaryGroupId]) {
      fail('GALLERY_TRASH_IDENTITY_CONFLICT', '图库回收站资产 current 与主图组 current 不一致', {
        status: 409
      });
    }
    const deletedPrimaryCurrent = primaryVersions.find((version) => version.wasCurrent);
    if (deletedPrimaryCurrent && entry.previousCurrentImageId !== deletedPrimaryCurrent.imageId) {
      fail('GALLERY_TRASH_IDENTITY_CONFLICT', '图库回收站主图 current 与删除版本不一致', {
        status: 409
      });
    }
  }
  const primaryGroupIds = new Set(primaryGroups.map(([groupId]) => groupId));
  if (entry.version === 2
    ? [...primaryGroupIds].some((groupId) => !Object.hasOwn(entry.outputByGroup, groupId))
      || Object.keys(entry.outputByGroup).some((groupId) => !versionsByGroup.has(groupId))
    : Object.keys(entry.outputByGroup).length !== primaryGroupIds.size
      || Object.keys(entry.outputByGroup).some((groupId) => !primaryGroupIds.has(groupId))) {
    fail('GALLERY_TRASH_IDENTITY_CONFLICT', '图库回收站稳定输出与主图组不一致', {
      status: 409
    });
  }
  const outputNamespaces = Object.values(entry.outputByGroup).map(galleryNamespaceKey);
  if (new Set(outputNamespaces).size !== outputNamespaces.length) {
    fail('GALLERY_TRASH_IDENTITY_CONFLICT', '回收站多个产物占用了同一稳定输出路径', { status: 409 });
  }
  for (const [groupId, ownership] of Object.entries(entry.outputOwnershipByGroup)) {
    const deletedCurrent = versionsByGroup.get(groupId)?.find((version) => version.wasCurrent);
    if (!Object.hasOwn(entry.outputByGroup, groupId)
      || !deletedCurrent
      || ownership.imageId !== deletedCurrent.imageId
      || entry.previousCurrentByGroup[groupId] !== ownership.imageId) {
      fail('GALLERY_TRASH_IDENTITY_CONFLICT', '图库回收站输出所有权与删除前 current 不一致', {
        status: 409
      });
    }
  }
  const purposeByGroup = new Map(entry.versions.map((version) => [
    version.groupId, version.purpose
  ]));
  const matchesAsset = (receipt) => receipt
    && receipt.assetKey === entry.assetKey
    && receipt.assetId === entry.assetId
    && receipt.assetName === entry.assetName
    && receipt.assetType === entry.assetType;
  for (const version of entry.versions) {
    if (!matchesAsset(receipts.get(version.imageId))) {
      fail('GALLERY_TRASH_IDENTITY_CONFLICT', '回收站版本不属于原视觉资产', { status: 409 });
    }
  }
  for (const [groupId, imageId] of Object.entries(entry.previousCurrentByGroup)) {
    if (imageId === null) continue;
    const receipt = receipts.get(imageId);
    if (!matchesAsset(receipt)
      || groupIdForReceipt(receipt) !== groupId
      || (receipt.outputPurpose ?? 'primary') !== purposeByGroup.get(groupId)) {
      fail('GALLERY_TRASH_IDENTITY_CONFLICT', '回收站组 current 与原组或用途不一致', {
        status: 409
      });
    }
  }
  if (entry.previousCurrentImageId !== null) {
    const receipt = receipts.get(entry.previousCurrentImageId);
    if (!matchesAsset(receipt) || (receipt.outputPurpose ?? 'primary') !== 'primary') {
      fail('GALLERY_TRASH_IDENTITY_CONFLICT', '回收站资产 current 与原主图身份不一致', {
        status: 409
      });
    }
  }
};

export const loadGalleryLifecycleState = async (projectRoot, paths) => {
  const [bindings, trash] = await Promise.all([
    readSafeJson(projectRoot, paths.bindings, { optional: true }),
    readSafeJson(projectRoot, paths.trash, { optional: true })
  ]);
  return Object.freeze({
    bindings: normalizeBindingState(bindings),
    trash: normalizeTrashState(trash),
    assetAliases: await readAssetAliases(projectRoot)
  });
};

export const writeBindingState = async (projectRoot, paths, value, options) => {
  const normalized = normalizeBindingState(value);
  await writeJsonAtomic(projectRoot, paths.bindings, normalized, options);
  return normalized;
};

export const writeTrashState = async (projectRoot, paths, value, options) => {
  const normalized = normalizeTrashState(value);
  await writeJsonAtomic(projectRoot, paths.trash, normalized, options);
  return normalized;
};

export const activeTrashedImageIds = (trashState) => new Set(
  trashState.entries.flatMap((entry) => entry.imageIds)
);

export const trashOutputOrigins = (entry, receipts) => {
  const explicit = Object.values(entry.outputByGroup ?? {});
  if (explicit.length || (entry.versions?.length ?? 0) > 0) return explicit;
  return entry.imageIds
    .map((imageId) => receipts.get(imageId))
    .filter((receipt) => receipt && (receipt.outputPurpose ?? 'primary') === 'primary')
    .map((receipt) => receipt.source.path);
};

export const projectGalleryReceipts = (receipts, lifecycle) => {
  const bindings = new Map(lifecycle.bindings.bindings.map((item) => [item.externalAssetKey, item]));
  const trashed = activeTrashedImageIds(lifecycle.trash);
  const legacySuppressedOrigins = lifecycle.trash.entries.map((entry) => ({
    entry,
    namespaces: new Set(trashOutputOrigins(entry, receipts).map(galleryNamespaceKey))
  }));
  const projected = new Map();
  for (const [imageId, receipt] of omitCoveredHistoricalAliases(receipts)) {
    if (trashed.has(imageId)) continue;
    if (receipt.originKind === 'historical_import' && legacySuppressedOrigins.some((item) => (
      item.entry.assetKey === receipt.assetKey
      && item.namespaces.has(galleryNamespaceKey(receipt.source.path))
    ))) continue;
    const binding = bindings.get(receipt.assetKey);
    if (!binding) {
      projected.set(imageId, Object.freeze({
        ...projectAliasedAsset(receipt, lifecycle.assetAliases),
        storageAssetKey: receipt.assetKey,
        storageAssetId: receipt.assetId,
        storageAssetName: receipt.assetName,
        storageAssetType: receipt.assetType,
        binding: null
      }));
      continue;
    }
    projected.set(imageId, Object.freeze({
      ...receipt,
      storageAssetKey: receipt.assetKey,
      storageAssetId: receipt.assetId,
      storageAssetName: receipt.assetName,
      storageAssetType: receipt.assetType,
      assetKey: binding.targetAssetKey,
      assetId: binding.targetAssetId,
      assetName: binding.targetAssetName,
      assetType: binding.targetAssetType,
      binding: Object.freeze({
        externalAssetKey: binding.externalAssetKey,
        boundAt: binding.boundAt,
        status: 'bound'
      })
    }));
  }
  return projected;
};

export const restoreStorageIdentity = (receipt) => Object.freeze({
  ...receipt,
  assetKey: receipt.storageAssetKey ?? receipt.assetKey,
  assetId: receipt.storageAssetId ?? receipt.assetId,
  assetName: receipt.storageAssetName ?? receipt.assetName,
  assetType: receipt.storageAssetType ?? receipt.assetType,
  binding: null
});
