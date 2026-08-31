import { lstat } from 'node:fs/promises';
import { join, relative } from 'node:path';

import { fail } from './errors.mjs';
import { GALLERY_DELETION_ID_PATTERN } from './identity-contracts.mjs';
import { permanentDeletionClosure } from './trash-delete-selection.mjs';
import { galleryNamespaceKey } from './stable-output-paths.mjs';
import { assertSafePath, projectPath } from './path-safety.mjs';
import { fileIdentity, sameFileIdentity } from './publication-identity.mjs';
import { assertProjectId, normalizeClock } from './service-contracts.mjs';
import { beginTrashPurge, recoverTrashPurge } from './trash-purge-journal.mjs';

const assertDeletionId = (value) => {
  if (typeof value !== 'string' || !GALLERY_DELETION_ID_PATTERN.test(value)) {
    fail('INVALID_GALLERY_DELETION', '回收站删除操作编号无效');
  }
  return value;
};

const relativePath = (root, target) => relative(root, target).replaceAll('\\', '/');

const uniqueTargets = (targets) => [...new Map(targets.map((target) => [
  galleryNamespaceKey(target.path), target
])).values()];

export const captureTrashPurgeOwnership = async ({
  context,
  imageIds,
  receipts,
  captureOwnedPng
}) => {
  const ownershipByImageId = {};
  for (const imageId of imageIds) {
    const receipt = receipts.get(imageId);
    if (!receipt) continue;
    const receiptAbsolute = join(context.paths.receipts, `${imageId}.json`);
    await assertSafePath(context.projectRoot, receiptAbsolute, { type: 'file' });
    let blobIdentity = null;
    try {
      blobIdentity = (await captureOwnedPng(context, receipt.blobPath, receipt.source)).identity;
    } catch (error) {
      if (![
        'GALLERY_IMAGE_NOT_FOUND', 'GALLERY_PATH_MISSING',
        'GALLERY_IMAGE_CHANGED', 'INVALID_GALLERY_IMAGE'
      ].includes(error?.code)) throw error;
    }
    ownershipByImageId[imageId] = Object.freeze({
      receiptIdentity: fileIdentity(await lstat(receiptAbsolute, { bigint: true })),
      blobPath: receipt.blobPath,
      blobIdentity
    });
  }
  return Object.freeze(ownershipByImageId);
};

const assertOwnedFileUnchanged = async (context, target, expectedIdentity, imageId) => {
  try {
    await assertSafePath(context.projectRoot, target, { type: 'file' });
    const observedIdentity = fileIdentity(await lstat(target, { bigint: true }));
    if (sameFileIdentity(observedIdentity, expectedIdentity)) return;
  } catch (error) {
    if (!['ENOENT', 'GALLERY_PATH_MISSING'].includes(error?.code)) throw error;
  }
  fail(
    'GALLERY_TRASH_PURGE_OWNERSHIP_CONFLICT',
    `图库文件在删除所有权确认期间发生变化：${imageId}`,
    { status: 409 }
  );
};

export const assertTrashPurgeOwnershipUnchanged = async ({
  context,
  ownershipByImageId
}) => {
  for (const [imageId, ownership] of Object.entries(ownershipByImageId)) {
    await assertOwnedFileUnchanged(
      context,
      join(context.paths.receipts, `${imageId}.json`),
      ownership.receiptIdentity,
      imageId
    );
    if (!ownership.blobIdentity) continue;
    await assertOwnedFileUnchanged(
      context,
      projectPath(context.projectRoot, ownership.blobPath).absolute,
      ownership.blobIdentity,
      imageId
    );
  }
};

