import { link, lstat, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';

import { updateLifecycleOutputPublication } from './lifecycle-publication.mjs';
import { isGalleryFileMissing } from './file-errors.mjs';
import { syncGalleryDirectory } from './persistence.mjs';
import { sameFileAcrossRename, sameFileIdentity } from './publication-identity.mjs';

export const rollbackLifecycleOutputPublication = async ({
  context,
  deletionId,
  state,
  output,
  candidate,
  backup,
  error,
  captureOwnedPng,
  removeOwnedPng,
  assertRootIdentityUnchanged
}) => {
  let rollbackComplete = false;
  let backupOwned = state.previous === null;
  if (state.previous && state.backupIdentity) {
    try {
      const retained = await captureOwnedPng(context, backup.relative, state.previous.snapshot);
      backupOwned = sameFileIdentity(retained.identity, state.backupIdentity);
    } catch (ownershipError) {
      if (!isGalleryFileMissing(ownershipError)) error.rollbackError = ownershipError;
    }
  }
  if (backupOwned && state.publishedIdentity) {
    try {
      await removeOwnedPng(context, output.relative, state.next.snapshot, state.publishedIdentity);
    } catch (ownershipError) {
      if (!isGalleryFileMissing(ownershipError)) error.rollbackError = ownershipError;
    }
  }
  try {
    const targetMissing = await lstat(output.absolute).then(() => false, (candidateError) => {
      if (candidateError?.code === 'ENOENT') return true;
      throw candidateError;
    });
    if (targetMissing && state.previous && state.backupIdentity && backupOwned) {
      await link(backup.absolute, output.absolute);
      await syncGalleryDirectory(dirname(output.absolute));
      const restored = await captureOwnedPng(context, output.relative, state.previous.snapshot);
      if (!sameFileAcrossRename(state.backupIdentity, restored.identity)) {
        const ownershipError = new Error('恢复输出不再属于当前 lifecycle publication');
        ownershipError.code = 'GALLERY_DELETE_OUTPUT_CONFLICT';
        error.rollbackError = ownershipError;
      } else {
        await unlink(backup.absolute);
        await syncGalleryDirectory(dirname(backup.absolute));
        rollbackComplete = true;
      }
    } else if (targetMissing && state.previous === null) {
      rollbackComplete = true;
    }
  } catch (rollbackError) {
    error.rollbackError = rollbackError;
  }
  if (rollbackComplete) {
    try {
      await removeOwnedPng(
        context,
        candidate.relative,
        state.next.snapshot,
        state.candidateIdentity
      );
    } catch (cleanupError) {
      if (!isGalleryFileMissing(cleanupError)) {
        error.rollbackError = cleanupError;
        rollbackComplete = false;
      }
    }
  }
  if (rollbackComplete) {
    await updateLifecycleOutputPublication(
      context.projectRoot,
      context.paths,
      deletionId,
      null,
      { beforeWrite: () => assertRootIdentityUnchanged(context) }
    );
  }
};
