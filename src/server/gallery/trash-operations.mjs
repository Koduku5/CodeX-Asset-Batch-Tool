import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';

import { fail } from './errors.mjs';
import { writeBindingState, writeTrashState, projectGalleryReceipts } from './lifecycle-state.mjs';
import { assertSafePath, projectPath } from './path-safety.mjs';
import { assertImageId, assertProjectId, findReceipt, normalizeClock } from './service-contracts.mjs';

const assertDeletionId = (value) => {
  if (typeof value !== 'string' || !/^gallery-delete-[a-f0-9]{32}$/u.test(value)) {
    fail('INVALID_GALLERY_DELETION', '回收站删除操作编号无效');
  }
  return value;
};

const deletionClosure = (index, rootImageId, scope) => {
  const root = findReceipt(index, rootImageId);
  if (scope === 'asset') {
    return Object.freeze(index.receipts
      .filter((receipt) => receipt.assetKey === root.assetKey)
      .map((receipt) => receipt.imageId));
  }
  const selected = new Set([root.imageId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const receipt of index.receipts) {
      if (receipt.parentImageId && selected.has(receipt.parentImageId)
        && !selected.has(receipt.imageId)) {
        selected.add(receipt.imageId);
        changed = true;
      }
    }
  }
  return Object.freeze([...selected]);
};

const trashEntryDto = (entry, receipts) => {
  const versions = entry.imageIds.map((imageId) => receipts.get(imageId)).filter(Boolean);
  return Object.freeze({
    deletionId: entry.deletionId,
    scope: entry.scope,
    imageIds: entry.imageIds,
    previewImageId: versions[0]?.imageId ?? null,
    assetId: entry.assetId,
    assetName: entry.assetName,
    assetType: entry.assetType,
    originKinds: Object.freeze([...new Set(versions.map((receipt) => receipt.originKind))]),
    versionCount: versions.length,
    descendantCount: Math.max(0, entry.imageIds.length - 1),
    deletedAt: entry.deletedAt,
    purgeAt: entry.purgeAt,
    canRestore: versions.length === entry.imageIds.length
  });
};

