import { lstat } from 'node:fs/promises';
import { relative } from 'node:path';

import { installExclusivePublication } from '../../../engine/scripts/lib/exclusive-publication.mjs';
import { fail } from './errors.mjs';
import { syncGalleryDirectory } from './persistence.mjs';
import { assertSafePath } from './path-safety.mjs';
import {
  fileIdentity,
  pngSnapshotsMatch,
  preparedIdentitySurvivesHardLink,
  sameFileIdentity
} from './publication-identity.mjs';

const conflict = (message) => {
  const error = new Error(message);
  error.code = 'GALLERY_DELETE_OUTPUT_CONFLICT';
  return error;
};

export const detachLifecyclePreviousOutput = async ({
  state,
  context,
  output,
  backup,
  captureOwnedPng,
  removeOwnedPng,
  persistState,
  lifecycleFault
}) => {
  if (!state.previous) return state;
  if (state.phase === 'prepared') {
    try {
      await lstat(backup.absolute);
      fail('GALLERY_DELETE_OUTPUT_CONFLICT', '未登记的稳定输出备份命名空间已存在', {
        status: 409
      });
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    await lifecycleFault('before_lifecycle_output_backup_move');
    let source;
    try {
      source = await captureOwnedPng(context, output.relative, state.previous.snapshot);
    } catch (ownershipError) {
      fail('GALLERY_DELETE_OUTPUT_CONFLICT', '稳定输出在备份前失去原事务所有权', {
        status: 409,
        cause: ownershipError
      });
    }
    if (!sameFileIdentity(source.identity, state.previous.identity)) {
      fail('GALLERY_DELETE_OUTPUT_CONFLICT', '稳定输出在备份边界发生变化', { status: 409 });
    }
    try {
      await installExclusivePublication({
      root: context.projectRoot,
      sourcePath: output.absolute,
      targetPath: backup.absolute,
      preparedIdentity: source.identity,
      expected: state.previous.snapshot,
      assertSafePath: (root, path, { targetMayBeMissing }) => assertSafePath(root, path, {
        type: targetMayBeMissing ? null : 'file', mayBeMissing: targetMayBeMissing
      }),
      readSnapshot: async (path) => (
        await captureOwnedPng(
          context, relative(context.projectRoot, path).replaceAll('\\', '/')
        )
      ).snapshot,
      snapshotsMatch: pngSnapshotsMatch,
      fileIdentity,
      sameFileIdentity,
      preparedIdentitySurvivesHardLink,
      unlinkSourceAnchored: async ({ expectedIdentity }) => removeOwnedPng(
        context, output.relative, state.previous.snapshot, expectedIdentity
      ),
      syncDirectory: syncGalleryDirectory,
      conflict,
      publicationMode: process.platform === 'win32' ? 'copy' : 'link',
      faultPayload: (payload) => payload,
      maybeFault: async (stage, payload) => {
        if (stage === 'after_namespace_create_before_identity') {
          state = await persistState({
            ...state, phase: 'backup_installing', backupIdentity: payload.targetIdentity
          });
          await lifecycleFault('after_lifecycle_output_backup_namespace_unjournaled');
        } else if (stage === 'after_link_identity') {
          state = await persistState({
            ...state, phase: 'backup_installed', backupIdentity: payload.targetIdentity
          });
        } else if (stage === 'after_candidate_unlink') {
          state = await persistState({
            ...state, phase: 'detached', backupIdentity: payload.targetIdentity
          });
        }
      }
      });
    } catch (error) {
      if (error?.simulateProcessCrash === true) throw error;
      const backupMissing = await lstat(backup.absolute).then(
        () => false,
        (missingError) => {
          if (missingError?.code === 'ENOENT') return true;
          throw missingError;
        }
      );
      if (backupMissing) {
        try {
          const retainedSource = await captureOwnedPng(
            context, output.relative, state.previous.snapshot
          );
          const sourceOwned = state.publicationMode === 'link'
            ? preparedIdentitySurvivesHardLink(state.previous.identity, retainedSource.identity)
            : sameFileIdentity(state.previous.identity, retainedSource.identity);
          if (sourceOwned) {
            await lifecycleFault('after_lifecycle_output_backup_retract_before_reset');
            state = await persistState({
              ...state, phase: 'prepared', backupIdentity: null
            });
          }
        } catch (resetError) {
          if (resetError?.simulateProcessCrash === true) throw resetError;
          // Preserve the installing phase when exact rollback ownership cannot be proven.
        }
      }
      throw error;
    }
  }
  if (state.phase === 'backup_installing') {
    const backupMissing = await lstat(backup.absolute).then(
      () => false,
      (error) => {
        if (error?.code === 'ENOENT') return true;
        throw error;
      }
    );
    if (backupMissing) {
      const retainedSource = await captureOwnedPng(
        context, output.relative, state.previous.snapshot
      );
      const sourceOwned = state.publicationMode === 'link'
        ? preparedIdentitySurvivesHardLink(state.previous.identity, retainedSource.identity)
        : sameFileIdentity(state.previous.identity, retainedSource.identity);
      if (!sourceOwned) {
        fail('GALLERY_DELETE_OUTPUT_CONFLICT', '备份回撤后的 source 身份发生变化', {
          status: 409
        });
      }
      state = await persistState({ ...state, phase: 'prepared', backupIdentity: null });
      return detachLifecyclePreviousOutput({
        state,
        context,
        output,
        backup,
        captureOwnedPng,
        removeOwnedPng,
        persistState,
        lifecycleFault
      });
    }
    const [retainedBackup, retainedSource] = await Promise.all([
      captureOwnedPng(context, backup.relative, state.previous.snapshot),
      captureOwnedPng(context, output.relative, state.previous.snapshot)
    ]);
    const sourceRetained = state.publicationMode === 'link'
      ? preparedIdentitySurvivesHardLink(state.previous.identity, retainedSource.identity)
      : sameFileIdentity(retainedSource.identity, state.previous.identity);
    if (!sameFileIdentity(retainedBackup.identity, state.backupIdentity) || !sourceRetained) {
      fail('GALLERY_DELETE_OUTPUT_CONFLICT', '备份 namespace 或 source 身份发生变化', {
        status: 409
      });
    }
    state = await persistState({ ...state, phase: 'backup_installed' });
  }
  if (state.phase === 'backup_installed') {
    const retained = await captureOwnedPng(context, backup.relative, state.previous.snapshot);
    if (!sameFileIdentity(retained.identity, state.backupIdentity)) {
      fail('GALLERY_DELETE_OUTPUT_CONFLICT', '稳定输出备份身份发生变化', { status: 409 });
    }
    await removeOwnedPng(
      context, output.relative, state.previous.snapshot, state.previous.identity
    );
    const detached = await captureOwnedPng(context, backup.relative, state.previous.snapshot);
    state = await persistState({
      ...state, phase: 'detached', backupIdentity: detached.identity
    });
  }
  return state;
};
