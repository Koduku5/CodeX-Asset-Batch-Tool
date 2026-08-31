import { fail } from './errors.mjs';
import { isGalleryFileMissing } from './file-errors.mjs';
import {
  readLifecyclePublication,
  updateLifecycleOutputPublication
} from './lifecycle-publication.mjs';
import {
  beginLifecycleRetraction,
  replayLifecycleRetraction
} from './lifecycle-publication-retraction.mjs';
import { lifecycleRetractionPaths } from './lifecycle-publication-paths.mjs';
import { projectPath } from './path-safety.mjs';
import { pngSnapshotsMatch } from './publication-identity.mjs';

export const retireUnavailableLifecycleOutput = async ({
  context,
  journal: initialJournal,
  deletionId,
  groupId,
  receipt,
  output,
  removeOwnedPng,
  assertRootIdentityUnchanged,
  lifecycleFault
}) => {
  let journal = initialJournal;
  let state = journal.output;
  if (state.groupId !== groupId
    || state.targetPath !== output.relative
    || state.next.imageId !== receipt.imageId
    || state.next.blobPath !== receipt.blobPath
    || !pngSnapshotsMatch(state.next.snapshot, receipt.source)) {
    fail('GALLERY_LIFECYCLE_RECOVERY_REQUIRED', '不可用输出与 lifecycle publication 不一致', {
      status: 409
    });
  }
  const candidate = projectPath(context.projectRoot, state.candidatePath);
  const backup = projectPath(context.projectRoot, state.backupPath);
  const retractionPaths = lifecycleRetractionPaths({
    context, output, deletionId, groupId
  });
  const persistState = async (nextState) => {
    journal = await updateLifecycleOutputPublication(
      context.projectRoot,
      context.paths,
      deletionId,
      nextState,
      { beforeWrite: () => assertRootIdentityUnchanged(context) }
    );
    state = journal.output;
    return state;
  };
  if (state.retraction) {
    state = await replayLifecycleRetraction({
      state,
      context,
      persistState,
      removeOwnedPng,
      assertRootIdentityUnchanged,
      lifecycleFault
    });
  }
  if (state.publishedIdentity) {
    state = await beginLifecycleRetraction({
      state,
      kind: 'output',
      targetPath: output.relative,
      retractPath: retractionPaths.output.relative,
      sourcePath: candidate.relative,
      targetIdentity: state.publishedIdentity,
      disposition: 'delete',
      completionPhase: 'detached',
      context,
      persistState,
      removeOwnedPng,
      assertRootIdentityUnchanged,
      lifecycleFault
    });
  }
  if (state.previous && state.backupIdentity) {
    state = await beginLifecycleRetraction({
      state,
      kind: 'backup',
      targetPath: backup.relative,
      retractPath: retractionPaths.backup.relative,
      sourcePath: output.relative,
      targetIdentity: state.backupIdentity,
      disposition: 'delete',
      completionPhase: 'abandoning',
      context,
      persistState,
      removeOwnedPng,
      assertRootIdentityUnchanged,
      lifecycleFault
    });
  }
  if (state.candidateIdentity) {
    try {
      await removeOwnedPng(
        context,
        candidate.relative,
        state.next.snapshot,
        state.candidateIdentity
      );
    } catch (error) {
      if (!isGalleryFileMissing(error)) throw error;
    }
  }
  await updateLifecycleOutputPublication(
    context.projectRoot,
    context.paths,
    deletionId,
    null,
    { beforeWrite: () => assertRootIdentityUnchanged(context) }
  );
  return readLifecyclePublication(context.projectRoot, context.paths);
};
