import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { dirname } from 'node:path';

import { fail } from './errors.mjs';
import { detachLifecyclePreviousOutput } from './lifecycle-backup-publication.mjs';
import { createLifecycleCandidateWriter } from './lifecycle-candidate-writer.mjs';
import { isGalleryFileMissing } from './file-errors.mjs';
import { advanceLifecycleOutputInstallation } from './lifecycle-output-installation.mjs';
import {
  readLifecyclePublication,
  updateLifecycleOutputPublication
} from './lifecycle-publication.mjs';
import { rollbackLifecycleOutputPublication } from './lifecycle-output-rollback.mjs';
import {
  abandonLifecycleOutputPublication,
  replayLifecycleRetraction
} from './lifecycle-publication-retraction.mjs';
import { retireUnavailableLifecycleOutput } from './lifecycle-unavailable-output.mjs';
import {
  initialLifecyclePublicationPaths,
  lifecycleRetractionPaths,
  resetLifecycleCandidatePath
} from './lifecycle-publication-paths.mjs';
import { ensureSafeDirectory, projectPath } from './path-safety.mjs';
import {
  fileIdentity,
  pngSnapshotsMatch,
  sameFileIdentity
} from './publication-identity.mjs';

export const acknowledgeLifecycleOutputPublication = async ({
  context,
  deletionId,
  beforeWrite
}) => {
  const journal = await readLifecyclePublication(context.projectRoot, context.paths);
  if (!journal || journal.deletionId !== deletionId) {
    fail('GALLERY_LIFECYCLE_RECOVERY_REQUIRED', '稳定输出缺少待确认的 lifecycle publication', {
      status: 409
    });
  }
  if (journal.output === null) return;
  if (journal.output.phase !== 'cleaned') {
    fail('GALLERY_LIFECYCLE_RECOVERY_REQUIRED', '稳定输出 publication 尚未完成，无法确认', {
      status: 409
    });
  }
  await updateLifecycleOutputPublication(
    context.projectRoot,
    context.paths,
    deletionId,
    null,
    { beforeWrite }
  );
};

