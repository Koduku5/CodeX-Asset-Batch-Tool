import { rm } from 'node:fs/promises';
import { dirname } from 'node:path';

import { fail } from './errors.mjs';
import { GALLERY_DELETION_ID_PATTERN } from './identity-contracts.mjs';
import { IMAGE_ID_PATTERN } from './constants.mjs';
import { IMAGE_GROUP_ID_PATTERN } from './identity-contracts.mjs';
import { validFileIdentity } from './publication-identity.mjs';
import { syncGalleryDirectory, writeJsonImmutable } from './persistence.mjs';
import { readSafeJson } from './path-safety.mjs';

const normalizeJournal = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || value.version !== 1
    || value.kind !== 'gallery-lifecycle-publication'
    || !['delete', 'restore'].includes(value.operation)
    || typeof value.deletionId !== 'string'
    || !GALLERY_DELETION_ID_PATTERN.test(value.deletionId)) {
    fail('GALLERY_LIFECYCLE_RECOVERY_REQUIRED', '图库生命周期恢复记录无效', { status: 409 });
  }
  const outputOwnershipByGroup = value.outputOwnershipByGroup ?? {};
  if (!outputOwnershipByGroup || typeof outputOwnershipByGroup !== 'object'
    || Array.isArray(outputOwnershipByGroup)
    || Object.entries(outputOwnershipByGroup).some(([groupId, ownership]) => (
      !IMAGE_GROUP_ID_PATTERN.test(groupId)
      || !ownership || typeof ownership !== 'object' || Array.isArray(ownership)
      || !IMAGE_ID_PATTERN.test(ownership.imageId ?? '')
      || !validFileIdentity(ownership.identity)
    ))) {
    fail('GALLERY_LIFECYCLE_RECOVERY_REQUIRED', '图库生命周期输出所有权无效', { status: 409 });
  }
  return Object.freeze({
    version: 1,
    kind: 'gallery-lifecycle-publication',
    operation: value.operation,
    deletionId: value.deletionId,
    outputOwnershipByGroup: Object.freeze({ ...outputOwnershipByGroup })
  });
};

export const readLifecyclePublication = async (projectRoot, paths) => {
  const value = await readSafeJson(projectRoot, paths.lifecyclePublication, { optional: true });
  return value === null ? null : normalizeJournal(value);
};

export const beginLifecyclePublication = async (
  projectRoot,
  paths,
  value,
  { beforeWrite = null } = {}
) => {
  const journal = normalizeJournal({
    version: 1,
    kind: 'gallery-lifecycle-publication',
    ...value
  });
  const existing = await readLifecyclePublication(projectRoot, paths);
  if (existing) {
    fail('GALLERY_LIFECYCLE_RECOVERY_REQUIRED', '图库生命周期存在待恢复操作', { status: 409 });
  }
  const created = await writeJsonImmutable(
    projectRoot,
    paths.lifecyclePublication,
    journal,
    { beforeWrite }
  );
  if (!created) {
    fail('GALLERY_LIFECYCLE_RECOVERY_REQUIRED', '图库生命周期写入所有权已被其他操作占用', {
      status: 409
    });
  }
  return journal;
};

export const completeLifecyclePublication = async (
  projectRoot,
  paths,
  deletionId,
  { beforeWrite = null } = {}
) => {
  const journal = await readLifecyclePublication(projectRoot, paths);
  if (!journal || journal.deletionId !== deletionId) {
    fail('GALLERY_LIFECYCLE_RECOVERY_REQUIRED', '图库生命周期恢复记录所有权不一致', {
      status: 409
    });
  }
  if (beforeWrite) await beforeWrite();
  await rm(paths.lifecyclePublication, { force: true });
  await syncGalleryDirectory(dirname(paths.lifecyclePublication));
};
