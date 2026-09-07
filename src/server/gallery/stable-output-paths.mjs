import { fail } from './errors.mjs';
import { imageGroupIdForReceipt } from './service-contracts.mjs';

export const galleryNamespaceKey = (relativePath) => (
  process.platform === 'win32' ? relativePath.toLowerCase() : relativePath
);

const sourceNamespaceKey = (receipt) => [
  receipt.assetType,
  receipt.outputPurpose ?? 'primary',
  galleryNamespaceKey(receipt.source.path),
  receipt.source.sha256,
  receipt.source.size
].join('\0');

const exactSourceKey = (receipt) => [
  receipt.assetKey,
  receipt.groupId ?? imageGroupIdForReceipt(receipt),
  sourceNamespaceKey(receipt)
].join('\0');

const formalLegacyAliasKey = (receipt) => [
  sourceNamespaceKey(receipt),
  `${receipt.assetId}_${receipt.assetName}`
].join('\0');

const storedLegacyAliasKey = (receipt) => [
  sourceNamespaceKey(receipt),
  receipt.assetName
].join('\0');

const isExplicitLegacyAliasFor = (alias, receipt) => (
  /^legacy-[a-f0-9]{16}$/u.test(alias.assetId)
  && storedLegacyAliasKey(alias) === formalLegacyAliasKey(receipt)
);

const isFormalPrimaryGeneration = (receipt) => ['generation', 'cross_season'].includes(receipt.originKind)
  && receipt.parentImageId === null
  && (receipt.outputPurpose ?? 'primary') === 'primary';

export const historicalAliasCoveredByReceipt = (alias, receipt) => (
  alias?.originKind === 'historical_import'
  && isFormalPrimaryGeneration(receipt)
  && (exactSourceKey(alias) === exactSourceKey(receipt)
    || isExplicitLegacyAliasFor(alias, receipt))
);

export const omitCoveredHistoricalAliases = (receipts) => {
  const formalReceipts = [...receipts.values()].filter(isFormalPrimaryGeneration);
  const formalSources = new Set(formalReceipts.map(exactSourceKey));
  const formalLegacyAliases = new Set(formalReceipts.map(formalLegacyAliasKey));
  return new Map([...receipts].filter(([, receipt]) => (
    receipt.originKind !== 'historical_import'
    || (!formalSources.has(exactSourceKey(receipt))
      && (!/^legacy-[a-f0-9]{16}$/u.test(receipt.assetId)
        || !formalLegacyAliases.has(storedLegacyAliasKey(receipt))))
  )));
};

export const chooseStableOutputPath = (primaryVersions, requestedOutput, currentImageId) => {
  if (typeof requestedOutput === 'string' && requestedOutput) return requestedOutput;
  const lineageRoot = [...primaryVersions]
    .filter((item) => item.parentImageId === null)
    .sort((left, right) => (
      Date.parse(left.createdAt) - Date.parse(right.createdAt)
      || left.imageId.localeCompare(right.imageId)
    ))[0];
  return (lineageRoot
    ?? primaryVersions.find((item) => item.imageId === currentImageId)).source.path;
};

export const stableOutputOwnerForPath = (sourcePath, outputByGroup) => {
  const sourceKey = galleryNamespaceKey(sourcePath);
  return Object.entries(outputByGroup ?? {}).find(([, outputPath]) => (
    galleryNamespaceKey(outputPath) === sourceKey
  ))?.[0] ?? null;
};

export const assertReceiptSourcePathOwnership = (sourcePath, groupId, outputByGroup) => {
  const ownerGroupId = stableOutputOwnerForPath(sourcePath, outputByGroup);
  if (ownerGroupId && ownerGroupId !== groupId) {
    fail('GALLERY_OUTPUT_PATH_CONFLICT', '图片源路径已由其他主图片组的稳定输出占用', {
      status: 409
    });
  }
};

export const assertReceiptRegistrationPathOwnership = async ({
  receipt,
  groupId,
  currentState,
  readOwnerReceipt,
  existingReceipts = []
}) => {
  const conflictingSourceOwner = existingReceipts.find((existing) => (
    existing.imageId !== receipt.imageId
    && (existing.groupId ?? imageGroupIdForReceipt(existing)) !== groupId
    && galleryNamespaceKey(existing.source.path) === galleryNamespaceKey(receipt.source.path)
    && ((existing.outputPurpose ?? 'primary') === 'primary'
      || (receipt.outputPurpose ?? 'primary') === 'primary')
    && !historicalAliasCoveredByReceipt(existing, receipt)
  ));
  if (conflictingSourceOwner) {
    fail('GALLERY_OUTPUT_PATH_CONFLICT', '主图稳定输出路径已由其他图片组的源文件占用', {
      status: 409
    });
  }
  const ownerGroupId = stableOutputOwnerForPath(
    receipt.source.path,
    currentState?.outputByGroup
  );
  if (!ownerGroupId || ownerGroupId === groupId) return;
  const ownerImageId = currentState?.currentByGroup?.[ownerGroupId];
  const ownerReceipt = typeof ownerImageId === 'string'
    ? await readOwnerReceipt(ownerImageId)
    : null;
  if (!historicalAliasCoveredByReceipt(ownerReceipt, receipt)) {
    assertReceiptSourcePathOwnership(receipt.source.path, groupId, currentState?.outputByGroup);
  }
};

export const assertStableOutputPathOwnership = (receipts, outputByGroup) => {
  const outputOwnerByPath = new Map();
  for (const [groupId, outputPath] of Object.entries(outputByGroup)) {
    const key = galleryNamespaceKey(outputPath);
    const existingOwner = outputOwnerByPath.get(key);
    if (existingOwner && existingOwner !== groupId) {
      fail('GALLERY_OUTPUT_PATH_CONFLICT', '两个主图片组不能共享稳定输出路径', { status: 409 });
    }
    outputOwnerByPath.set(key, groupId);
  }
  for (const receipt of receipts.values()) {
    const outputOwner = outputOwnerByPath.get(galleryNamespaceKey(receipt.source.path));
    if (outputOwner && outputOwner !== receipt.groupId) {
      fail('GALLERY_OUTPUT_PATH_CONFLICT', '图片源路径已由其他主图片组的稳定输出占用', {
        status: 409
      });
    }
  }
};