export const createLifecycleOutputPublication = ({
  assertRootIdentityUnchanged,
  captureOwnedPng,
  removeOwnedPng,
  lifecycleFault = async () => {}
}) => {
  const settleUnavailableOutput = async (context, output, replaceableSnapshots) => {
    for (const owner of replaceableSnapshots) {
      if (!owner?.snapshot || !owner?.identity) continue;
      try {
        if (await removeOwnedPng(
          context,
          output.relative,
          owner.snapshot,
          owner.identity
        )) break;
      } catch (error) {
        if (![
          'ENOENT', 'GALLERY_IMAGE_NOT_FOUND', 'GALLERY_PATH_MISSING',
          'GALLERY_IMAGE_CHANGED', 'INVALID_GALLERY_IMAGE'
        ].includes(error?.code)) throw error;
      }
    }
    try {
      await lstat(output.absolute);
      return Object.freeze({ disposition: 'unowned', identity: null });
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      return Object.freeze({ disposition: 'missing', identity: null });
    }
  };

  const replaceOutputMirrorFromBlob = async (
    context,
    receipt,
    replaceableSnapshots,
    targetRelativePath = receipt.source.path,
    { deletionId, groupId } = {}
  ) => {
    const output = projectPath(context.projectRoot, targetRelativePath);
    const blob = projectPath(context.projectRoot, receipt.blobPath);
    let journal = await readLifecyclePublication(context.projectRoot, context.paths);
    if (!journal || journal.deletionId !== deletionId || !groupId) {
      fail('GALLERY_LIFECYCLE_RECOVERY_REQUIRED', '稳定输出缺少 lifecycle publication 所有权', {
        status: 409
      });
    }
    let blobUnavailable = receipt.integrityStatus && receipt.integrityStatus !== 'available';
    try {
      if (!blobUnavailable) await captureOwnedPng(context, blob.relative, receipt.source);
    } catch (error) {
      if (![
        'ENOENT', 'GALLERY_IMAGE_NOT_FOUND', 'GALLERY_PATH_MISSING',
        'GALLERY_IMAGE_CHANGED', 'INVALID_GALLERY_IMAGE'
      ].includes(error?.code)) throw error;
      blobUnavailable = true;
    }
    if (blobUnavailable && journal.output) {
      journal = await retireUnavailableLifecycleOutput({
        context,
        journal,
        deletionId,
        groupId,
        receipt,
        output,
        removeOwnedPng,
        assertRootIdentityUnchanged,
        lifecycleFault
      });
    }
    if (blobUnavailable) {
      return settleUnavailableOutput(context, output, replaceableSnapshots);
    }
    await ensureSafeDirectory(context.projectRoot, dirname(output.absolute), {
      beforeCreate: () => assertRootIdentityUnchanged(context)
    });
    if (!journal.output) {
      let previous = null;
      try {
        const existing = await captureOwnedPng(context, output.relative);
        const owner = [...replaceableSnapshots].find((candidate) => (
          candidate?.snapshot?.sha256 === existing.snapshot.sha256
          && candidate.snapshot.size === existing.snapshot.size
          && sameFileIdentity(candidate.identity, existing.identity)
        ));
        if (pngSnapshotsMatch(existing.snapshot, receipt.source)) {
          return owner
            ? Object.freeze({ disposition: 'published', identity: existing.identity })
            : Object.freeze({ disposition: 'unowned', identity: null });
        }
        if (!owner) {
          return Object.freeze({ disposition: 'unowned', identity: null });
        }
        previous = existing;
      } catch (error) {
        if (['GALLERY_IMAGE_CHANGED', 'INVALID_GALLERY_IMAGE'].includes(error?.code)) {
          return Object.freeze({ disposition: 'unowned', identity: null });
        }
        if (!['ENOENT', 'GALLERY_IMAGE_NOT_FOUND', 'GALLERY_PATH_MISSING'].includes(error?.code)) {
          throw error;
        }
      }
      const reservationToken = randomUUID().replaceAll('-', '');
      const staged = initialLifecyclePublicationPaths({
        context, output, deletionId, groupId, reservationToken
      });
      const candidate = staged.candidate;
      const backup = staged.backup;
      try {
        await lstat(backup.absolute);
        fail('GALLERY_LIFECYCLE_RECOVERY_REQUIRED', '稳定输出 lifecycle 备份路径已被占用', {
          status: 409
        });
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
      journal = await updateLifecycleOutputPublication(
        context.projectRoot,
        context.paths,
        deletionId,
        {
          kind: 'replace',
          publicationMode: process.platform === 'win32' ? 'move' : 'link',
          phase: 'preparing',
          groupId,
          targetPath: output.relative,
          candidatePath: staged.candidate.relative,
          backupPath: staged.backup.relative,
          candidateIdentity: null,
          candidateReservationToken: reservationToken,
          previous,
          next: {
            imageId: receipt.imageId,
            blobPath: receipt.blobPath,
            snapshot: receipt.source
          },
          backupIdentity: null,
          publishedIdentity: null,
          retraction: null
        },
        { beforeWrite: () => assertRootIdentityUnchanged(context) }
      );
    }
    if (journal.ownedRemoval) {
      await removeOwnedPng(
        context,
        journal.ownedRemoval.targetPath,
        journal.ownedRemoval.expectedSnapshot,
        journal.ownedRemoval.expectedIdentity
      );
      journal = await readLifecyclePublication(context.projectRoot, context.paths);
    }
    let state = journal.output;
    if (state.groupId !== groupId
      || state.targetPath !== output.relative
      || state.next.imageId !== receipt.imageId
      || state.next.blobPath !== receipt.blobPath
      || !pngSnapshotsMatch(state.next.snapshot, receipt.source)) {
      fail('GALLERY_LIFECYCLE_RECOVERY_REQUIRED', '稳定输出 lifecycle publication 目标冲突', {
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
    const captureOptionalPng = async (relativePath, expected) => {
      try {
        return await captureOwnedPng(context, relativePath, expected);
      } catch (error) {
        if (isGalleryFileMissing(error)) return null;
        throw error;
      }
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
    if (state.phase === 'abandoning') {
      const retryAfterExternalBackup = state.previous !== null && state.backupIdentity === null;
      await abandonLifecycleOutputPublication({
        state,
        context,
        paths: context.paths,
        deletionId,
        candidate,
        backup,
        removeOwnedPng,
        assertRootIdentityUnchanged
      });
      if (retryAfterExternalBackup) {
        return replaceOutputMirrorFromBlob(
          context,
          receipt,
          replaceableSnapshots,
          targetRelativePath,
          { deletionId, groupId }
        );
      }
      return Object.freeze({ disposition: 'unowned', identity: null });
    }
    const { reserveCandidate, finishCandidateWrite } = createLifecycleCandidateWriter({
      context,
      candidate,
      blobAbsolute: blob.absolute,
      getState: () => state,
      persistState,
      captureOwnedPng,
      lifecycleFault
    });
    const resetDetachedCandidate = async () => {
      const resetToken = randomUUID().replaceAll('-', '');
      const resetCandidate = resetLifecycleCandidatePath({
        context, output, deletionId, reservationToken: resetToken
      });
      await persistState({
        ...state,
        phase: 'resetting',
        candidatePath: resetCandidate.relative,
        candidateIdentity: null,
        candidateReservationToken: resetToken,
        publishedIdentity: null
      });
    };
    const rotatePreparingCandidate = async () => {
      const resetToken = randomUUID().replaceAll('-', '');
      const resetCandidate = resetLifecycleCandidatePath({
        context, output, deletionId, reservationToken: resetToken
      });
      await persistState({
        ...state,
        phase: 'preparing',
        candidatePath: resetCandidate.relative,
        candidateIdentity: null,
        candidateReservationToken: resetToken,
        publishedIdentity: null
      });
    };
    const replay = () => replaceOutputMirrorFromBlob(
      context,
      receipt,
      replaceableSnapshots,
      targetRelativePath,
      { deletionId, groupId }
    );
    try {
      if (state.phase === 'preparing') {
        const reserved = await reserveCandidate('writing');
        if (!reserved) {
          await rotatePreparingCandidate();
          return replay();
        }
      }
      if (state.phase === 'resetting') {
        const reserved = await reserveCandidate('rewriting');
        if (!reserved) {
          await resetDetachedCandidate();
          return replay();
        }
      }
      if (state.phase === 'writing') {
        const written = await finishCandidateWrite('prepared');
        if (!written) {
          await rotatePreparingCandidate();
          return replay();
        }
      }
      if (state.phase === 'rewriting') {
        const written = await finishCandidateWrite('detached');
        if (!written) {
          await resetDetachedCandidate();
          return replay();
        }
      }
      if (['prepared', 'backup_installing', 'backup_installed'].includes(state.phase)) {
        if (state.previous) {
          state = await detachLifecyclePreviousOutput({
            state,
            context,
            output,
            backup,
            captureOwnedPng,
            removeOwnedPng,
            persistState,
            lifecycleFault,
            retractPath: retractionPaths.backup.relative,
            assertRootIdentityUnchanged
          });
        } else if (state.phase === 'prepared') {
          try {
            await lstat(output.absolute);
            await persistState({ ...state, phase: 'abandoning', publishedIdentity: null });
            return replay();
          } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
          }
          await persistState({ ...state, phase: 'detached', backupIdentity: null });
        }
        if (state.phase === 'detached') await lifecycleFault('after_lifecycle_output_detach');
      }
      if (state.phase === 'abandoning') return replay();
      const installation = await advanceLifecycleOutputInstallation({
        state,
        context,
        output,
        candidate,
        retractionPaths,
        persistState,
        resetDetachedCandidate,
        captureOwnedPng,
        captureOptionalPng,
        removeOwnedPng,
        fileIdentity,
        pngSnapshotsMatch,
        assertRootIdentityUnchanged,
        lifecycleFault
      });
      state = installation.state;
      if (installation.shouldReplay) return replay();
      if (state.phase === 'published') {
        let published;
        try {
          published = await captureOptionalPng(output.relative, state.next.snapshot);
        } catch (error) {
          if (!['GALLERY_IMAGE_CHANGED', 'INVALID_GALLERY_IMAGE'].includes(error?.code)) throw error;
          await persistState({ ...state, phase: 'abandoning', publishedIdentity: null });
          return replay();
        }
        if (!published) {
          await resetDetachedCandidate();
          return replay();
        }
        if (!sameFileIdentity(published.identity, state.publishedIdentity)) {
          await persistState({ ...state, phase: 'abandoning', publishedIdentity: null });
          return replay();
        }
        if (state.previous && state.backupIdentity) {
          try {
            await removeOwnedPng(
              context,
              backup.relative,
              state.previous.snapshot,
              state.backupIdentity
            );
          } catch (error) {
            if (!['ENOENT', 'GALLERY_IMAGE_NOT_FOUND', 'GALLERY_PATH_MISSING'].includes(error?.code)) {
              throw error;
            }
          }
        }
        await persistState({ ...state, phase: 'cleaned' });
        await lifecycleFault('after_lifecycle_output_backup_cleanup');
      }
      if (state.phase === 'cleaned') {
        let published;
        try {
          published = await captureOwnedPng(context, output.relative, state.next.snapshot);
        } catch (error) {
          if (![
            'ENOENT', 'GALLERY_IMAGE_NOT_FOUND', 'GALLERY_PATH_MISSING',
            'GALLERY_IMAGE_CHANGED', 'INVALID_GALLERY_IMAGE'
          ].includes(error?.code)) throw error;
        }
        const disposition = published
          && sameFileIdentity(published.identity, state.publishedIdentity)
          ? 'published'
          : published ? 'unowned' : 'missing';
        const identity = disposition === 'published' ? state.publishedIdentity : null;
        if (disposition !== 'published') {
          return Object.freeze({ disposition, identity: null });
        }
        return Object.freeze({
          disposition: 'published',
          identity: Object.freeze({ ...identity })
        });
      }
    } catch (error) {
      if (error?.simulateProcessCrash === true) throw error;
      // Once the prior output has been retired, the durable publication is the
      // only recoverable state. Leave it and its journal entry for replay.
      if (state.phase === 'cleaned') throw error;
      await rollbackLifecycleOutputPublication({
        context,
        deletionId,
        state,
        output,
        candidate,
        backup,
        retractionPaths,
        error,
        removeOwnedPng,
        persistState,
        assertRootIdentityUnchanged,
        lifecycleFault
      });
      throw error;
    }
  };

  return replaceOutputMirrorFromBlob;
};
