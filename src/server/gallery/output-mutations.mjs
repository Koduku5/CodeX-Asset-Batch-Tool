import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { copyFile, link, lstat } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';

import { fail } from './errors.mjs';
import { moveFileNoReplace, unlinkFileExact } from './exclusive-move.mjs';
import { createLifecycleOutputPublication } from './lifecycle-output-publication.mjs';
import {
  readLifecyclePublication,
  updateLifecycleOwnedRemoval
} from './lifecycle-publication.mjs';
import { syncGalleryDirectory } from './persistence.mjs';
import { assertSafePath, ensureSafeDirectory, projectPath } from './path-safety.mjs';
import {
  fileIdentity,
  sameFileAcrossPublicationRename,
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
    const before = await lstat(target.absolute, { bigint: true });
    const verified = await readVerifiedPng(context.projectRoot, target.relative, {
      ...(expected ? { expected } : {})
    });
    const after = await lstat(target.absolute, { bigint: true });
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
    const removeQuarantineIfOwned = async () => {
      const movedIdentity = fileIdentity(await lstat(quarantine.absolute, { bigint: true }));
      if (!sameFileAcrossPublicationRename(expectedIdentity, movedIdentity)) {
        fail('GALLERY_DELETE_OUTPUT_CONFLICT', '隔离图片不再属于当前生命周期操作', {
          status: 409
        });
      }
      await lifecycleFault('after_owned_remove_quarantine_identity');
      let owned;
      try {
        owned = await captureOwnedPng(context, quarantine.relative, expected);
      } catch (error) {
        if ([
          'GALLERY_IMAGE_CHANGED',
          'INVALID_GALLERY_IMAGE',
          'GALLERY_IMAGE_NOT_FOUND',
          'GALLERY_PATH_MISSING'
        ].includes(error?.code)) return false;
        throw error;
      }
      if (!sameFileIdentity(movedIdentity, owned.identity)) {
        return false;
      }
      try {
        await moveFileNoReplace(quarantine.absolute, deletion.absolute, {
          expectedIdentity: owned.identity,
          root: context.projectRoot
        });
      } catch (error) {
        if (error?.code === 'ESOURCECHANGED') return false;
        throw error;
      }
      await syncGalleryDirectory(dirname(deletion.absolute));
      await lifecycleFault('after_owned_remove_delete_move');
      const privatelyOwned = fileIdentity(await lstat(deletion.absolute, { bigint: true }));
      if (!sameFileAcrossPublicationRename(owned.identity, privatelyOwned)) {
        fail('GALLERY_DELETE_OUTPUT_CONFLICT', '图片进入私有删除区后身份发生变化', {
          status: 409
        });
      }
      await unlinkFileExact(deletion.absolute, {
        expectedIdentity: privatelyOwned,
        root: context.projectRoot
      });
      await syncGalleryDirectory(dirname(deletion.absolute));
      return true;
    };
    const lifecycleJournal = await readLifecyclePublication(
      context.projectRoot,
      context.paths
    );
    let ownedRemoval = lifecycleJournal?.ownedRemoval ?? null;
    const persistOwnedRemoval = async (next) => {
      if (lifecycleJournal) {
        await updateLifecycleOwnedRemoval(
          context.projectRoot,
          context.paths,
          lifecycleJournal.deletionId,
          next,
          { beforeWrite: () => assertRootIdentityUnchanged(context) }
        );
      }
      ownedRemoval = next;
      return next;
    };
    const clearOwnedRemoval = () => persistOwnedRemoval(null);
    const optionalIdentity = async (absolutePath) => {
      try {
        return fileIdentity(await lstat(absolutePath, { bigint: true }));
      } catch (error) {
        if (error?.code === 'ENOENT') return null;
        throw error;
      }
    };
    if (ownedRemoval && (
      ownedRemoval.targetPath !== target.relative
      || ownedRemoval.acquisitionPath !== acquisition.relative
      || !sameFileIdentity(ownedRemoval.expectedIdentity, expectedIdentity)
    )) {
      fail('GALLERY_LIFECYCLE_RECOVERY_REQUIRED',
        `待恢复文件删除子事务与当前目标不一致：${ownedRemoval.targetPath} != ${target.relative}`, {
        status: 409
        });
    }
    const restoreAcquiredReplacement = async (acquiredIdentity) => {
      await lifecycleFault('before_owned_remove_acquire_restore');
      const beforeRestore = await optionalIdentity(acquisition.absolute);
      if (!beforeRestore || !sameFileIdentity(beforeRestore, acquiredIdentity)) {
        fail('GALLERY_DELETE_OUTPUT_CONFLICT', '并发写入者私有文件在还原前发生变化', {
          status: 409
        });
      }
      try {
        await moveFileNoReplace(acquisition.absolute, target.absolute, {
          expectedIdentity: acquiredIdentity,
          root: context.projectRoot
        });
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        fail('GALLERY_DELETE_OUTPUT_CONFLICT', '正式输出已被占用，无法还原并发写入者文件', {
          status: 409,
          cause: error
        });
      }
      await syncGalleryDirectory(dirname(target.absolute));
      await lifecycleFault('after_owned_remove_acquire_restore');
      const restored = fileIdentity(await lstat(target.absolute, { bigint: true }));
      if (!sameFileAcrossPublicationRename(acquiredIdentity, restored)) {
        fail('GALLERY_DELETE_OUTPUT_CONFLICT', '并发写入者文件还原后身份发生变化', {
          status: 409
        });
      }
      await persistOwnedRemoval({
        ...ownedRemoval,
        phase: 'restored',
        restoredIdentity: restored
      });
      await clearOwnedRemoval();
      return removeQuarantineIfOwned();
    };
    const finishMovedRemoval = async () => {
      const [targetIdentity, acquisitionIdentity] = await Promise.all([
        optionalIdentity(target.absolute),
        optionalIdentity(acquisition.absolute)
      ]);
      const acquiredIdentity = ownedRemoval.acquiredIdentity;
      if (acquisitionIdentity) {
        if (!sameFileIdentity(acquisitionIdentity, acquiredIdentity)) {
          fail('GALLERY_DELETE_OUTPUT_CONFLICT', '文件删除取得命名空间已被外部文件替换', {
            status: 409
          });
        }
        if (!sameFileAcrossPublicationRename(expectedIdentity, acquiredIdentity)) {
          return restoreAcquiredReplacement(acquiredIdentity);
        }
        try {
          await unlinkFileExact(acquisition.absolute, {
            expectedIdentity: acquisitionIdentity,
            root: context.projectRoot
          });
        } catch (error) {
          if (error?.code === 'ESOURCECHANGED') {
            await clearOwnedRemoval();
            return removeQuarantineIfOwned();
          }
          throw error;
        }
        await syncGalleryDirectory(dirname(acquisition.absolute));
        await clearOwnedRemoval();
        await lifecycleFault('after_owned_remove_quarantine');
        return removeQuarantineIfOwned();
      }
      if (targetIdentity
        && !sameFileAcrossPublicationRename(expectedIdentity, acquiredIdentity)
        && sameFileAcrossPublicationRename(acquiredIdentity, targetIdentity)) {
        await persistOwnedRemoval({
          ...ownedRemoval,
          phase: 'restored',
          restoredIdentity: targetIdentity
        });
        await clearOwnedRemoval();
        return removeQuarantineIfOwned();
      }
      if (!targetIdentity
        && sameFileAcrossPublicationRename(expectedIdentity, acquiredIdentity)) {
        await clearOwnedRemoval();
        return removeQuarantineIfOwned();
      }
      fail('GALLERY_DELETE_OUTPUT_CONFLICT', '文件删除取得命名空间无法按 journal 恢复', {
        status: 409
      });
    };
    if (ownedRemoval?.phase === 'restored') {
      const [targetIdentity, acquisitionIdentity] = await Promise.all([
        optionalIdentity(target.absolute),
        optionalIdentity(acquisition.absolute)
      ]);
      if (acquisitionIdentity || !targetIdentity
        || !sameFileIdentity(targetIdentity, ownedRemoval.restoredIdentity)) {
        fail('GALLERY_DELETE_OUTPUT_CONFLICT', '已还原文件身份不再匹配删除 journal', {
          status: 409
        });
      }
      await clearOwnedRemoval();
      return removeQuarantineIfOwned();
    }
    if (ownedRemoval?.phase === 'acquiring') {
      const [targetIdentity, acquisitionIdentity] = await Promise.all([
        optionalIdentity(target.absolute),
        optionalIdentity(acquisition.absolute)
      ]);
      const recoveredExactMove = targetIdentity && acquisitionIdentity
        && sameFileAcrossPublicationRename(
          ownedRemoval.acquireIdentity,
          acquisitionIdentity
        );
      if (targetIdentity && acquisitionIdentity && !recoveredExactMove) {
        fail('GALLERY_DELETE_OUTPUT_CONFLICT', '文件删除取得阶段出现两个 namespace', {
          status: 409
        });
      }
      if (!recoveredExactMove && targetIdentity) {
        if (!sameFileIdentity(targetIdentity, ownedRemoval.acquireIdentity)) {
          await clearOwnedRemoval();
          return removeQuarantineIfOwned();
        }
        try {
          await moveFileNoReplace(target.absolute, acquisition.absolute, {
            expectedIdentity: ownedRemoval.acquireIdentity,
            root: context.projectRoot
          });
        } catch (error) {
          if (error?.code === 'ESOURCECHANGED') {
            await clearOwnedRemoval();
            return removeQuarantineIfOwned();
          }
          throw error;
        }
        await syncGalleryDirectory(dirname(target.absolute));
        await lifecycleFault('after_owned_remove_acquire_move_unjournaled');
      } else if (!recoveredExactMove && (!acquisitionIdentity
        || !sameFileAcrossPublicationRename(
          ownedRemoval.acquireIdentity,
          acquisitionIdentity
        ))) {
        fail('GALLERY_DELETE_OUTPUT_CONFLICT', '未记账取得文件不属于当前删除事务', {
          status: 409
        });
      }
      const acquiredIdentity = await optionalIdentity(acquisition.absolute);
      await persistOwnedRemoval({
        ...ownedRemoval,
        phase: 'moved',
        acquiredIdentity,
        restoredIdentity: null
      });
      await lifecycleFault('after_owned_remove_acquire_move');
      return finishMovedRemoval();
    }
    if (ownedRemoval?.phase === 'moved') return finishMovedRemoval();
    try {
      const deletionIdentity = fileIdentity(await lstat(deletion.absolute, { bigint: true }));
      if (!sameFileAcrossPublicationRename(expectedIdentity, deletionIdentity)) {
        fail('GALLERY_DELETE_OUTPUT_CONFLICT', '私有删除命名空间已被外部文件替换', {
          status: 409
        });
      }
      await unlinkFileExact(deletion.absolute, {
        expectedIdentity: deletionIdentity,
        root: context.projectRoot
      });
      await syncGalleryDirectory(dirname(deletion.absolute));
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    let anchoredIdentity = null;
    try {
      anchoredIdentity = fileIdentity(await lstat(quarantine.absolute, { bigint: true }));
      if (!sameFileAcrossPublicationRename(expectedIdentity, anchoredIdentity)) {
        fail('GALLERY_DELETE_OUTPUT_CONFLICT', '隔离命名空间已被外部文件替换', { status: 409 });
      }
      try {
        const targetIdentity = fileIdentity(await lstat(target.absolute, { bigint: true }));
        if (!sameFileIdentity(anchoredIdentity, targetIdentity)) {
          return removeQuarantineIfOwned();
        }
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
        return removeQuarantineIfOwned();
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    await assertRootIdentityUnchanged(context);
    await lifecycleFault('before_owned_remove_quarantine_move');
    if (anchoredIdentity === null) {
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
      anchoredIdentity = fileIdentity(await lstat(quarantine.absolute, { bigint: true }));
      await lifecycleFault('after_owned_remove_anchor_create');
    }
    if (!sameFileAcrossPublicationRename(expectedIdentity, anchoredIdentity)) {
      try {
        await unlinkFileExact(quarantine.absolute, {
          expectedIdentity: anchoredIdentity,
          root: context.projectRoot
        });
        await syncGalleryDirectory(dirname(quarantine.absolute));
      } catch (error) {
        if (error?.code !== 'ESOURCECHANGED') throw error;
      }
      return false;
    }
    try {
      const targetIdentity = fileIdentity(await lstat(target.absolute, { bigint: true }));
      if (!sameFileIdentity(anchoredIdentity, targetIdentity)) {
        return removeQuarantineIfOwned();
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      return removeQuarantineIfOwned();
    }
    await lifecycleFault('before_owned_remove_acquire_move');
    const targetAtAcquire = await optionalIdentity(target.absolute);
    if (!targetAtAcquire || !sameFileIdentity(anchoredIdentity, targetAtAcquire)) {
      return removeQuarantineIfOwned();
    }
    await persistOwnedRemoval({
      phase: 'acquiring',
      targetPath: target.relative,
      acquisitionPath: acquisition.relative,
      expectedSnapshot: expected,
      expectedIdentity,
      acquireIdentity: targetAtAcquire,
      acquiredIdentity: null,
      restoredIdentity: null
    });
    const finalSource = await optionalIdentity(target.absolute);
    if (!finalSource || !sameFileIdentity(targetAtAcquire, finalSource)) {
      await clearOwnedRemoval();
      return removeQuarantineIfOwned();
    }
    await lifecycleFault('before_owned_remove_acquire_namespace');
    try {
      await moveFileNoReplace(target.absolute, acquisition.absolute, {
        expectedIdentity: ownedRemoval.acquireIdentity,
        root: context.projectRoot
      });
    } catch (error) {
      if (error?.code === 'ESOURCECHANGED') {
        await clearOwnedRemoval();
        return removeQuarantineIfOwned();
      }
      throw error;
    }
    await syncGalleryDirectory(dirname(target.absolute));
    await lifecycleFault('after_owned_remove_acquire_move_unjournaled');
    const acquired = fileIdentity(await lstat(acquisition.absolute, { bigint: true }));
    await persistOwnedRemoval({
      ...ownedRemoval,
      phase: 'moved',
      acquiredIdentity: acquired
    });
    await lifecycleFault('after_owned_remove_acquire_move');
    return finishMovedRemoval();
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
      if ([
        'GALLERY_IMAGE_NOT_FOUND',
        'GALLERY_PATH_MISSING',
        'GALLERY_IMAGE_CHANGED',
        'INVALID_GALLERY_IMAGE'
      ].includes(error?.code)) {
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
    if (!owner) return false;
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
