import { randomUUID } from 'node:crypto';
import { lstat, open } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';

import { fail } from './errors.mjs';
import { createLifecycleCandidateWriter } from './lifecycle-candidate-writer.mjs';
import { isGalleryFileMissing } from './file-errors.mjs';
import { installExclusivePublication } from '../../../engine/scripts/lib/exclusive-publication.mjs';
import {
  readLifecyclePublication,
  updateLifecycleOutputPublication
} from './lifecycle-publication.mjs';
import { rollbackLifecycleOutputPublication } from './lifecycle-output-rollback.mjs';
import { syncGalleryDirectory } from './persistence.mjs';
import { assertSafePath, ensureSafeDirectory, projectPath } from './path-safety.mjs';
import {
  fileIdentity,
  pngSnapshotsMatch,
  preparedIdentitySurvivesHardLink,
  sameFileIdentity
} from './publication-identity.mjs';

export const createLifecycleOutputPublication = ({
  assertRootIdentityUnchanged,
  captureOwnedPng,
  removeOwnedPng,
  lifecycleFault = async () => {}
}) => {
  const replaceOutputMirrorFromBlob = async (
    context,
    receipt,
    replaceableSnapshots,
    targetRelativePath = receipt.source.path,
    { deletionId, groupId } = {}
  ) => {
    const output = projectPath(context.projectRoot, targetRelativePath);
    const blob = projectPath(context.projectRoot, receipt.blobPath);
    await assertSafePath(context.projectRoot, blob.absolute, { type: 'file' });
    let journal = await readLifecyclePublication(context.projectRoot, context.paths);
    if (!journal || journal.deletionId !== deletionId || !groupId) {
      fail('GALLERY_LIFECYCLE_RECOVERY_REQUIRED', '稳定输出缺少 lifecycle publication 所有权', {
        status: 409
      });
    }
    await ensureSafeDirectory(context.projectRoot, dirname(output.absolute), {
      beforeCreate: () => assertRootIdentityUnchanged(context)
    });
    if (!journal.output) {
      let previous = null;
      try {
        const existing = await captureOwnedPng(context, output.relative);
        if (pngSnapshotsMatch(existing.snapshot, receipt.source)) return;
        const owner = [...replaceableSnapshots].find((candidate) => (
          candidate?.snapshot?.sha256 === existing.snapshot.sha256
          && candidate.snapshot.size === existing.snapshot.size
          && sameFileIdentity(candidate.identity, existing.identity)
        ));
        if (!owner) {
          fail('GALLERY_DELETE_OUTPUT_CONFLICT', '正式输出已被其他内容占用，系统未覆盖图片', {
            status: 409
          });
        }
        previous = existing;
      } catch (error) {
        if (!['ENOENT', 'GALLERY_IMAGE_NOT_FOUND', 'GALLERY_PATH_MISSING'].includes(error?.code)) {
          throw error;
        }
      }
      const token = `${deletionId}.${groupId.slice(4, 20)}`;
      const reservationToken = randomUUID().replaceAll('-', '');
      const candidatePath = relative(
        context.projectRoot,
        join(dirname(output.absolute), `.${token}.${reservationToken}.gallery-lifecycle.tmp`)
      ).replaceAll('\\', '/');
      const backupPath = relative(
        context.projectRoot,
        join(dirname(output.absolute), `.${token}.gallery-lifecycle.previous`)
      ).replaceAll('\\', '/');
      const candidate = projectPath(context.projectRoot, candidatePath);
      const backup = projectPath(context.projectRoot, backupPath);
      for (const staged of [candidate, backup]) {
        try {
          await lstat(staged.absolute);
          fail('GALLERY_LIFECYCLE_RECOVERY_REQUIRED', '稳定输出 lifecycle 暂存路径已被占用', {
            status: 409
          });
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error;
        }
      }
      let candidateHandle;
      try {
        candidateHandle = await open(candidate.absolute, 'wx');
        const candidateIdentity = fileIdentity(await candidateHandle.stat());
        await syncGalleryDirectory(dirname(candidate.absolute));
        await lifecycleFault('after_lifecycle_output_candidate_reserve_unjournaled');
        journal = await updateLifecycleOutputPublication(
          context.projectRoot,
          context.paths,
          deletionId,
          {
          kind: 'replace',
          publicationMode: process.platform === 'win32' ? 'copy' : 'link',
          phase: 'writing',
          groupId,
          targetPath: output.relative,
          candidatePath: candidate.relative,
          backupPath: backup.relative,
          candidateIdentity,
          previous,
          next: {
            imageId: receipt.imageId,
            blobPath: receipt.blobPath,
            snapshot: receipt.source
          },
          backupIdentity: null,
          publishedIdentity: null
          },
          { beforeWrite: () => assertRootIdentityUnchanged(context) }
        );
      } finally {
        await candidateHandle?.close().catch(() => {});
      }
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
    const persistState = async (nextState) => {
      journal = await updateLifecycleOutputPublication(
        context.projectRoot,
        context.paths,
        deletionId,
        nextState,
        { beforeWrite: () => assertRootIdentityUnchanged(context) }
      );
      state = journal.output;
    };
    const captureOptionalPng = async (relativePath, expected) => {
      try {
        return await captureOwnedPng(context, relativePath, expected);
      } catch (error) {
        if (isGalleryFileMissing(error)) return null;
        throw error;
      }
    };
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
      const resetPath = relative(
        context.projectRoot,
        join(dirname(output.absolute), `.${deletionId}.${resetToken}.gallery-lifecycle.tmp`)
      ).replaceAll('\\', '/');
      await persistState({
        ...state,
        phase: 'resetting',
        candidatePath: resetPath,
        candidateIdentity: null,
        candidateReservationToken: resetToken,
        publishedIdentity: null
      });
    };
    try {
      if (state.phase === 'preparing') {
        await reserveCandidate('writing');
      }
      if (state.phase === 'resetting') {
        await reserveCandidate('rewriting');
      }
      if (state.phase === 'writing') {
        await finishCandidateWrite('prepared');
      }
      if (state.phase === 'rewriting') {
        await finishCandidateWrite('detached');
      }
      if (state.phase === 'prepared') {
        let detachedIdentity = null;
        if (state.previous) {
          try {
            await lstat(backup.absolute);
          } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
            await lifecycleFault('before_lifecycle_output_backup_move');
            let ownedOutput;
            try {
              ownedOutput = await captureOwnedPng(
                context, output.relative, state.previous.snapshot
              );
            } catch (ownershipError) {
              fail('GALLERY_DELETE_OUTPUT_CONFLICT', '稳定输出在备份前失去原事务所有权', {
                status: 409,
                cause: ownershipError
              });
            }
            if (!sameFileIdentity(ownedOutput.identity, state.previous.identity)) {
              fail('GALLERY_DELETE_OUTPUT_CONFLICT', '稳定输出在备份前失去原事务所有权', {
                status: 409
              });
            }
            await installExclusivePublication({
              root: context.projectRoot,
              sourcePath: output.absolute,
              targetPath: backup.absolute,
              preparedIdentity: ownedOutput.identity,
              expected: state.previous.snapshot,
              assertSafePath: (root, path, { targetMayBeMissing }) => assertSafePath(
                root, path, {
                  type: targetMayBeMissing ? null : 'file', mayBeMissing: targetMayBeMissing
                }
              ),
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
              conflict: (message) => {
                const conflictError = new Error(message);
                conflictError.code = 'GALLERY_DELETE_OUTPUT_CONFLICT';
                return conflictError;
              },
              publicationMode: process.platform === 'win32' ? 'copy' : 'link'
            });
          }
          const detached = await captureOwnedPng(context, backup.relative, state.previous.snapshot);
          detachedIdentity = detached.identity;
        } else {
          try {
            await lstat(output.absolute);
            fail('GALLERY_DELETE_OUTPUT_CONFLICT', '原本缺失的正式输出已被其他写入者占用', {
              status: 409
            });
          } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
          }
        }
        await persistState({ ...state, phase: 'detached', backupIdentity: detachedIdentity });
        await lifecycleFault('after_lifecycle_output_detach');
      }
      if (state.phase === 'detached') {
        const prepared = await captureOwnedPng(context, candidate.relative, state.next.snapshot);
        if (!sameFileIdentity(prepared.identity, state.candidateIdentity)
          && !preparedIdentitySurvivesHardLink(state.candidateIdentity, prepared.identity)) {
          fail('GALLERY_DELETE_OUTPUT_CONFLICT', '输出候选不再属于当前 lifecycle publication', {
            status: 409
          });
        }
        const unjournaledTarget = await captureOptionalPng(output.relative, state.next.snapshot);
        if (unjournaledTarget) {
          if (state.publicationMode !== 'link'
            || !preparedIdentitySurvivesHardLink(prepared.identity, unjournaledTarget.identity)) {
            fail('GALLERY_DELETE_OUTPUT_CONFLICT', '未登记输出不属于当前 lifecycle 候选', {
              status: 409
            });
          }
          await persistState({
            ...state,
            phase: 'installed',
            candidateIdentity: prepared.identity,
            publishedIdentity: unjournaledTarget.identity
          });
        } else {
          await lifecycleFault('before_lifecycle_output_namespace_move');
          let sourceAtPublication;
          try {
            sourceAtPublication = await captureOwnedPng(
              context, candidate.relative, state.next.snapshot
            );
          } catch (ownershipError) {
            fail('GALLERY_DELETE_OUTPUT_CONFLICT', '输出候选在发布前失去原事务所有权', {
              status: 409,
              cause: ownershipError
            });
          }
          if (!sameFileIdentity(sourceAtPublication.identity, prepared.identity)) {
            fail('GALLERY_DELETE_OUTPUT_CONFLICT', '输出候选在发布边界发生变化', { status: 409 });
          }
          await installExclusivePublication({
          root: context.projectRoot,
          sourcePath: candidate.absolute,
          targetPath: output.absolute,
          preparedIdentity: prepared.identity,
          expected: state.next.snapshot,
          assertSafePath: (root, path, { targetMayBeMissing }) => assertSafePath(
            root, path, { type: targetMayBeMissing ? null : 'file', mayBeMissing: targetMayBeMissing }
          ),
          readSnapshot: async (path) => (
            await captureOwnedPng(context, relative(context.projectRoot, path).replaceAll('\\', '/'))
          ).snapshot,
          snapshotsMatch: pngSnapshotsMatch,
          fileIdentity,
          sameFileIdentity,
          preparedIdentitySurvivesHardLink,
          unlinkSourceAnchored: async ({ sourcePath, expectedIdentity, syncDirectory }) => {
            await removeOwnedPng(
              context,
              relative(context.projectRoot, sourcePath).replaceAll('\\', '/'),
              state.next.snapshot,
              expectedIdentity
            );
            await syncDirectory(dirname(sourcePath));
          },
          syncDirectory: syncGalleryDirectory,
          conflict: (message) => {
            const error = new Error(message);
            error.code = 'GALLERY_DELETE_OUTPUT_CONFLICT';
            return error;
          },
          faultPayload: (payload) => payload,
          publicationMode: state.publicationMode,
          maybeFault: async (stage, payload) => {
            if (stage === 'after_namespace_create_before_identity') {
              await persistState({
                ...state,
                phase: 'installed',
                candidateIdentity: payload.sourceIdentity,
                publishedIdentity: payload.targetIdentity
              });
              await lifecycleFault('after_lifecycle_output_namespace_unjournaled');
            } else if (stage === 'after_link_identity') {
              await persistState({
                ...state,
                phase: 'installed',
                candidateIdentity: payload.sourceIdentity,
                publishedIdentity: payload.targetIdentity
              });
              await lifecycleFault('after_lifecycle_output_namespace');
            } else if (stage === 'after_candidate_unlink') {
              await persistState({
                ...state,
                phase: 'retired',
                publishedIdentity: payload.targetIdentity
              });
              await lifecycleFault('after_lifecycle_output_candidate_retire');
            } else if (stage === 'after_published_hash') {
              await persistState({
                ...state,
                phase: 'published',
                publishedIdentity: payload.targetIdentity
              });
              await lifecycleFault('after_lifecycle_output_hash');
            }
          }
          });
        }
        await lifecycleFault('after_lifecycle_output_publish');
      }
      if (state.phase === 'installed') {
        const installed = await captureOptionalPng(output.relative, state.next.snapshot);
        const prepared = await captureOptionalPng(candidate.relative, state.next.snapshot);
        if (!installed) {
          if (prepared) {
            await persistState({
              ...state,
              phase: 'detached',
              candidateIdentity: prepared.identity,
              publishedIdentity: null
            });
          } else {
            await resetDetachedCandidate();
          }
          return replaceOutputMirrorFromBlob(
            context,
            receipt,
            replaceableSnapshots,
            targetRelativePath,
            { deletionId, groupId }
          );
        }
        if (!sameFileIdentity(installed.identity, state.publishedIdentity)
          && !preparedIdentitySurvivesHardLink(state.publishedIdentity, installed.identity)) {
          fail('GALLERY_DELETE_OUTPUT_CONFLICT', '已安装输出不再属于当前 lifecycle publication', {
            status: 409
          });
        }
        if (prepared) {
          if (!sameFileIdentity(prepared.identity, state.candidateIdentity)
            && !preparedIdentitySurvivesHardLink(state.candidateIdentity, prepared.identity)) {
            fail('GALLERY_DELETE_OUTPUT_CONFLICT', '已安装输出的候选身份发生变化', { status: 409 });
          }
          await removeOwnedPng(
            context,
            candidate.relative,
            state.next.snapshot,
            state.candidateIdentity
          );
        }
        const retired = await captureOwnedPng(context, output.relative, state.next.snapshot);
        if (!sameFileIdentity(installed.identity, retired.identity)
          && !preparedIdentitySurvivesHardLink(installed.identity, retired.identity)) {
          fail('GALLERY_DELETE_OUTPUT_CONFLICT', '输出候选退休时失去 publication 所有权', {
            status: 409
          });
        }
        await persistState({
          ...state,
          phase: 'retired',
          publishedIdentity: retired.identity
        });
        if (state.publicationMode === 'copy') {
          await lifecycleFault('after_lifecycle_output_candidate_retire');
        }
      }
      if (state.phase === 'retired') {
        const retired = await captureOptionalPng(output.relative, state.next.snapshot);
        if (!retired) {
          await resetDetachedCandidate();
          return replaceOutputMirrorFromBlob(
            context,
            receipt,
            replaceableSnapshots,
            targetRelativePath,
            { deletionId, groupId }
          );
        }
        if (!sameFileIdentity(retired.identity, state.publishedIdentity)) {
          fail('GALLERY_DELETE_OUTPUT_CONFLICT', '候选退休后的输出不再属于当前 publication', {
            status: 409
          });
        }
        await persistState({
          ...state,
          phase: 'published',
          publishedIdentity: retired.identity
        });
        if (state.publicationMode === 'copy') {
          await lifecycleFault('after_lifecycle_output_hash');
          await lifecycleFault('after_lifecycle_output_publish');
        }
      }
      if (state.phase === 'published') {
        const published = await captureOptionalPng(output.relative, state.next.snapshot);
        if (!published) {
          await resetDetachedCandidate();
          return replaceOutputMirrorFromBlob(
            context,
            receipt,
            replaceableSnapshots,
            targetRelativePath,
            { deletionId, groupId }
          );
        }
        if (!sameFileIdentity(published.identity, state.publishedIdentity)) {
          fail('GALLERY_DELETE_OUTPUT_CONFLICT', '已发布输出不再属于当前 lifecycle publication', {
            status: 409
          });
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
        const published = await captureOwnedPng(context, output.relative, state.next.snapshot);
        if (!sameFileIdentity(published.identity, state.publishedIdentity)) {
          fail('GALLERY_DELETE_OUTPUT_CONFLICT', '已清理输出不再属于当前 lifecycle publication', {
            status: 409
          });
        }
        await updateLifecycleOutputPublication(
          context.projectRoot,
          context.paths,
          deletionId,
          null,
          { beforeWrite: () => assertRootIdentityUnchanged(context) }
        );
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
        error,
        captureOwnedPng,
        removeOwnedPng,
        assertRootIdentityUnchanged
      });
      throw error;
    }
  };

  return replaceOutputMirrorFromBlob;
};