export const createGalleryTrashOperations = ({
  serializeWithCacheSafety,
  prepare,
  invalidateChangedRoot,
  reconcileAndCache,
  runWithRootCheckpoint,
  assertImagesNotReferencedByActiveWork,
  loadAllRawReceipts,
  clock,
  assertRootIdentityUnchanged,
  contextWithLifecycle,
  rebuildAndCache,
  replaceOutputMirrorFromBlob,
  readVerifiedPng,
  withCachedIndex,
  readStoredReceipt
}) => {
  const deleteImages = async ({ projectId, imageId, scope = 'branch' } = {}) => {
    const id = assertProjectId(projectId);
    const selectedImageId = assertImageId(imageId);
    if (!['branch', 'asset'].includes(scope)) fail('INVALID_GALLERY_DELETION', '图库删除范围无效');
    return serializeWithCacheSafety(id, async () => {
      const prepared = await prepare(id);
      invalidateChangedRoot(id, prepared);
      let context = await reconcileAndCache(prepared, { allowStored: true });
      return runWithRootCheckpoint(context, async () => {
        const selected = findReceipt(context.index, selectedImageId);
        const imageIds = deletionClosure(context.index, selectedImageId, scope);
        await assertImagesNotReferencedByActiveWork(context, imageIds);
        const rawReceipts = await loadAllRawReceipts(context);
        const removedReceipts = imageIds.map((candidate) => rawReceipts.get(candidate)).filter(Boolean);
        const now = new Date(normalizeClock(clock));
        const purgeAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
        const deletionId = `gallery-delete-${randomUUID().replaceAll('-', '')}`;
        const trash = await writeTrashState(context.projectRoot, context.paths, {
          version: 1,
          updatedAt: now.toISOString(),
          entries: [...context.lifecycle.trash.entries, {
            deletionId,
            scope,
            imageIds,
            assetKey: selected.assetKey,
            assetId: selected.assetId,
            assetName: selected.assetName,
            assetType: selected.assetType,
            previousCurrentImageId: context.index.currentByAsset[selected.assetKey] ?? null,
            deletedAt: now.toISOString(),
            purgeAt
          }]
        }, { beforeWrite: () => assertRootIdentityUnchanged(context) });
        context = contextWithLifecycle(context, Object.freeze({ ...context.lifecycle, trash }));
        context = await rebuildAndCache(context, rawReceipts, now.toISOString());
        const nextCurrentId = context.index.currentByAsset[selected.assetKey] ?? null;
        const nextCurrent = nextCurrentId
          ? context.index.receipts.find((receipt) => receipt.imageId === nextCurrentId)
          : null;
        if (nextCurrent && (nextCurrent.outputPurpose ?? 'primary') === 'primary') {
          await replaceOutputMirrorFromBlob(
            context,
            nextCurrent,
            new Set(removedReceipts.map((receipt) => receipt.source.sha256))
          );
        }
        const liveSourcePaths = new Set(context.index.receipts.map((receipt) => receipt.source.path));
        for (const receipt of removedReceipts) {
          if (liveSourcePaths.has(receipt.source.path)) continue;
          try {
            await readVerifiedPng(context.projectRoot, receipt.source.path, { expected: receipt.source });
            await rm(projectPath(context.projectRoot, receipt.source.path).absolute, { force: true });
          } catch (error) {
            if (!['GALLERY_IMAGE_NOT_FOUND', 'GALLERY_PATH_MISSING', 'GALLERY_IMAGE_CHANGED']
              .includes(error?.code)) throw error;
          }
        }
        return Object.freeze({
          version: 1,
          projectId: id,
          deletionId,
          scope,
          imageIds,
          deletedCount: imageIds.length,
          descendantCount: Math.max(0, imageIds.length - 1),
          deletedAt: now.toISOString(),
          purgeAt,
          asset: Object.freeze({
            assetId: selected.assetId,
            assetName: selected.assetName,
            assetType: selected.assetType
          })
        });
      });
    }, { invalidateOnError: true });
  };

  const permanentlyDeleteTrash = async ({ projectId, deletionId } = {}) => {
    const id = assertProjectId(projectId);
    assertDeletionId(deletionId);
    return serializeWithCacheSafety(id, async () => {
      const prepared = await prepare(id);
      invalidateChangedRoot(id, prepared);
      let context = await reconcileAndCache(prepared, { allowStored: true });
      return runWithRootCheckpoint(context, async () => {
        const entry = context.lifecycle.trash.entries.find((item) => item.deletionId === deletionId);
        if (!entry) fail('GALLERY_TRASH_NOT_FOUND', '回收站项目不存在', { status: 404 });
        const rawReceipts = await loadAllRawReceipts(context);
        const removed = entry.imageIds.map((imageId) => rawReceipts.get(imageId)).filter(Boolean);
        const remaining = new Map([...rawReceipts].filter(([imageId]) => !entry.imageIds.includes(imageId)));
        for (const receipt of removed) {
          const receiptPath = join(context.paths.receipts, `${receipt.imageId}.json`);
          await assertSafePath(context.projectRoot, receiptPath, { type: 'file' }).catch((error) => {
            if (error?.code !== 'GALLERY_PATH_MISSING') throw error;
          });
          await rm(receiptPath, { force: true });
        }
        const remainingSources = new Set([...remaining.values()].map((receipt) => receipt.source.path));
        const remainingBlobs = new Set([...remaining.values()].map((receipt) => receipt.blobPath));
        for (const receipt of removed) {
          for (const [relativePath, stillReferenced] of [
            [receipt.source.path, remainingSources.has(receipt.source.path)],
            [receipt.blobPath, remainingBlobs.has(receipt.blobPath)]
          ]) {
            if (stillReferenced) continue;
            try {
              await readVerifiedPng(context.projectRoot, relativePath, { expected: receipt.source });
              await rm(projectPath(context.projectRoot, relativePath).absolute, { force: true });
            } catch (error) {
              if (!['GALLERY_IMAGE_NOT_FOUND', 'GALLERY_PATH_MISSING'].includes(error?.code)) throw error;
            }
          }
        }
        const nowIso = normalizeClock(clock);
        const emptiedExternalAssetKeys = new Set(removed
          .filter((receipt) => receipt.assetType === 'external')
          .map((receipt) => receipt.assetKey)
          .filter((assetKey) => ![...remaining.values()].some((receipt) => receipt.assetKey === assetKey)));
        let bindings = context.lifecycle.bindings;
        if (emptiedExternalAssetKeys.size) {
          bindings = await writeBindingState(context.projectRoot, context.paths, {
            version: 1,
            updatedAt: nowIso,
            bindings: context.lifecycle.bindings.bindings.filter((binding) => (
              !emptiedExternalAssetKeys.has(binding.externalAssetKey)
            ))
          }, { beforeWrite: () => assertRootIdentityUnchanged(context) });
        }
        const trash = await writeTrashState(context.projectRoot, context.paths, {
          version: 1,
          updatedAt: nowIso,
          entries: context.lifecycle.trash.entries.filter((item) => item.deletionId !== deletionId)
        }, { beforeWrite: () => assertRootIdentityUnchanged(context) });
        context = contextWithLifecycle(context, Object.freeze({
          ...context.lifecycle,
          bindings,
          trash
        }));
        await rebuildAndCache(context, remaining, nowIso);
        return Object.freeze({
          version: 1,
          projectId: id,
          deletionId,
          purgedCount: entry.imageIds.length
        });
      });
    }, { invalidateOnError: true });
  };

  const listTrash = async ({ projectId } = {}) => {
    const id = assertProjectId(projectId);
    const expired = await withCachedIndex(id, async (context) => {
      const nowMs = new Date(normalizeClock(clock)).getTime();
      return context.lifecycle.trash.entries
        .filter((entry) => Date.parse(entry.purgeAt) <= nowMs)
        .map((entry) => entry.deletionId);
    });
    for (const deletionId of expired) {
      await permanentlyDeleteTrash({ projectId: id, deletionId }).catch((error) => {
        if (error?.code !== 'GALLERY_TRASH_NOT_FOUND') throw error;
      });
    }
    return withCachedIndex(id, async (context) => {
      const rawReceipts = await loadAllRawReceipts(context);
      return Object.freeze({
        version: 1,
        projectId: context.id,
        entries: Object.freeze(context.lifecycle.trash.entries
          .map((entry) => trashEntryDto(entry, rawReceipts))
          .sort((left, right) => Date.parse(right.deletedAt) - Date.parse(left.deletedAt)))
      });
    });
  };

  const restoreTrash = async ({ projectId, deletionId } = {}) => {
    const id = assertProjectId(projectId);
    assertDeletionId(deletionId);
    return serializeWithCacheSafety(id, async () => {
      const prepared = await prepare(id);
      invalidateChangedRoot(id, prepared);
      let context = await reconcileAndCache(prepared, { allowStored: true });
      return runWithRootCheckpoint(context, async () => {
        const entry = context.lifecycle.trash.entries.find((item) => item.deletionId === deletionId);
        if (!entry) fail('GALLERY_TRASH_NOT_FOUND', '回收站项目不存在', { status: 404 });
        const rawReceipts = await loadAllRawReceipts(context);
        if (entry.imageIds.some((imageId) => !rawReceipts.has(imageId))) {
          fail('GALLERY_TRASH_NOT_RESTORABLE', '回收站图片已被永久清理，无法恢复', { status: 409 });
        }
        const nowIso = normalizeClock(clock);
        const trash = await writeTrashState(context.projectRoot, context.paths, {
          version: 1,
          updatedAt: nowIso,
          entries: context.lifecycle.trash.entries.filter((item) => item.deletionId !== deletionId)
        }, { beforeWrite: () => assertRootIdentityUnchanged(context) });
        context = contextWithLifecycle(context, Object.freeze({ ...context.lifecycle, trash }));
        const projected = projectGalleryReceipts(rawReceipts, context.lifecycle);
        const prior = entry.previousCurrentImageId ? projected.get(entry.previousCurrentImageId) : null;
        const currentByAsset = { ...context.index.currentByAsset };
        if (prior && !currentByAsset[prior.assetKey]) currentByAsset[prior.assetKey] = prior.imageId;
        context = await rebuildAndCache(context, rawReceipts, nowIso, {
          currentState: {
            version: 1,
            updatedAt: nowIso,
            currentByAsset,
            approvedImageIds: [...context.index.approvedImageIds]
          }
        });
        if (prior && context.index.currentByAsset[prior.assetKey] === prior.imageId) {
          await replaceOutputMirrorFromBlob(context, prior, new Set());
        }
        return Object.freeze({
          version: 1,
          projectId: id,
          deletionId,
          restoredImageIds: entry.imageIds,
          restoredCount: entry.imageIds.length
        });
      });
    }, { invalidateOnError: true });
  };

  const readTrashImage = async ({ projectId, deletionId, imageId } = {}) => {
    const selectedImageId = assertImageId(imageId);
    return withCachedIndex(projectId, async (context) => {
      const entry = context.lifecycle.trash.entries.find((item) => item.deletionId === deletionId);
      if (!entry || !entry.imageIds.includes(selectedImageId)) {
        fail('GALLERY_TRASH_NOT_FOUND', '回收站图片不存在', { status: 404 });
      }
      const receipt = await readStoredReceipt(context.projectRoot, context.paths, selectedImageId);
      const verified = await readVerifiedPng(context.projectRoot, receipt.blobPath, {
        expected: receipt.source
      });
      return Object.freeze({
        bytes: verified.bytes,
        etag: `"${verified.snapshot.sha256}"`,
        lastModified: new Date(verified.mtimeMs).toUTCString()
      });
    });
  };

  return Object.freeze({ deleteImages, listTrash, restoreTrash, readTrashImage, permanentlyDeleteTrash });
};
