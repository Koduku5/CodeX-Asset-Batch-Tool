import { fail } from './errors.mjs';

const namespaceKey = (relativePath) => (
  process.platform === 'win32' ? relativePath.toLowerCase() : relativePath
);

const exactSourceKey = (receipt) => [
  namespaceKey(receipt.source.path),
  receipt.source.sha256,
  receipt.source.size
].join('\0');

const isFormalPrimaryGeneration = (receipt) => receipt.originKind === 'generation'
  && receipt.parentImageId === null
  && (receipt.outputPurpose ?? 'primary') === 'primary';

export const historicalAliasCoveredByReceipt = (alias, receipt) => (
  alias?.originKind === 'historical_import'
  && isFormalPrimaryGeneration(receipt)
  && exactSourceKey(alias) === exactSourceKey(receipt)
);

export const omitCoveredHistoricalAliases = (receipts) => {
  const formalSources = new Set([...receipts.values()]
    .filter(isFormalPrimaryGeneration)
    .map(exactSourceKey));
  return new Map([...receipts].filter(([, receipt]) => (
    receipt.originKind !== 'historical_import'
    || !formalSources.has(exactSourceKey(receipt))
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
  const sourceKey = namespaceKey(sourcePath);
  return Object.entries(outputByGroup ?? {}).find(([, outputPath]) => (
    namespaceKey(outputPath) === sourceKey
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
  readOwnerReceipt
}) => {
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
    const key = namespaceKey(outputPath);
    const existingOwner = outputOwnerByPath.get(key);
    if (existingOwner && existingOwner !== groupId) {
      fail('GALLERY_OUTPUT_PATH_CONFLICT', '两个主图片组不能共享稳定输出路径', { status: 409 });
    }
    outputOwnerByPath.set(key, groupId);
  }
  for (const receipt of receipts.values()) {
    const outputOwner = outputOwnerByPath.get(namespaceKey(receipt.source.path));
    if (outputOwner && outputOwner !== receipt.groupId) {
      fail('GALLERY_OUTPUT_PATH_CONFLICT', '图片源路径已由其他主图片组的稳定输出占用', {
        status: 409
      });
    }
  }
};
