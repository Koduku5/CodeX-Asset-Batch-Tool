import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { copyFile, lstat, open, rename, rm, unlink } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';

import { fail } from './errors.mjs';
import { installExclusivePublication } from '../../../engine/scripts/lib/exclusive-publication.mjs';
import { syncGalleryDirectory } from './persistence.mjs';
import { assertSafePath, ensureSafeDirectory, projectPath } from './path-safety.mjs';
import {
  fileIdentity,
  preparedIdentitySurvivesHardLink,
  sameFileAcrossRename,
  sameFileIdentity
} from './publication-identity.mjs';

const snapshotsMatch = (left, right) => left?.sha256 === right?.sha256
  && left?.size === right?.size
  && left?.width === right?.width
  && left?.height === right?.height;

export const createGalleryOutputMutations = ({ assertRootIdentityUnchanged, readVerifiedPng }) => {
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
    targetRelativePath = receipt.source.path
  ) => {
    const output = projectPath(context.projectRoot, targetRelativePath);
    const blob = projectPath(context.projectRoot, receipt.blobPath);
    await assertSafePath(context.projectRoot, blob.absolute, { type: 'file' });
    let previous = null;
    try {
      const existing = await captureOwnedPng(context, output.relative);
      if (snapshotsMatch(existing.snapshot, receipt.source)) return;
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
      if (!['GALLERY_IMAGE_NOT_FOUND', 'GALLERY_PATH_MISSING'].includes(error?.code)) throw error;
    }
    await ensureSafeDirectory(context.projectRoot, dirname(output.absolute), {
      beforeCreate: () => assertRootIdentityUnchanged(context)
    });
    const token = randomUUID();
    const temporary = join(dirname(output.absolute), `.${token}.gallery-restore.tmp`);
    const backup = join(dirname(output.absolute), `.${token}.gallery-restore.previous`);
    const temporaryRelative = relative(context.projectRoot, temporary).replaceAll('\\', '/');
    const backupRelative = relative(context.projectRoot, backup).replaceAll('\\', '/');
    let detached = null;
    try {
      await copyFile(blob.absolute, temporary, fsConstants.COPYFILE_EXCL);
      let handle;
      try {
        handle = await open(temporary, 'r+');
        await handle.sync();
      } finally {
        await handle?.close().catch(() => {});
      }
      await syncGalleryDirectory(dirname(temporary));
      const prepared = await captureOwnedPng(context, temporaryRelative, receipt.source);
      await assertRootIdentityUnchanged(context);
      if (previous) {
        const current = await captureOwnedPng(context, output.relative, previous.snapshot);
        if (!sameFileIdentity(current.identity, previous.identity)) {
          fail('GALLERY_DELETE_OUTPUT_CONFLICT', '正式输出在发布前失去原事务所有权', { status: 409 });
        }
        await rename(output.absolute, backup);
        await syncGalleryDirectory(dirname(output.absolute));
        detached = await captureOwnedPng(context, backupRelative, previous.snapshot);
        if (!sameFileAcrossRename(previous.identity, detached.identity)) {
          await rename(backup, output.absolute);
          fail('GALLERY_DELETE_OUTPUT_CONFLICT', '正式输出在分离时失去原事务所有权', { status: 409 });
        }
      }
      await installExclusivePublication({
        root: context.projectRoot,
        sourcePath: temporary,
        targetPath: output.absolute,
        preparedIdentity: prepared.identity,
        expected: receipt.source,
        assertSafePath: (root, path, { targetMayBeMissing }) => assertSafePath(
          root, path, { type: targetMayBeMissing ? null : 'file', mayBeMissing: targetMayBeMissing }
        ),
        readSnapshot: async (path) => (
          await captureOwnedPng(context, relative(context.projectRoot, path).replaceAll('\\', '/'))
        ).snapshot,
        snapshotsMatch,
        fileIdentity,
        sameFileIdentity,
        preparedIdentitySurvivesHardLink,
        unlinkSourceAnchored: async ({ sourcePath, expectedIdentity, syncDirectory }) => {
          const source = await captureOwnedPng(
            context,
            relative(context.projectRoot, sourcePath).replaceAll('\\', '/'),
            receipt.source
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
        }
      });
      await captureOwnedPng(context, output.relative, receipt.source);
      if (detached) {
        await removeOwnedPng(context, backupRelative, previous.snapshot, detached.identity);
        detached = null;
      }
    } catch (error) {
      if (detached) {
        try {
          await assertSafePath(context.projectRoot, output.absolute, { mayBeMissing: true });
          await rm(output.absolute, { force: true });
          const retained = await captureOwnedPng(context, backupRelative, previous.snapshot);
          if (!sameFileIdentity(retained.identity, detached.identity)) throw error;
          await rename(backup, output.absolute);
          await syncGalleryDirectory(dirname(output.absolute));
          detached = null;
        } catch (rollbackError) {
          error.rollbackError = rollbackError;
        }
      }
      throw error;
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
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