export const createTrashPurgeOperation = ({
  serializeWithCacheSafety,
  invalidateChangedRoot,
  reconcileAndCache,
  runWithRootCheckpoint,
  loadAllRawReceipts,
  clock,
  assertRootIdentityUnchanged,
  lifecycleFault
}) => async ({ projectId, deletionId } = {}) => {
  const id = assertProjectId(projectId);
  assertDeletionId(deletionId);
  return serializeWithCacheSafety(id, async (prepared) => {
    invalidateChangedRoot(id, prepared);
    const context = await reconcileAndCache(prepared, { allowStored: true });
    return runWithRootCheckpoint(context, async () => {
      const entry = context.lifecycle.trash.entries.find((item) => (
        item.deletionId === deletionId
      ));
      if (!entry) fail('GALLERY_TRASH_NOT_FOUND', '回收站项目不存在', { status: 404 });
      const rawReceipts = await loadAllRawReceipts(context);
      const removedImageIds = permanentDeletionClosure(rawReceipts, entry.imageIds);
      const removedSet = new Set(removedImageIds);
      const removed = removedImageIds.map((imageId) => rawReceipts.get(imageId)).filter(Boolean);
      const remaining = new Map([...rawReceipts].filter(([imageId]) => !removedSet.has(imageId)));

      const receiptTargets = [];
      for (const receipt of removed) {
        const ownership = entry.purgeOwnershipByImageId[receipt.imageId];
        if (!ownership) {
          fail('GALLERY_TRASH_PURGE_OWNERSHIP_CONFLICT',
            `回收站缺少回执永久清理所有权：${receipt.imageId}`, { status: 409 });
        }
        receiptTargets.push({
          path: relativePath(
            context.projectRoot,
            join(context.paths.receipts, `${receipt.imageId}.json`)
          ),
          identity: ownership.receiptIdentity
        });
      }

      const remainingBlobs = new Set([...remaining.values()].map((receipt) => receipt.blobPath));
      const blobTargets = [];
      for (const receipt of removed) {
        if (remainingBlobs.has(receipt.blobPath)
          || blobTargets.some((target) => target.path === receipt.blobPath)) continue;
        const ownership = entry.purgeOwnershipByImageId[receipt.imageId];
        if (ownership?.blobPath === receipt.blobPath && ownership.blobIdentity) {
          blobTargets.push({ path: receipt.blobPath, identity: ownership.blobIdentity });
        }
      }

      const remainingSources = new Set([...remaining.values()].map((receipt) => (
        galleryNamespaceKey(receipt.source.path)
      )));
      const sourceTargets = uniqueTargets(removed.flatMap((receipt) => {
        const version = entry.versions.find((item) => item.imageId === receipt.imageId);
        return remainingSources.has(galleryNamespaceKey(receipt.source.path))
          || !version?.sourceIdentity
          ? []
          : [{ path: receipt.source.path, identity: version.sourceIdentity }];
      }));

      const nowIso = normalizeClock(clock);
      const emptiedExternalAssetKeys = new Set(removed
        .filter((receipt) => receipt.assetType === 'external')
        .map((receipt) => receipt.assetKey)
        .filter((assetKey) => ![...remaining.values()].some((receipt) => (
          receipt.assetKey === assetKey
        ))));
      const nextBindings = {
        version: 1,
        updatedAt: nowIso,
        bindings: context.lifecycle.bindings.bindings.filter((binding) => (
          !emptiedExternalAssetKeys.has(binding.externalAssetKey)
        ))
      };
      const nextTrash = {
        version: 1,
        updatedAt: nowIso,
        entries: context.lifecycle.trash.entries.filter((item) => item.deletionId !== deletionId)
      };
      await beginTrashPurge(context.projectRoot, context.paths, {
        deletionId,
        receiptTargets,
        blobTargets,
        sourceTargets,
        nextBindings,
        nextTrash
      }, { beforeWrite: () => assertRootIdentityUnchanged(context) });
      await recoverTrashPurge({
        projectRoot: context.projectRoot,
        paths: context.paths,
        beforeWrite: () => assertRootIdentityUnchanged(context),
        lifecycleFault
      });
      await reconcileAndCache(prepared, { allowStored: false });
      return Object.freeze({
        version: 1,
        projectId: id,
        deletionId,
        purgedCount: entry.imageIds.length
      });
    });
  }, { invalidateOnError: true });
};
