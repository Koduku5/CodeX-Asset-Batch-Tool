import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';

import { fail } from './errors.mjs';
import { preserveCurrentState } from './gallery-index.mjs';
import { GALLERY_DELETION_ID_PATTERN } from './identity-contracts.mjs';
import { writeBindingState, writeTrashState, projectGalleryReceipts } from './lifecycle-state.mjs';
import {
  beginLifecyclePublication,
  completeLifecyclePublication
} from './lifecycle-publication.mjs';
import { cleanupDeletedSources } from './lifecycle-recovery.mjs';
import { assertSafePath, projectPath } from './path-safety.mjs';
import {
  assertImageId,
  assertProjectId,
  findReceipt,
  imageGroupIdForReceipt,
  normalizeClock
} from './service-contracts.mjs';

const assertDeletionId = (value) => {
  if (typeof value !== 'string' || !GALLERY_DELETION_ID_PATTERN.test(value)) {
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
  const identityVersions = entry.versions.length ? entry.versions : versions.map((receipt) => {
    const groupId = imageGroupIdForReceipt(receipt);
    return Object.freeze({
      imageId: receipt.imageId,
      versionId: receipt.imageId,
      assetKey: receipt.assetKey,
      groupId,
      purpose: receipt.outputPurpose ?? 'primary',
      parentImageId: receipt.parentImageId,
      sourceImageId: receipt.parentImageId,
      wasCurrent: entry.previousCurrentByGroup[groupId] === receipt.imageId
    });
  });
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
    canRestore: versions.length === entry.imageIds.length,
    versions: Object.freeze(identityVersions.map((version) => Object.freeze({
      imageId: version.imageId,
      versionId: version.versionId,
      assetKey: version.assetKey,
      groupId: version.groupId,
      purpose: version.purpose,
      parentImageId: version.parentImageId,
      sourceImageId: version.sourceImageId,
      wasCurrent: version.wasCurrent
    })))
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
  removeOutputMirrorIfOwned,
  captureOwnedPng,
  removeOwnedPng,
  readVerifiedPng,
  withCachedIndex,
  readStoredReceipt,
  lifecycleFault
}) => {
  const deleteImages = async ({ projectId, imageId, scope = 'branch' } = {}) => {
    const id = assertProjectId(projectId);
    const selectedImageId = assertImageId(imageId);
    if (!['branch', 'asset'].includes(scope)) fail('INVALID_GALLERY_DELETION', '图库删除范围无效');
    return serializeWithCacheSafety(id, async (prepared) => {
      invalidateChangedRoot(id, prepared);
      let context = await reconcileAndCache(prepared, { allowStored: true });
      return runWithRootCheckpoint(context, async () => {
        const selected = findReceipt(context.index, selectedImageId);
        const imageIds = deletionClosure(context.index, selectedImageId, scope);
        await assertImagesNotReferencedByActiveWork(context, imageIds);
        const rawReceipts = await loadAllRawReceipts(context);
        const removedReceipts = imageIds.map((candidate) => rawReceipts.get(candidate)).filter(Boolean);
        await lifecycleFault('after_receipt_blob_verify');
        const now = new Date(normalizeClock(clock));
        const purgeAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
        const deletionId = `gallery-delete-${randomUUID().replaceAll('-', '')}`;
        const versionIdentities = [];
        for (const rawReceipt of removedReceipts) {
          const receipt = findReceipt(context.index, rawReceipt.imageId);
          const groupId = receipt.groupId ?? imageGroupIdForReceipt(receipt);
          const isStableOutput = context.index.outputByGroup[groupId] === rawReceipt.source.path;
          const sourceOwnership = isStableOutput ? null : await captureOwnedPng(
            context,
            rawReceipt.source.path,
            rawReceipt.source
          ).catch((error) => {
            if ([
              'GALLERY_IMAGE_NOT_FOUND',
              'GALLERY_PATH_MISSING',
              'GALLERY_IMAGE_CHANGED',
              'INVALID_GALLERY_IMAGE'
            ].includes(error?.code)) return null;
            throw error;
          });
          versionIdentities.push({
            imageId: receipt.imageId,
            versionId: receipt.imageId,
            assetKey: receipt.assetKey,
            groupId,
            purpose: receipt.outputPurpose ?? 'primary',
            parentImageId: receipt.parentImageId,
            sourceImageId: receipt.parentImageId,
            wasCurrent: context.index.currentByGroup[groupId] === receipt.imageId,
            sourceIdentity: sourceOwnership?.identity ?? null
          });
        }
        const affectedGroupIds = [...new Set(versionIdentities.map((version) => version.groupId))];
        const outputByGroup = Object.fromEntries(affectedGroupIds
          .filter((groupId) => versionIdentities.some((version) => (
            version.groupId === groupId && version.purpose === 'primary'
          )))
          .map((groupId) => [groupId, context.index.outputByGroup[groupId]])
          .filter(([, outputPath]) => typeof outputPath === 'string'));
        const outputOwnershipByGroup = {};
        for (const [groupId, outputPath] of Object.entries(outputByGroup)) {
          const currentImageId = context.index.currentByGroup[groupId];
          const currentReceipt = rawReceipts.get(currentImageId);
          if (!currentReceipt || !imageIds.includes(currentImageId)) continue;
          const ownership = await captureOwnedPng(context, outputPath, currentReceipt.source);
          outputOwnershipByGroup[groupId] = {
            imageId: currentImageId,
            identity: ownership.identity
          };
        }
        await beginLifecyclePublication(context.projectRoot, context.paths, {
          operation: 'delete',
          deletionId,
          outputOwnershipByGroup
        }, { beforeWrite: () => assertRootIdentityUnchanged(context) });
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
            previousCurrentByGroup: Object.fromEntries(affectedGroupIds.map((groupId) => [
              groupId,
              context.index.currentByGroup[groupId] ?? null
            ])),
            versions: versionIdentities,
            outputByGroup,
            outputOwnershipByGroup,
            deletedAt: now.toISOString(),
            purgeAt
          }]
        }, { beforeWrite: () => assertRootIdentityUnchanged(context) });
        context = contextWithLifecycle(context, Object.freeze({ ...context.lifecycle, trash }));
        await lifecycleFault('after_trash_persist');
        context = await rebuildAndCache(context, rawReceipts, now.toISOString());
        await lifecycleFault('after_group_persist');
        const nextCurrentId = context.index.currentByAsset[selected.assetKey] ?? null;
        const nextCurrent = nextCurrentId
          ? context.index.receipts.find((receipt) => receipt.imageId === nextCurrentId)
          : null;
        if (nextCurrent && (nextCurrent.outputPurpose ?? 'primary') === 'primary'
          && context.index.legacyUnsyncedOutputByGroup?.[nextCurrent.groupId]
            !== nextCurrent.imageId) {
          await replaceOutputMirrorFromBlob(
            context,
            nextCurrent,
            Object.values(outputOwnershipByGroup).map((ownership) => ({
              snapshot: rawReceipts.get(ownership.imageId)?.source,
              identity: ownership.identity
            })),
            context.index.outputByGroup[nextCurrent.groupId],
            { deletionId, groupId: nextCurrent.groupId }
          );
        } else {
          for (const [groupId, outputPath] of Object.entries(outputByGroup)) {
            if (context.index.currentByGroup[groupId]) continue;
            const ownership = outputOwnershipByGroup[groupId];
            await removeOutputMirrorIfOwned(context, outputPath, ownership ? [{
              snapshot: rawReceipts.get(ownership.imageId)?.source,
              identity: ownership.identity
            }] : []);
          }
        }
        await lifecycleFault('after_output_publication');
        await cleanupDeletedSources({
          context,
          receipts: rawReceipts,
          entry: context.lifecycle.trash.entries.find((item) => item.deletionId === deletionId),
          checkpoint: () => assertRootIdentityUnchanged(context),
          removeOwnedPng
        });
        await lifecycleFault('after_source_cleanup');
        await completeLifecyclePublication(
          context.projectRoot,
          context.paths,
          deletionId,
          { beforeWrite: () => assertRootIdentityUnchanged(context) }
        );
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
    return serializeWithCacheSafety(id, async (prepared) => {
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
    return serializeWithCacheSafety(id, async (prepared) => {
      invalidateChangedRoot(id, prepared);
      let context = await reconcileAndCache(prepared, { allowStored: true });
      return runWithRootCheckpoint(context, async () => {
        const entry = context.lifecycle.trash.entries.find((item) => item.deletionId === deletionId);
        if (!entry) fail('GALLERY_TRASH_NOT_FOUND', '回收站项目不存在', { status: 404 });
        if (entry.versions.length !== entry.imageIds.length) {
          fail('GALLERY_TRASH_NOT_RESTORABLE', '旧版回收记录缺少逐版本身份，无法安全恢复', {
            status: 409
          });
        }
        const rawReceipts = await loadAllRawReceipts(context);
        if (entry.imageIds.some((imageId) => !rawReceipts.has(imageId))) {
          fail('GALLERY_TRASH_NOT_RESTORABLE', '回收站图片已被永久清理，无法恢复', { status: 409 });
        }
        await lifecycleFault('after_restore_receipt_blob_verify');
        const nowIso = normalizeClock(clock);
        const nextTrashValue = {
          version: 1,
          updatedAt: nowIso,
          entries: context.lifecycle.trash.entries.filter((item) => item.deletionId !== deletionId)
        };
        const projected = projectGalleryReceipts(rawReceipts, {
          ...context.lifecycle,
          trash: nextTrashValue
        });
        for (const version of entry.versions) {
          const receipt = projected.get(version.imageId);
          if (!receipt
            || receipt.assetKey !== version.assetKey
            || imageGroupIdForReceipt(receipt) !== version.groupId
            || (receipt.outputPurpose ?? 'primary') !== version.purpose
            || receipt.parentImageId !== version.parentImageId) {
            fail('GALLERY_TRASH_IDENTITY_CONFLICT', '回收站版本身份与不可变回执不一致', {
              status: 409
            });
          }
        }
        const plannedPrior = entry.previousCurrentImageId
          ? projected.get(entry.previousCurrentImageId)
          : null;
        const restorePreviousCurrentImageId = plannedPrior
          && !context.index.currentByAsset[plannedPrior.assetKey]
          ? plannedPrior.imageId
          : null;
        const restorePreviousCurrentByGroup = Object.fromEntries(Object.entries(
          entry.previousCurrentByGroup
        ).map(([groupId, imageId]) => [
          groupId,
          context.index.currentByGroup[groupId] ? null : imageId
        ]));
        const restoreHistoryImageIds = entry.versions
          .filter((version) => version.purpose !== 'primary'
            && restorePreviousCurrentByGroup[version.groupId] !== version.imageId)
          .map((version) => version.imageId);
        await beginLifecyclePublication(context.projectRoot, context.paths, {
          operation: 'restore',
          deletionId,
          outputOwnershipByGroup: {},
          restore: {
            previousCurrentImageId: restorePreviousCurrentImageId,
            previousCurrentByGroup: restorePreviousCurrentByGroup,
            restoredHistoryImageIds: restoreHistoryImageIds
          }
        }, { beforeWrite: () => assertRootIdentityUnchanged(context) });
        const trash = await writeTrashState(
          context.projectRoot,
          context.paths,
          nextTrashValue,
          { beforeWrite: () => assertRootIdentityUnchanged(context) }
        );
        context = contextWithLifecycle(context, Object.freeze({ ...context.lifecycle, trash }));
        await lifecycleFault('after_restore_trash_persist');
        const prior = restorePreviousCurrentImageId
          ? projected.get(restorePreviousCurrentImageId)
          : null;
        const currentByAsset = { ...context.index.currentByAsset };
        if (prior && !currentByAsset[prior.assetKey]) currentByAsset[prior.assetKey] = prior.imageId;
        const currentByGroup = { ...context.index.currentByGroup };
        for (const [groupId, imageId] of Object.entries(restorePreviousCurrentByGroup)) {
          const receipt = imageId ? projected.get(imageId) : null;
          if (receipt && imageGroupIdForReceipt(receipt) === groupId && !currentByGroup[groupId]) {
            currentByGroup[groupId] = imageId;
          }
        }
        const restoredHistoryImageIds = new Set(context.index.restoredHistoryImageIds ?? []);
        for (const imageId of restoreHistoryImageIds) restoredHistoryImageIds.add(imageId);
        context = await rebuildAndCache(context, rawReceipts, nowIso, {
          currentState: preserveCurrentState(context.index, nowIso, {
            currentByAsset,
            currentByGroup,
            restoredHistoryImageIds: [...restoredHistoryImageIds]
          })
        });
        await lifecycleFault('after_restore_group_persist');
        const priorGroupId = prior ? imageGroupIdForReceipt(prior) : null;
        if (prior && context.index.currentByAsset[prior.assetKey] === prior.imageId
          && context.index.legacyUnsyncedOutputByGroup?.[priorGroupId] !== prior.imageId) {
          await replaceOutputMirrorFromBlob(
            context,
            prior,
            new Set(),
            context.index.outputByGroup[priorGroupId],
            { deletionId, groupId: priorGroupId }
          );
        }
        await lifecycleFault('after_restore_output_publication');
        await completeLifecyclePublication(
          context.projectRoot,
          context.paths,
          deletionId,
          { beforeWrite: () => assertRootIdentityUnchanged(context) }
        );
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
