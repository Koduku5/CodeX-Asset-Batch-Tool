import { lstat } from 'node:fs/promises';

import { fileIdentity, sameFileIdentity } from './publication-identity.mjs';
import { projectPath, readVerifiedPng } from './path-safety.mjs';

export const observeExpectedPngIdentity = async (projectRoot, outputPath, expected) => {
  const target = projectPath(projectRoot, outputPath);
  try {
    const before = await lstat(target.absolute, { bigint: true });
    await readVerifiedPng(projectRoot, target.relative, { expected });
    const after = await lstat(target.absolute, { bigint: true });
    const beforeIdentity = fileIdentity(before);
    const afterIdentity = fileIdentity(after);
    return sameFileIdentity(beforeIdentity, afterIdentity)
      ? Object.freeze({ disposition: 'matching', identity: afterIdentity })
      : Object.freeze({ disposition: 'occupied', identity: null });
  } catch (error) {
    if (['ENOENT', 'GALLERY_IMAGE_NOT_FOUND', 'GALLERY_PATH_MISSING'].includes(error?.code)) {
      return Object.freeze({ disposition: 'missing', identity: null });
    }
    if (['GALLERY_IMAGE_CHANGED', 'INVALID_GALLERY_IMAGE'].includes(error?.code)) {
      return Object.freeze({ disposition: 'occupied', identity: null });
    }
    throw error;
  }
};
