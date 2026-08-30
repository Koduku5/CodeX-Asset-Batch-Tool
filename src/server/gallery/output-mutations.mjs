import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { copyFile, lstat, rename, rm } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';

import { fail } from './errors.mjs';
import { createLifecycleOutputPublication } from './lifecycle-output-publication.mjs';
import { syncGalleryDirectory } from './persistence.mjs';
import { assertSafePath, ensureSafeDirectory, projectPath } from './path-safety.mjs';
import { fileIdentity, sameFileAcrossRename, sameFileIdentity } from './publication-identity.mjs';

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
    const target = projectPath(context.projectRoot, relativePath);
    const token = createHash('sha256').update(JSON.stringify(expectedIdentity)).digest('hex').slice(0, 24);
    const quarantine = projectPath(context.projectRoot, relative(
      context.projectRoot,
      join(dirname(target.absolute), `.${token}.gallery-owned-remove`)
    ).replaceAll('\\', '/'));
    const removeQuarantineIfOwned = async () => {
      const owned = await captureOwnedPng(context, quarantine.relative, expected);
      if (!sameFileAcrossRename(expectedIdentity, owned.identity)) {
        fail('GALLERY_DELETE_OUTPUT_CONFLICT', '隔离图片不再属于当前生命周期操作', { status: 409 });
      }
      await rm(quarantine.absolute);
      await syncGalleryDirectory(dirname(quarantine.absolute));
      return true;
    };
    try {
      await lstat(quarantine.absolute);
      return removeQuarantineIfOwned();
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    await assertRootIdentityUnchanged(context);
    try {
      await rename(target.absolute, quarantine.absolute);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      try {
        await lstat(quarantine.absolute);
        return removeQuarantineIfOwned();
      } catch (recoveryError) {
        if (recoveryError?.code !== 'ENOENT') throw recoveryError;
        return false;
      }
    }
    await syncGalleryDirectory(dirname(target.absolute));
    const moved = await captureOwnedPng(context, quarantine.relative, expected);
    if (!sameFileAcrossRename(expectedIdentity, moved.identity)) {
      try {
        await lstat(target.absolute);
      } catch (targetError) {
        if (targetError?.code !== 'ENOENT') throw targetError;
        await rename(quarantine.absolute, target.absolute);
        await syncGalleryDirectory(dirname(target.absolute));
      }
      fail('GALLERY_DELETE_OUTPUT_CONFLICT', '图片移动后不再属于当前生命周期操作', { status: 409 });
    }
    return removeQuarantineIfOwned();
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

  const replaceOutputMirrorFromBlob = createLifecycleOutputPublication({
    assertRootIdentityUnchanged,
    captureOwnedPng,
    removeOwnedPng,
    lifecycleFault
  });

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
