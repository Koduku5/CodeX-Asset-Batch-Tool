import { lstat, readFile } from 'node:fs/promises';

import { GalleryServiceError, fail } from './errors.mjs';
import { inspectPng } from './png.mjs';
import {
  fileIdentity,
  pngSnapshotsMatch,
  sameFileAcrossPublicationRename,
  sameFileIdentity
} from './publication-identity.mjs';
import { assertSafePath } from './path-safety.mjs';

export const matchesPreviousCurrentIdentity = (journal, identity) => Boolean(
  sameFileIdentity(journal.previousIdentity, identity)
    || sameFileAcrossPublicationRename(journal.previousIdentity, identity)
    || sameFileIdentity(journal.backupIdentity, identity)
    || sameFileAcrossPublicationRename(journal.backupIdentity, identity)
);

export const optionalCurrentFileInfo = async (target) => {
  try {
    return await lstat(target, { bigint: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
};

export const readStableCurrentPng = async (
  projectRoot,
  target,
  { maybeFault = async () => {} } = {}
) => {
  await assertSafePath(projectRoot, target, { type: 'file' });
  await maybeFault('after_current_output_safety_check_before_read', { targetPath: target });
  try {
    const before = await lstat(target, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink()) {
      fail('GALLERY_CURRENT_OUTPUT_CONFLICT', '输出主图不是安全普通文件', { status: 409 });
    }
    const bytes = await readFile(target);
    const snapshot = inspectPng(bytes, { label: '输出主图' });
    const after = await lstat(target, { bigint: true });
    if (!sameFileIdentity(fileIdentity(before), fileIdentity(after))) {
      fail('GALLERY_CURRENT_OUTPUT_CONFLICT', '输出主图在校验期间发生变化', { status: 409 });
    }
    return Object.freeze({ snapshot, identity: fileIdentity(after) });
  } catch (error) {
    if (error?.code === 'ENOENT') {
      fail('GALLERY_PATH_MISSING', '输出主图在校验期间消失', { status: 404, cause: error });
    }
    throw error;
  }
};

export const assertOneOfExpectedCurrentPng = async (
  projectRoot,
  target,
  expectedSnapshots,
  label
) => {
  let stable;
  try {
    stable = await readStableCurrentPng(projectRoot, target);
  } catch (error) {
    if (error instanceof GalleryServiceError
      && ['INVALID_GALLERY_IMAGE', 'GALLERY_PATH_MISSING'].includes(error.code)) {
      fail('GALLERY_CURRENT_OUTPUT_CONFLICT', `${label}内容无效`, { status: 409, cause: error });
    }
    throw error;
  }
  if (!expectedSnapshots.some((expected) => pngSnapshotsMatch(stable.snapshot, expected))) {
    fail('GALLERY_CURRENT_OUTPUT_CONFLICT', `${label} SHA-256 与图片版本身份不一致`, {
      status: 409
    });
  }
  return stable;
};

export const assertExpectedCurrentPng = (projectRoot, target, expected, label) => (
  assertOneOfExpectedCurrentPng(projectRoot, target, [expected], label)
);

export const currentPublicationConflict = (message) => new GalleryServiceError(
  'GALLERY_CURRENT_OUTPUT_CONFLICT',
  `输出主图 exclusive publication 冲突：${message}`,
  { status: 409 }
);
