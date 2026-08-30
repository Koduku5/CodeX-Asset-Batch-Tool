import { rm } from 'node:fs/promises';
import { dirname } from 'node:path';

import { fail } from './errors.mjs';
import { GALLERY_DELETION_ID_PATTERN } from './identity-contracts.mjs';
import { IMAGE_ID_PATTERN } from './constants.mjs';
import { IMAGE_GROUP_ID_PATTERN } from './identity-contracts.mjs';
import { validFileIdentity } from './publication-identity.mjs';
import { syncGalleryDirectory, writeJsonAtomic, writeJsonImmutable } from './persistence.mjs';
import { readSafeJson } from './path-safety.mjs';

const validSnapshot = (value) => value && typeof value === 'object' && !Array.isArray(value)
  && typeof value.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(value.sha256)
  && Number.isInteger(value.size) && value.size > 0
  && Number.isInteger(value.width) && value.width > 0
  && Number.isInteger(value.height) && value.height > 0;

const normalizeOutputPublication = (value) => {
  if (value === null || value === undefined) return null;
  const previous = value.previous ?? null;
  const previousValid = previous === null || (
    previous && typeof previous === 'object' && !Array.isArray(previous)
    && validSnapshot(previous.snapshot) && validFileIdentity(previous.identity)
  );
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || value.kind !== 'replace'
    || !['copy', 'link'].includes(value.publicationMode)
    || ![
      'preparing',
      'resetting',
      'writing',
      'rewriting',
      'prepared',
      'backup_installing',
      'backup_installed',
      'detached',
      'installing',
      'installed',
      'retired',
      'published',
      'cleaned'
    ].includes(value.phase)
    || !IMAGE_GROUP_ID_PATTERN.test(value.groupId ?? '')
    || !['targetPath', 'candidatePath', 'backupPath'].every((key) => (
      typeof value[key] === 'string' && value[key].length > 0
    ))
    || (value.candidateIdentity !== null && !validFileIdentity(value.candidateIdentity))
    || (value.candidateReservationToken !== null
      && value.candidateReservationToken !== undefined
      && !/^[a-f0-9]{32}$/u.test(value.candidateReservationToken))
    || !previousValid
    || !value.next || typeof value.next !== 'object' || Array.isArray(value.next)
    || !IMAGE_ID_PATTERN.test(value.next.imageId ?? '')
    || typeof value.next.blobPath !== 'string' || value.next.blobPath.length < 1
    || !validSnapshot(value.next.snapshot)
    || (value.backupIdentity !== null && !validFileIdentity(value.backupIdentity))
    || (value.publishedIdentity !== null && !validFileIdentity(value.publishedIdentity))
    || (value.phase === 'preparing'
      && (value.candidateIdentity !== null
        || value.backupIdentity !== null
        || value.publishedIdentity !== null))
    || (value.phase === 'resetting'
      && (value.candidateIdentity !== null
        || value.candidateReservationToken === null
        || value.publishedIdentity !== null))
    || (!['preparing', 'resetting'].includes(value.phase) && value.candidateIdentity === null)
    || (value.phase === 'writing'
      && (value.backupIdentity !== null || value.publishedIdentity !== null))
    || (value.phase === 'rewriting' && value.publishedIdentity !== null)
    || (value.phase === 'rewriting'
      && previous !== null && value.backupIdentity === null)
    || (value.phase === 'prepared'
      && (value.backupIdentity !== null || value.publishedIdentity !== null))
    || (['backup_installing', 'backup_installed'].includes(value.phase)
      && (previous === null || value.backupIdentity === null || value.publishedIdentity !== null))
    || (['detached', 'installing', 'installed', 'retired', 'published', 'cleaned'].includes(value.phase)
      && previous !== null && value.backupIdentity === null)
    || (value.phase === 'detached' && value.publishedIdentity !== null)
    || (['installing', 'installed', 'retired', 'published', 'cleaned'].includes(value.phase)
      && value.publishedIdentity === null)) {
    fail('GALLERY_LIFECYCLE_RECOVERY_REQUIRED', '图库生命周期输出 publication 无效', {
      status: 409
    });
  }
  return Object.freeze({
    kind: 'replace',
    publicationMode: value.publicationMode,
    phase: value.phase,
    groupId: value.groupId,
    targetPath: value.targetPath,
    candidatePath: value.candidatePath,
    backupPath: value.backupPath,
    candidateIdentity: value.candidateIdentity === null
      ? null
      : Object.freeze({ ...value.candidateIdentity }),
    candidateReservationToken: value.candidateReservationToken ?? null,
    previous: previous === null ? null : Object.freeze({
      snapshot: Object.freeze({ ...previous.snapshot }),
      identity: Object.freeze({ ...previous.identity })
    }),
    next: Object.freeze({
      imageId: value.next.imageId,
      blobPath: value.next.blobPath,
      snapshot: Object.freeze({ ...value.next.snapshot })
    }),
    backupIdentity: value.backupIdentity === null
      ? null
      : Object.freeze({ ...value.backupIdentity }),
    publishedIdentity: value.publishedIdentity === null
      ? null
      : Object.freeze({ ...value.publishedIdentity })
  });
};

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
  const restore = value.restore ?? null;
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
  if ((value.operation === 'restore') !== (restore !== null)
    || (restore !== null && (
      !restore || typeof restore !== 'object' || Array.isArray(restore)
      || (restore.previousCurrentImageId !== null
        && !IMAGE_ID_PATTERN.test(restore.previousCurrentImageId ?? ''))
      || !restore.previousCurrentByGroup
      || typeof restore.previousCurrentByGroup !== 'object'
      || Array.isArray(restore.previousCurrentByGroup)
      || !Array.isArray(restore.restoredHistoryImageIds)
      || restore.restoredHistoryImageIds.some((imageId) => !IMAGE_ID_PATTERN.test(imageId ?? ''))
      || Object.entries(restore.previousCurrentByGroup).some(([groupId, imageId]) => (
        !IMAGE_GROUP_ID_PATTERN.test(groupId)
        || (imageId !== null && !IMAGE_ID_PATTERN.test(imageId ?? ''))
      ))
    ))) {
    fail('GALLERY_LIFECYCLE_RECOVERY_REQUIRED', '图库恢复 current 身份无效', { status: 409 });
  }
  return Object.freeze({
    version: 1,
    kind: 'gallery-lifecycle-publication',
    operation: value.operation,
    deletionId: value.deletionId,
    outputOwnershipByGroup: Object.freeze({ ...outputOwnershipByGroup }),
    restore: restore === null ? null : Object.freeze({
      previousCurrentImageId: restore.previousCurrentImageId,
      previousCurrentByGroup: Object.freeze({ ...restore.previousCurrentByGroup }),
      restoredHistoryImageIds: Object.freeze([...restore.restoredHistoryImageIds])
    }),
    output: normalizeOutputPublication(value.output)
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

export const updateLifecycleOutputPublication = async (
  projectRoot,
  paths,
  deletionId,
  output,
  { beforeWrite = null } = {}
) => {
  const journal = await readLifecyclePublication(projectRoot, paths);
  if (!journal || journal.deletionId !== deletionId) {
    fail('GALLERY_LIFECYCLE_RECOVERY_REQUIRED', '图库生命周期输出 publication 所有权不一致', {
      status: 409
    });
  }
  const next = normalizeJournal({ ...journal, output });
  await writeJsonAtomic(projectRoot, paths.lifecyclePublication, next, { beforeWrite });
  return next;
};
