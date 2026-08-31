import { lstat } from 'node:fs/promises';
import { join, relative } from 'node:path';

import { fail } from './errors.mjs';
import { GALLERY_DELETION_ID_PATTERN } from './identity-contracts.mjs';
import { permanentDeletionClosure } from './trash-delete-selection.mjs';
import { galleryNamespaceKey } from './stable-output-paths.mjs';
import { assertSafePath } from './path-safety.mjs';
import { fileIdentity } from './publication-identity.mjs';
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

export const createTrashPurgeOperation = ({
  serializeWithCacheSafety,
  invalidateChangedRoot,
  reconcileAndCache,
  runWithRootCheckpoint,
  loadAllRawReceipts,
  clock,
  assertRootIdentityUnchanged,
  captureOwnedPng,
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
        const absolute = join(context.paths.receipts, `${receipt.imageId}.json`);
        await assertSafePath(context.projectRoot, absolute, { type: 'file' });
        receiptTargets.push({
          path: relativePath(context.projectRoot, absolute),
          identity: fileIdentity(await lstat(absolute, { bigint: true }))
        });
      }

      const remainingBlobs = new Set([...remaining.values()].map((receipt) => receipt.blobPath));
      const blobTargets = [];
      for (const receipt of removed) {
        if (remainingBlobs.has(receipt.blobPath)
          || blobTargets.some((target) => target.path === receipt.blobPath)) continue;
        try {
          const owned = await captureOwnedPng(context, receipt.blobPath, receipt.source);
          blobTargets.push({ path: receipt.blobPath, identity: owned.identity });
        } catch (error) {
          if (!['GALLERY_IMAGE_NOT_FOUND', 'GALLERY_PATH_MISSING'].includes(error?.code)) throw error;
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
