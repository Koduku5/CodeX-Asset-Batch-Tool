import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { copyFile, lstat, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { fail } from './errors.mjs';
import { syncGalleryDirectory } from './persistence.mjs';
import { assertSafePath, ensureSafeDirectory, projectPath } from './path-safety.mjs';

export const createGalleryOutputMutations = ({ assertRootIdentityUnchanged, readVerifiedPng }) => {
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
    try {
      const existing = await readVerifiedPng(context.projectRoot, output.relative);
      if (existing.snapshot.sha256 === receipt.source.sha256) return;
      if (!replaceableSnapshots.has(existing.snapshot.sha256)) {
        fail('GALLERY_DELETE_OUTPUT_CONFLICT', '正式输出已被其他内容占用，系统未覆盖图片', {
          status: 409
        });
      }
    } catch (error) {
      if (!['GALLERY_IMAGE_NOT_FOUND', 'GALLERY_PATH_MISSING'].includes(error?.code)) throw error;
    }
    await ensureSafeDirectory(context.projectRoot, dirname(output.absolute), {
      beforeCreate: () => assertRootIdentityUnchanged(context)
    });
    const temporary = join(dirname(output.absolute), `.${randomUUID()}.gallery-restore.tmp`);
    try {
      await copyFile(blob.absolute, temporary, fsConstants.COPYFILE_EXCL);
      await assertSafePath(context.projectRoot, temporary, { type: 'file' });
      await assertRootIdentityUnchanged(context);
      await rename(temporary, output.absolute);
      await readVerifiedPng(context.projectRoot, output.relative, { expected: receipt.source });
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
    }
  };

  const removeOutputMirrorIfOwned = async (context, targetRelativePath, ownedSnapshots) => {
    let existing;
    try {
      existing = await readVerifiedPng(context.projectRoot, targetRelativePath);
    } catch (error) {
      if (['GALLERY_IMAGE_NOT_FOUND', 'GALLERY_PATH_MISSING'].includes(error?.code)) return false;
      throw error;
    }
    if (!ownedSnapshots.has(existing.snapshot.sha256)) {
      fail('GALLERY_DELETE_OUTPUT_CONFLICT', '正式输出不属于待删除图片组，系统未删除图片', {
        status: 409
      });
    }
    const output = projectPath(context.projectRoot, targetRelativePath);
    await assertRootIdentityUnchanged(context);
    await rm(output.absolute, { force: true });
    await syncGalleryDirectory(dirname(output.absolute));
    return true;
  };

  return Object.freeze({
    publishImportedOutput,
    replaceOutputMirrorFromBlob,
    removeOutputMirrorIfOwned
  });
};
