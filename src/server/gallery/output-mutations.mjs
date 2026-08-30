import { constants as fsConstants } from 'node:fs';
import { copyFile, lstat, open, rename, rm, unlink } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';

import { fail } from './errors.mjs';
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
  sameFileAcrossRename,
  sameFileIdentity
} from './publication-identity.mjs';

export const createGalleryOutputMutations = ({
  assertRootIdentityUnchanged,
  readVerifiedPng,
  lifecycleFault = async () => {}
}) => {
  const captureOwnedPng = async (context, relativePath, expected = null) => {
    const target = projectPath(context.projectRoot, relativePath);
    await assertSafePath(context.projectRoot, target.absolute, { type: 'file' });
    const before = await lstat(target.absolute);
    const verified = await readVerifiedPng(context.projectRoot, target.relative, {
      ...(expected ? { expected } : {})
    });
    const after = await lstat(target.absolute);
    const beforeIdentity = fileIdentity(before);
    const afterIdentity = fileIdentity(after);
    if (!before.isFile() || before.isSymbolicLink()
      || !after.isFile() || after.isSymbolicLink()
      || !sameFileIdentity(beforeIdentity, afterIdentity)) {
      fail('GALLERY_DELETE_OUTPUT_CONFLICT', '图片在所有权登记期间发生变化', { status: 409 });
    }
    return Object.freeze({ snapshot: verified.snapshot, identity: afterIdentity });
  };

  const removeOwnedPng = async (context, relativePath, expected, expectedIdentity) => {
    const owned = await captureOwnedPng(context, relativePath, expected);
    if (!sameFileIdentity(owned.identity, expectedIdentity)) {
      fail('GALLERY_DELETE_OUTPUT_CONFLICT', '图片不再属于当前生命周期操作', { status: 409 });
    }
    const target = projectPath(context.projectRoot, relativePath);
    await assertRootIdentityUnchanged(context);
    await rm(target.absolute);
    await syncGalleryDirectory(dirname(target.absolute));
    return true;
  };
  const publishImportedOutput = async (context, sourceRelativePath, targetRelativePath, expected) => {
    const source = projectPath(context.projectRoot, sourceRelativePath);
    const target = projectPath(context.projectRoot, targetRelativePath);
    await assertSafePath(context.projectRoot, source.absolute, { type: 'file' });
    await ensureSafeDirectory(context.projectRoot, dirname(target.absolute), {
      beforeCreate: () => assertRootIdentityUnchanged(context)
    });
    try {
      const info = await lstat(target.absolute);
      if (!info.isFile() || info.isSymbolicLink()) {
        fail('GALLERY_IMPORT_OUTPUT_CONFLICT', '外部导入输出目标不是安全文件', { status: 409 });
      }
      const existing = await readVerifiedPng(context.projectRoot, target.relative);
      if (existing.snapshot.sha256 !== expected.sha256 || existing.snapshot.size !== expected.size) {
        fail('GALLERY_IMPORT_ID_CONFLICT', '同一 importId 已对应另一张图片', { status: 409 });
      }
      return existing;
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'GALLERY_PATH_MISSING') throw error;
    }
    await assertRootIdentityUnchanged(context);
    try {
      await copyFile(source.absolute, target.absolute, fsConstants.COPYFILE_EXCL);
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
    await assertSafePath(context.projectRoot, target.absolute, { type: 'file' });
    const installed = await readVerifiedPng(context.projectRoot, target.relative);
    if (installed.snapshot.sha256 !== expected.sha256 || installed.snapshot.size !== expected.size) {
      fail('GALLERY_IMPORT_OUTPUT_CONFLICT', '外部导入输出写入后内容不一致', { status: 409 });
    }
    return installed;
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
      const candidatePath = relative(
        context.projectRoot,
        join(dirname(output.absolute), `.${token}.gallery-lifecycle.tmp`)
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
      journal = await updateLifecycleOutputPublication(
        context.projectRoot,
        context.paths,
        deletionId,
        {
          kind: 'replace',
          phase: 'preparing',
          groupId,
          targetPath: output.relative,
          candidatePath: candidate.relative,
          backupPath: backup.relative,
          candidateIdentity: null,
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
    const isMissing = (error) => [
      'ENOENT',
      'GALLERY_IMAGE_NOT_FOUND',
      'GALLERY_PATH_MISSING'
    ].includes(error?.code);
    const captureOptionalPng = async (relativePath, expected) => {
      try {
        return await captureOwnedPng(context, relativePath, expected);
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    };
    const syncCandidate = async () => {
      let created = false;
      try {
        await copyFile(blob.absolute, candidate.absolute, fsConstants.COPYFILE_EXCL);
        created = true;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
      }
      if (created) {
        let handle;
        try {
          handle = await open(candidate.absolute, 'r+');
          await handle.sync();
        } finally {
          await handle?.close().catch(() => {});
        }
        await syncGalleryDirectory(dirname(candidate.absolute));
      }
      return captureOwnedPng(context, candidate.relative, state.next.snapshot);
    };
    const resetDetachedCandidate = async () => {
      const prepared = await syncCandidate();
      await persistState({
        ...state,
        phase: 'detached',
        candidateIdentity: prepared.identity,
        publishedIdentity: null
      });
    };
    try {
      if (state.phase === 'preparing') {
        const prepared = await syncCandidate();
        await lifecycleFault('after_lifecycle_output_candidate_sync');
        await persistState({
          ...state,
          phase: 'prepared',
          candidateIdentity: prepared.identity
        });
      }
      if (state.phase === 'prepared') {
        let detachedIdentity = null;
        if (state.previous) {
          let current = null;
          try {
            current = await captureOwnedPng(context, output.relative, state.previous.snapshot);
          } catch (error) {
            if (!['ENOENT', 'GALLERY_IMAGE_NOT_FOUND', 'GALLERY_PATH_MISSING'].includes(error?.code)) {
              throw error;
            }
          }
          if (current) {
            if (!sameFileIdentity(current.identity, state.previous.identity)) {
              fail('GALLERY_DELETE_OUTPUT_CONFLICT', '正式输出在发布前失去原事务所有权', {
                status: 409
              });
            }
            await rename(output.absolute, backup.absolute);
            await syncGalleryDirectory(dirname(output.absolute));
          }
          const detached = await captureOwnedPng(context, backup.relative, state.previous.snapshot);
          if (!sameFileAcrossRename(state.previous.identity, detached.identity)) {
            fail('GALLERY_DELETE_OUTPUT_CONFLICT', '正式输出在分离时失去原事务所有权', {
              status: 409
            });
          }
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
        if (!sameFileIdentity(prepared.identity, state.candidateIdentity)) {
          fail('GALLERY_DELETE_OUTPUT_CONFLICT', '输出候选不再属于当前 lifecycle publication', {
            status: 409
          });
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
            const source = await captureOwnedPng(
              context,
              relative(context.projectRoot, sourcePath).replaceAll('\\', '/'),
              state.next.snapshot
            );
            if (!sameFileIdentity(source.identity, expectedIdentity)) {
              fail('GALLERY_DELETE_OUTPUT_CONFLICT', '输出候选不再属于当前生命周期操作', {
                status: 409
              });
            }
            await unlink(sourcePath);
            await syncDirectory(dirname(sourcePath));
          },
          syncDirectory: syncGalleryDirectory,
          conflict: (message) => {
            const error = new Error(message);
            error.code = 'GALLERY_DELETE_OUTPUT_CONFLICT';
            return error;
          },
          faultPayload: (payload) => payload,
          maybeFault: async (stage, payload) => {
            if (stage === 'after_link_identity') {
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
          if (!sameFileIdentity(prepared.identity, state.candidateIdentity)) {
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

  const removeOutputMirrorIfOwned = async (context, targetRelativePath, ownedSnapshots) => {
    let existing;
    try {
      existing = await captureOwnedPng(context, targetRelativePath);
    } catch (error) {
      if (['GALLERY_IMAGE_NOT_FOUND', 'GALLERY_PATH_MISSING'].includes(error?.code)) return false;
      throw error;
    }
    const owner = [...ownedSnapshots].find((candidate) => (
      candidate?.snapshot?.sha256 === existing.snapshot.sha256
      && candidate.snapshot.size === existing.snapshot.size
      && sameFileIdentity(candidate.identity, existing.identity)
    ));
    if (!owner) {
      fail('GALLERY_DELETE_OUTPUT_CONFLICT', '正式输出不属于待删除图片组，系统未删除图片', {
        status: 409
      });
    }
    return removeOwnedPng(context, targetRelativePath, existing.snapshot, owner.identity);
  };

  return Object.freeze({
    captureOwnedPng,
    publishImportedOutput,
    removeOwnedPng,
    replaceOutputMirrorFromBlob,
    removeOutputMirrorIfOwned
  });
};
