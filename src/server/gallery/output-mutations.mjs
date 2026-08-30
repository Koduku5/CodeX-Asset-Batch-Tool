import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { copyFile, link, lstat, unlink } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';

import { fail } from './errors.mjs';
import { moveFileNoReplace } from './exclusive-move.mjs';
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
    const acquisition = projectPath(context.projectRoot, relative(
      context.projectRoot,
      join(dirname(target.absolute), `.${token}.gallery-owned-acquire`)
    ).replaceAll('\\', '/'));
    const deletion = projectPath(context.projectRoot, relative(
      context.projectRoot,
      join(dirname(target.absolute), `.${token}.gallery-owned-delete`)
    ).replaceAll('\\', '/'));
    // The lifecycle journal already persists expectedIdentity. These three
    // deterministic namespaces are therefore recoverable from that exact token
    // without an unjournaled random path.
    const moveBackWithoutReplace = async (source, movedIdentity, cause) => {
      try {
        const current = fileIdentity(await lstat(source.absolute));
        if (!sameFileIdentity(current, movedIdentity)) {
          throw new Error('私有命名空间文件在恢复前发生变化');
        }
        await moveFileNoReplace(source.absolute, target.absolute);
        await syncGalleryDirectory(dirname(target.absolute));
        const restored = fileIdentity(await lstat(target.absolute));
        if (!sameFileAcrossRename(movedIdentity, restored)) {
          throw new Error('外部文件恢复后身份发生变化');
        }
      } catch (rollbackError) {
        cause.rollbackError = rollbackError;
      }
      throw cause;
    };
    const restoreDeletion = async (movedIdentity, cause) => {
      try {
        await moveFileNoReplace(deletion.absolute, quarantine.absolute);
        await syncGalleryDirectory(dirname(quarantine.absolute));
        const restored = fileIdentity(await lstat(quarantine.absolute));
        if (!sameFileAcrossRename(movedIdentity, restored)) {
          throw new Error('私有删除文件恢复到隔离区后身份发生变化');
        }
        return restoreQuarantine(restored, cause);
      } catch (rollbackError) {
        if (rollbackError === cause) throw rollbackError;
        cause.rollbackError = rollbackError;
        throw cause;
      }
    };
    const restoreQuarantine = async (movedIdentity, cause) => {
      try {
        const current = fileIdentity(await lstat(quarantine.absolute));
        if (!sameFileIdentity(movedIdentity, current)) {
          throw new Error('隔离图片在回滚前发生变化');
        }
        await link(quarantine.absolute, target.absolute);
        await syncGalleryDirectory(dirname(target.absolute));
        const restored = fileIdentity(await lstat(target.absolute));
        if (!sameFileAcrossRename(movedIdentity, restored)) {
          throw new Error('隔离图片回滚后身份发生变化');
        }
        await unlink(quarantine.absolute);
        await syncGalleryDirectory(dirname(quarantine.absolute));
      } catch (rollbackError) {
        cause.rollbackError = rollbackError;
      }
      throw cause;
    };
    const removeQuarantineIfOwned = async () => {
      const movedIdentity = fileIdentity(await lstat(quarantine.absolute));
      if (!sameFileAcrossRename(expectedIdentity, movedIdentity)) {
        const error = new Error('隔离图片不再属于当前生命周期操作');
        error.code = 'GALLERY_DELETE_OUTPUT_CONFLICT';
        return restoreQuarantine(movedIdentity, error);
      }
      let owned;
      try {
        owned = await captureOwnedPng(context, quarantine.relative, expected);
      } catch (error) {
        return restoreQuarantine(movedIdentity, error);
      }
      if (!sameFileIdentity(movedIdentity, owned.identity)) {
        const error = new Error('隔离图片验证期间身份发生变化');
        error.code = 'GALLERY_DELETE_OUTPUT_CONFLICT';
        return restoreQuarantine(movedIdentity, error);
      }
      await moveFileNoReplace(quarantine.absolute, deletion.absolute);
      await syncGalleryDirectory(dirname(deletion.absolute));
      await lifecycleFault('after_owned_remove_delete_move');
      const privatelyOwned = fileIdentity(await lstat(deletion.absolute));
      if (!sameFileAcrossRename(owned.identity, privatelyOwned)) {
        const error = new Error('图片进入私有删除区后身份发生变化');
        error.code = 'GALLERY_DELETE_OUTPUT_CONFLICT';
        return restoreDeletion(privatelyOwned, error);
      }
      await unlink(deletion.absolute);
      await syncGalleryDirectory(dirname(deletion.absolute));
      return true;
    };
    try {
      const acquiredIdentity = fileIdentity(await lstat(acquisition.absolute));
      if (!sameFileAcrossRename(expectedIdentity, acquiredIdentity)) {
        const error = new Error('外部文件停留在可恢复夺取命名空间');
        error.code = 'GALLERY_DELETE_OUTPUT_CONFLICT';
        return moveBackWithoutReplace(acquisition, acquiredIdentity, error);
      }
      await unlink(acquisition.absolute);
      await syncGalleryDirectory(dirname(acquisition.absolute));
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    try {
      const deletionIdentity = fileIdentity(await lstat(deletion.absolute));
      if (!sameFileAcrossRename(expectedIdentity, deletionIdentity)) {
        const error = new Error('私有删除命名空间不属于当前生命周期操作');
        error.code = 'GALLERY_DELETE_OUTPUT_CONFLICT';
        return restoreDeletion(deletionIdentity, error);
      }
      await unlink(deletion.absolute);
      await syncGalleryDirectory(dirname(deletion.absolute));
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    try {
      await lstat(quarantine.absolute);
      return removeQuarantineIfOwned();
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    await assertRootIdentityUnchanged(context);
    await lifecycleFault('before_owned_remove_quarantine_move');
    try {
      await link(target.absolute, quarantine.absolute);
    } catch (error) {
      if (error?.code === 'EEXIST') {
        fail('GALLERY_DELETE_OUTPUT_CONFLICT', '隔离命名空间已被其他写入者占用', { status: 409 });
      }
      if (error?.code !== 'ENOENT') throw error;
      try {
        await lstat(quarantine.absolute);
        return removeQuarantineIfOwned();
      } catch (recoveryError) {
        if (recoveryError?.code !== 'ENOENT') throw recoveryError;
        return false;
      }
    }
    const anchored = fileIdentity(await lstat(quarantine.absolute));
    if (!sameFileAcrossRename(expectedIdentity, anchored)) {
      await unlink(quarantine.absolute);
      await syncGalleryDirectory(dirname(quarantine.absolute));
      fail('GALLERY_DELETE_OUTPUT_CONFLICT', '正式输出在隔离时失去原事务所有权', {
        status: 409
      });
    }
    await moveFileNoReplace(target.absolute, acquisition.absolute);
    await syncGalleryDirectory(dirname(target.absolute));
    await lifecycleFault('after_owned_remove_acquire_move');
    const acquired = fileIdentity(await lstat(acquisition.absolute));
    if (!sameFileAcrossRename(anchored, acquired)) {
      const error = new Error('正式输出在原子夺取时被其他写入者替换');
      error.code = 'GALLERY_DELETE_OUTPUT_CONFLICT';
      try {
        await moveFileNoReplace(acquisition.absolute, target.absolute);
        await unlink(quarantine.absolute);
        await syncGalleryDirectory(dirname(target.absolute));
      } catch (rollbackError) {
        error.rollbackError = rollbackError;
      }
      throw error;
    }
    await unlink(acquisition.absolute);
    await syncGalleryDirectory(dirname(target.absolute));
    await lifecycleFault('after_owned_remove_quarantine');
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
      if (['GALLERY_IMAGE_NOT_FOUND', 'GALLERY_PATH_MISSING'].includes(error?.code)) {
        for (const owner of ownedSnapshots) {
          if (owner?.snapshot && owner?.identity && await removeOwnedPng(
            context,
            targetRelativePath,
            owner.snapshot,
            owner.identity
          )) return true;
        }
        return false;
      }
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
    await lifecycleFault('after_owned_remove_capture');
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
