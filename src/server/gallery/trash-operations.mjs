import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';

import { fail } from './errors.mjs';
import { preserveCurrentState, readCurrentState } from './gallery-index.mjs';
import { GALLERY_DELETION_ID_PATTERN } from './identity-contracts.mjs';
import {
  assertTrashRestoreRelationships,
  writeBindingState,
  writeTrashState,
  projectGalleryReceipts
} from './lifecycle-state.mjs';
import {
  beginLifecyclePublication,
  completeLifecyclePublication,
  updateLifecycleRestoreDelivery
} from './lifecycle-publication.mjs';
import { acknowledgeLifecycleOutputPublication } from './lifecycle-output-publication.mjs';
import { cleanupDeletedSources } from './lifecycle-recovery.mjs';
import {
  mergeRestoreDeliveryState,
  planTrashRestoreState
} from './lifecycle-restore-state.mjs';
import { assertSafePath, projectPath } from './path-safety.mjs';
import { trashEntryDto } from './trash-dto.mjs';
import { createTrashDeliveryInspector } from './trash-delivery-state.mjs';
import {
  coveredHistoricalAliasImageIds,
  deletedVersionIdentities,
  deletionClosure,
  permanentDeletionClosure
} from './trash-delete-selection.mjs';
import { publishDeletedAssetOutputs } from './trash-output-publication.mjs';
import { galleryNamespaceKey } from './stable-output-paths.mjs';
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
  const { captureDurableOwnership, classifyDelivery } = createTrashDeliveryInspector({
    captureOwnedPng
  });

  const deleteImages = async ({ projectId, imageId, scope = 'branch' } = {}) => {
    const id = assertProjectId(projectId);
    const selectedImageId = assertImageId(imageId);
    if (!['branch', 'asset'].includes(scope)) fail('INVALID_GALLERY_DELETION', '图库删除范围无效');
    return serializeWithCacheSafety(id, async (prepared) => {
      invalidateChangedRoot(id, prepared);
      let context = await reconcileAndCache(prepared, { allowStored: true });
      return runWithRootCheckpoint(context, async () => {
        const selected = findReceipt(context.index, selectedImageId);
        const selectedImageIds = deletionClosure(context.index, selectedImageId, scope);
        await assertImagesNotReferencedByActiveWork(context, selectedImageIds);
        const rawReceipts = await loadAllRawReceipts(context);
        const coveredAliasImageIds = coveredHistoricalAliasImageIds(
          rawReceipts, selectedImageIds
        );
        const imageIds = Object.freeze([...selectedImageIds, ...coveredAliasImageIds]);
        const durableCurrent = await readCurrentState(context.projectRoot, context.paths);
        const durableOutputIdentities = durableCurrent?.outputIdentityByGroup
          ?? context.index.outputIdentityByGroup ?? {};
        const durableSourceIdentities = durableCurrent?.sourceIdentityByImageId
          ?? context.index.sourceIdentityByImageId ?? {};
        const removedReceipts = selectedImageIds
          .map((candidate) => rawReceipts.get(candidate)).filter(Boolean);
        await lifecycleFault('after_receipt_blob_verify');
        const now = new Date(normalizeClock(clock));
        const purgeAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
        const deletionId = `gallery-delete-${randomUUID().replaceAll('-', '')}`;
        const versionIdentities = await deletedVersionIdentities({
          removedReceipts,
          index: context.index,
          durableSourceIdentities,
          captureSourceOwnership: (receipt, identity) => captureDurableOwnership(
            context, receipt.source.path, receipt.source, identity
          )
        });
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
          const ownership = await captureDurableOwnership(
            context,
            outputPath,
            currentReceipt.source,
            durableOutputIdentities[groupId]
          );
          if (!ownership) continue;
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
            coveredAliasImageIds,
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
        const deliveryState = await publishDeletedAssetOutputs({
          context,
          selected,
          rawReceipts,
          outputByGroup,
          outputOwnershipByGroup,
          deletionId,
          replaceOutputMirrorFromBlob,
          removeOutputMirrorIfOwned
        });
        await lifecycleFault('after_lifecycle_output_result_before_delivery_persist');
        context = await rebuildAndCache(context, rawReceipts, now.toISOString(), {
          currentState: preserveCurrentState(context.index, now.toISOString(), deliveryState)
        });
        await acknowledgeLifecycleOutputPublication({
          context,
          deletionId,
          beforeWrite: () => assertRootIdentityUnchanged(context)
        });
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
          imageIds: selectedImageIds,
          deletedCount: selectedImageIds.length,
          descendantCount: Math.max(0, selectedImageIds.length - 1),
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
        const permanentlyRemovedImageIds = permanentDeletionClosure(rawReceipts, entry.imageIds);
        const permanentlyRemoved = new Set(permanentlyRemovedImageIds);
        const removed = permanentlyRemovedImageIds
          .map((imageId) => rawReceipts.get(imageId)).filter(Boolean);
        const remaining = new Map([...rawReceipts].filter(([imageId]) => (
          !permanentlyRemoved.has(imageId)
        )));
        for (const receipt of removed) {
          const receiptPath = join(context.paths.receipts, `${receipt.imageId}.json`);
          await assertSafePath(context.projectRoot, receiptPath, { type: 'file' }).catch((error) => {
            if (error?.code !== 'GALLERY_PATH_MISSING') throw error;
          });
          await rm(receiptPath, { force: true });
        }
        const remainingSources = new Set([...remaining.values()].map((receipt) => (
          galleryNamespaceKey(receipt.source.path)
        )));
        const remainingBlobs = new Set([...remaining.values()].map((receipt) => receipt.blobPath));
        for (const receipt of removed) {
          const version = entry.versions.find((item) => item.imageId === receipt.imageId);
          if (!remainingSources.has(galleryNamespaceKey(receipt.source.path))
            && version?.sourceIdentity) {
            try {
              await removeOwnedPng(
                context, receipt.source.path, receipt.source, version.sourceIdentity
              );
            } catch (error) {
              if (![
                'ENOENT', 'GALLERY_IMAGE_NOT_FOUND', 'GALLERY_PATH_MISSING',
                'GALLERY_IMAGE_CHANGED', 'INVALID_GALLERY_IMAGE'
              ].includes(error?.code)) throw error;
            }
          }
          if (remainingBlobs.has(receipt.blobPath)) continue;
          try {
            await readVerifiedPng(context.projectRoot, receipt.blobPath, {
              expected: receipt.source
            });
            await rm(projectPath(context.projectRoot, receipt.blobPath).absolute, { force: true });
          } catch (error) {
            if (!['GALLERY_IMAGE_NOT_FOUND', 'GALLERY_PATH_MISSING'].includes(error?.code)) throw error;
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
        if (entry.versions.length !== entry.imageIds.length - entry.coveredAliasImageIds.length) {
          fail('GALLERY_TRASH_NOT_RESTORABLE', '旧版回收记录缺少逐版本身份，无法安全恢复', {
            status: 409
          });
        }
        const rawReceipts = await loadAllRawReceipts(context);
        if (entry.versions.some((version) => !rawReceipts.has(version.imageId))) {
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
        assertTrashRestoreRelationships({
          entry, receipts: projected, groupIdForReceipt: imageGroupIdForReceipt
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
        const restoreState = await planTrashRestoreState({
          entry,
          receipts: projected,
          currentIndex: context.index,
          classifyDelivery,
          context
        });
        const {
          previousCurrentImageId: restorePreviousCurrentImageId,
          previousCurrentByGroup: restorePreviousCurrentByGroup,
          outputByGroup: restoreOutputByGroup,
          restoredHistoryImageIds: restoreHistoryImageIds,
          outputIdentityByGroup: restoreOutputIdentityByGroup,
          unownedOutputByGroup: restoreUnownedOutputByGroup,
          missingOutputByGroup: restoreMissingOutputByGroup,
          unownedSourceImageIds: restoreUnownedSourceImageIds,
          approvedImageIds: restoreApprovedImageIds
        } = restoreState;
        await beginLifecyclePublication(context.projectRoot, context.paths, {
          operation: 'restore',
          deletionId,
          outputOwnershipByGroup: {},
          restore: {
            previousCurrentImageId: restorePreviousCurrentImageId,
            previousCurrentByGroup: restorePreviousCurrentByGroup,
            outputByGroup: restoreOutputByGroup,
            restoredHistoryImageIds: restoreHistoryImageIds,
            outputIdentityByGroup: restoreOutputIdentityByGroup,
            unownedOutputByGroup: restoreUnownedOutputByGroup,
            missingOutputByGroup: restoreMissingOutputByGroup,
            unownedSourceImageIds: restoreUnownedSourceImageIds,
            approvedImageIds: restoreApprovedImageIds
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
        const approvedImageIds = new Set(context.index.approvedImageIds ?? []);
        for (const imageId of restoreApprovedImageIds) approvedImageIds.add(imageId);
        const restoreIndex = { ...context.index, approvedImageIds: [...approvedImageIds] };
        context = await rebuildAndCache(context, rawReceipts, nowIso, {
          currentState: preserveCurrentState(restoreIndex, nowIso, {
            currentByAsset,
            currentByGroup,
            outputByGroup: { ...context.index.outputByGroup, ...restoreOutputByGroup },
            restoredHistoryImageIds: [...restoredHistoryImageIds],
            ...mergeRestoreDeliveryState({
              currentState: context.index,
              outputIdentityByGroup: restoreOutputIdentityByGroup,
              unownedOutputByGroup: restoreUnownedOutputByGroup,
              missingOutputByGroup: restoreMissingOutputByGroup
            }),
            sourceIdentityByImageId: Object.fromEntries(Object.entries(
              context.index.sourceIdentityByImageId ?? {}
            ).filter(([imageId]) => !entry.imageIds.includes(imageId))),
            unownedSourceImageIds: restoreUnownedSourceImageIds
          })
        });
        await lifecycleFault('after_restore_group_persist');
        const priorGroupId = prior ? imageGroupIdForReceipt(prior) : null;
        if (prior && context.index.currentByAsset[prior.assetKey] === prior.imageId
          && !restoreOutputIdentityByGroup[priorGroupId]
          && !restoreUnownedOutputByGroup[priorGroupId]) {
          const publication = await replaceOutputMirrorFromBlob(
            context,
            prior,
            new Set(),
            context.index.outputByGroup[priorGroupId],
            { deletionId, groupId: priorGroupId }
          );
          if (publication.disposition === 'published') {
            restoreOutputIdentityByGroup[priorGroupId] = publication.identity;
            delete restoreMissingOutputByGroup[priorGroupId];
          } else if (publication.disposition === 'unowned') {
            restoreUnownedOutputByGroup[priorGroupId] = prior.imageId;
            delete restoreMissingOutputByGroup[priorGroupId];
          } else if (publication.disposition === 'missing') {
            restoreMissingOutputByGroup[priorGroupId] = prior.imageId;
          }
          await lifecycleFault('after_lifecycle_output_result_before_delivery_persist');
          await updateLifecycleRestoreDelivery(
            context.projectRoot,
            context.paths,
            deletionId,
            {
              outputIdentityByGroup: restoreOutputIdentityByGroup,
              unownedOutputByGroup: restoreUnownedOutputByGroup,
              missingOutputByGroup: restoreMissingOutputByGroup
            },
            { beforeWrite: () => assertRootIdentityUnchanged(context) }
          );
        }
        context = await rebuildAndCache(context, rawReceipts, nowIso, {
          currentState: preserveCurrentState(context.index, nowIso, {
            ...mergeRestoreDeliveryState({
              currentState: context.index,
              outputIdentityByGroup: restoreOutputIdentityByGroup,
              unownedOutputByGroup: restoreUnownedOutputByGroup,
              missingOutputByGroup: restoreMissingOutputByGroup
            }),
            sourceIdentityByImageId: context.index.sourceIdentityByImageId ?? {},
            unownedSourceImageIds: context.index.unownedSourceImageIds ?? []
          })
        });
        await acknowledgeLifecycleOutputPublication({
          context,
          deletionId,
          beforeWrite: () => assertRootIdentityUnchanged(context)
        });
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
          restoredImageIds: entry.versions.map((version) => version.imageId),
          restoredCount: entry.versions.length
        });
      });
    }, { invalidateOnError: true });
  };

  const readTrashImage = async ({ projectId, deletionId, imageId } = {}) => {
    const selectedImageId = assertImageId(imageId);
    return withCachedIndex(projectId, async (context) => {
      const entry = context.lifecycle.trash.entries.find((item) => item.deletionId === deletionId);
      if (!entry || !entry.versions.some((version) => version.imageId === selectedImageId)) {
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
