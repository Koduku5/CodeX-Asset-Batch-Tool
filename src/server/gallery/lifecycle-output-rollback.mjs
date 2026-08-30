import { isGalleryFileMissing } from './file-errors.mjs';
import { updateLifecycleOutputPublication } from './lifecycle-publication.mjs';
import { beginLifecycleRetraction } from './lifecycle-publication-retraction.mjs';

export const rollbackLifecycleOutputPublication = async ({
  context,
  deletionId,
  state: initialState,
  output,
  candidate,
  backup,
  retractionPaths,
  error,
  removeOwnedPng,
  persistState,
  assertRootIdentityUnchanged,
  lifecycleFault
}) => {
  let state = initialState;
  let transitioned = false;
  try {
    if (state.publishedIdentity) {
      transitioned = true;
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
    if (state.phase === 'abandoning') return;
    if (state.previous && state.backupIdentity) {
      transitioned = true;
      state = await beginLifecycleRetraction({
        state,
        kind: 'backup',
        targetPath: backup.relative,
        retractPath: retractionPaths.backup.relative,
        sourcePath: output.relative,
        targetIdentity: state.backupIdentity,
        disposition: 'restore',
        completionPhase: 'prepared',
        context,
        persistState,
        removeOwnedPng,
        assertRootIdentityUnchanged,
        lifecycleFault
      });
    }
    if (state.phase === 'abandoning') return;
    if (!transitioned) return;
    if (state.candidateIdentity) {
      try {
        await removeOwnedPng(
          context,
          candidate.relative,
          state.next.snapshot,
          state.candidateIdentity
        );
      } catch (cleanupError) {
        if (!isGalleryFileMissing(cleanupError)) throw cleanupError;
      }
    }
    await updateLifecycleOutputPublication(
      context.projectRoot,
      context.paths,
      deletionId,
      null,
      { beforeWrite: () => assertRootIdentityUnchanged(context) }
    );
  } catch (rollbackError) {
    if (rollbackError?.simulateProcessCrash === true) throw rollbackError;
    error.rollbackError = rollbackError;
  }
};
