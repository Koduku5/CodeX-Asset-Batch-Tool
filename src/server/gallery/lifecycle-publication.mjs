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

const validRetraction = (value) => value && typeof value === 'object' && !Array.isArray(value)
  && ['output', 'backup'].includes(value.kind)
  && ['prepared', 'acquiring', 'moved', 'restoring', 'deleted', 'restored'].includes(value.phase)
  && typeof value.targetPath === 'string' && value.targetPath.length > 0
  && typeof value.retractPath === 'string' && value.retractPath.length > 0
  && typeof value.sourcePath === 'string' && value.sourcePath.length > 0
  && ['delete', 'restore'].includes(value.disposition)
  && ['prepared', 'detached', 'abandoning'].includes(value.completionPhase)
  && typeof value.releaseCandidate === 'boolean'
  && validFileIdentity(value.identity)
  && (value.acquireIdentity === null || validFileIdentity(value.acquireIdentity))
  && (value.movedIdentity === null || validFileIdentity(value.movedIdentity))
  && (value.restoredIdentity === null || validFileIdentity(value.restoredIdentity))
  && (value.restorePath === null
    || (typeof value.restorePath === 'string' && value.restorePath.length > 0))
  && (value.phase === 'prepared'
    ? value.acquireIdentity === null
      && value.movedIdentity === null
      && value.restoredIdentity === null
      && value.restorePath === null
    : value.phase === 'acquiring'
      ? validFileIdentity(value.acquireIdentity)
        && value.movedIdentity === null
        && value.restoredIdentity === null
        && value.restorePath === null
      : value.phase === 'restoring'
        ? validFileIdentity(value.acquireIdentity)
          && validFileIdentity(value.movedIdentity)
          && value.restoredIdentity === null
          && typeof value.restorePath === 'string'
      : value.phase === 'restored'
        ? validFileIdentity(value.acquireIdentity)
          && validFileIdentity(value.movedIdentity)
          && validFileIdentity(value.restoredIdentity)
          && typeof value.restorePath === 'string'
        : validFileIdentity(value.acquireIdentity)
          && validFileIdentity(value.movedIdentity)
          && value.restoredIdentity === null
          && value.restorePath === null);

const validOwnedRemoval = (value) => value && typeof value === 'object' && !Array.isArray(value)
  && ['acquiring', 'moved', 'restored'].includes(value.phase)
  && typeof value.targetPath === 'string' && value.targetPath.length > 0
  && typeof value.acquisitionPath === 'string' && value.acquisitionPath.length > 0
  && validSnapshot(value.expectedSnapshot)
  && validFileIdentity(value.expectedIdentity)
  && validFileIdentity(value.acquireIdentity)
  && (value.acquiredIdentity === null || validFileIdentity(value.acquiredIdentity))
  && (value.restoredIdentity === null || validFileIdentity(value.restoredIdentity))
  && (value.phase === 'acquiring'
    ? value.acquiredIdentity === null && value.restoredIdentity === null
    : value.phase === 'moved'
      ? validFileIdentity(value.acquiredIdentity) && value.restoredIdentity === null
      : validFileIdentity(value.acquiredIdentity) && validFileIdentity(value.restoredIdentity));

const normalizeOutputPublication = (value) => {
  if (value === null || value === undefined) return null;
  const previous = value.previous ?? null;
  const retraction = value.retraction ?? null;
  const previousValid = previous === null || (
    previous && typeof previous === 'object' && !Array.isArray(previous)
    && validSnapshot(previous.snapshot) && validFileIdentity(previous.identity)
  );
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || value.kind !== 'replace'
    || !['copy', 'link', 'move'].includes(value.publicationMode)
    || ![
      'preparing',
      'resetting',
      'writing',
      'rewriting',
      'prepared',
      'backup_installing',
      'backup_installed',
      'detached',
      'abandoning',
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
    || (retraction !== null && !validRetraction(retraction))
    || (retraction?.kind === 'backup' && (
      value.phase !== 'backup_installing'
      || retraction.targetPath !== value.backupPath
      || value.backupIdentity === null
    ))
    || (retraction?.kind === 'output' && (
      value.phase !== 'installing'
      || retraction.targetPath !== value.targetPath
      || value.publishedIdentity === null
    ))
    || (value.phase === 'preparing'
      && (value.candidateIdentity !== null
        || value.backupIdentity !== null
        || value.publishedIdentity !== null))
    || (value.phase === 'resetting'
      && (value.candidateIdentity !== null
        || value.candidateReservationToken === null
        || value.publishedIdentity !== null))
    || (!['preparing', 'resetting', 'abandoning'].includes(value.phase)
      && value.candidateIdentity === null)
    || (value.phase === 'writing'
      && (value.backupIdentity !== null || value.publishedIdentity !== null))
    || (value.phase === 'rewriting' && value.publishedIdentity !== null)
    || (value.phase === 'rewriting'
      && previous !== null && value.backupIdentity === null)
    || (value.phase === 'prepared'
      && (value.backupIdentity !== null || value.publishedIdentity !== null))
    || (value.phase === 'backup_installing'
      && (previous === null || value.publishedIdentity !== null
        || (value.backupIdentity === null && value.publicationMode !== 'move')))
    || (value.phase === 'backup_installed'
      && (previous === null || value.backupIdentity === null || value.publishedIdentity !== null))
    || (['detached', 'installing', 'installed', 'retired', 'published', 'cleaned'].includes(value.phase)
      && previous !== null && value.backupIdentity === null)
    || (value.phase === 'detached' && value.publishedIdentity !== null)
    || (value.phase === 'abandoning' && value.publishedIdentity !== null)
    || (value.phase === 'installing'
      && value.publishedIdentity === null && value.publicationMode !== 'move')
    || (['installed', 'retired', 'published', 'cleaned'].includes(value.phase)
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
      : Object.freeze({ ...value.publishedIdentity }),
    retraction: retraction === null ? null : Object.freeze({
      kind: retraction.kind,
      phase: retraction.phase,
      targetPath: retraction.targetPath,
      retractPath: retraction.retractPath,
      sourcePath: retraction.sourcePath,
      disposition: retraction.disposition,
      completionPhase: retraction.completionPhase,
      releaseCandidate: retraction.releaseCandidate,
      identity: Object.freeze({ ...retraction.identity }),
      acquireIdentity: retraction.acquireIdentity === null
        ? null
        : Object.freeze({ ...retraction.acquireIdentity }),
      movedIdentity: retraction.movedIdentity === null
        ? null
        : Object.freeze({ ...retraction.movedIdentity }),
      restoredIdentity: retraction.restoredIdentity === null
        ? null
        : Object.freeze({ ...retraction.restoredIdentity }),
      restorePath: retraction.restorePath
    })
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
  const ownedRemoval = value.ownedRemoval ?? null;
  const restoreOutputPaths = restore?.outputByGroup ?? {};
  const restoreOutputIdentities = restore?.outputIdentityByGroup ?? {};
  const restoreUnownedOutputs = restore?.unownedOutputByGroup ?? {};
  const restoreMissingOutputs = restore?.missingOutputByGroup ?? {};
  const restoreUnownedSources = restore?.unownedSourceImageIds ?? [];
  const restoreApprovedImages = restore?.approvedImageIds ?? [];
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
  if ((ownedRemoval !== null && !validOwnedRemoval(ownedRemoval))
    || (value.operation === 'restore') !== (restore !== null)
    || (restore !== null && (
      !restore || typeof restore !== 'object' || Array.isArray(restore)
      || (restore.previousCurrentImageId !== null
        && !IMAGE_ID_PATTERN.test(restore.previousCurrentImageId ?? ''))
      || !restore.previousCurrentByGroup
      || typeof restore.previousCurrentByGroup !== 'object'
      || Array.isArray(restore.previousCurrentByGroup)
      || !Array.isArray(restore.restoredHistoryImageIds)
      || restore.restoredHistoryImageIds.some((imageId) => !IMAGE_ID_PATTERN.test(imageId ?? ''))
      || !restoreOutputPaths || typeof restoreOutputPaths !== 'object'
      || Array.isArray(restoreOutputPaths)
      || Object.entries(restoreOutputPaths).some(([groupId, outputPath]) => (
        !IMAGE_GROUP_ID_PATTERN.test(groupId)
        || typeof outputPath !== 'string' || outputPath.length === 0
        || !restore.previousCurrentByGroup[groupId]
      ))
      || !restoreOutputIdentities || typeof restoreOutputIdentities !== 'object'
      || Array.isArray(restoreOutputIdentities)
      || Object.entries(restoreOutputIdentities).some(([groupId, identity]) => (
        !IMAGE_GROUP_ID_PATTERN.test(groupId) || !validFileIdentity(identity)
      ))
      || !restoreUnownedOutputs || typeof restoreUnownedOutputs !== 'object'
      || Array.isArray(restoreUnownedOutputs)
      || Object.entries(restoreUnownedOutputs).some(([groupId, imageId]) => (
        !IMAGE_GROUP_ID_PATTERN.test(groupId) || !IMAGE_ID_PATTERN.test(imageId ?? '')
        || Object.hasOwn(restoreOutputIdentities, groupId)
        || Object.hasOwn(restoreMissingOutputs, groupId)
      ))
      || !restoreMissingOutputs || typeof restoreMissingOutputs !== 'object'
      || Array.isArray(restoreMissingOutputs)
      || Object.entries(restoreMissingOutputs).some(([groupId, imageId]) => (
        !IMAGE_GROUP_ID_PATTERN.test(groupId) || !IMAGE_ID_PATTERN.test(imageId ?? '')
        || Object.hasOwn(restoreOutputIdentities, groupId)
        || Object.hasOwn(restoreUnownedOutputs, groupId)
      ))
      || !Array.isArray(restoreUnownedSources)
      || restoreUnownedSources.some((imageId) => !IMAGE_ID_PATTERN.test(imageId ?? ''))
      || new Set(restoreUnownedSources).size !== restoreUnownedSources.length
      || !Array.isArray(restoreApprovedImages)
      || restoreApprovedImages.some((imageId) => !IMAGE_ID_PATTERN.test(imageId ?? ''))
      || new Set(restoreApprovedImages).size !== restoreApprovedImages.length
      || restoreApprovedImages.some((imageId) => !restoreUnownedSources.includes(imageId))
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
      outputByGroup: Object.freeze({ ...restoreOutputPaths }),
      restoredHistoryImageIds: Object.freeze([...restore.restoredHistoryImageIds]),
      outputIdentityByGroup: Object.freeze({ ...restoreOutputIdentities }),
      unownedOutputByGroup: Object.freeze({ ...restoreUnownedOutputs }),
      missingOutputByGroup: Object.freeze({ ...restoreMissingOutputs }),
      unownedSourceImageIds: Object.freeze([...restoreUnownedSources]),
      approvedImageIds: Object.freeze([...restoreApprovedImages])
    }),
    ownedRemoval: ownedRemoval === null ? null : Object.freeze({
      phase: ownedRemoval.phase,
      targetPath: ownedRemoval.targetPath,
      acquisitionPath: ownedRemoval.acquisitionPath,
      expectedSnapshot: Object.freeze({ ...ownedRemoval.expectedSnapshot }),
      expectedIdentity: Object.freeze({ ...ownedRemoval.expectedIdentity }),
      acquireIdentity: Object.freeze({ ...ownedRemoval.acquireIdentity }),
      acquiredIdentity: ownedRemoval.acquiredIdentity === null
        ? null
        : Object.freeze({ ...ownedRemoval.acquiredIdentity }),
      restoredIdentity: ownedRemoval.restoredIdentity === null
        ? null
        : Object.freeze({ ...ownedRemoval.restoredIdentity })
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

export const updateLifecycleOwnedRemoval = async (
  projectRoot,
  paths,
  deletionId,
  ownedRemoval,
  { beforeWrite = null } = {}
) => {
  const journal = await readLifecyclePublication(projectRoot, paths);
  if (!journal || journal.deletionId !== deletionId) {
    fail('GALLERY_LIFECYCLE_RECOVERY_REQUIRED', '图库文件删除子事务所有权不一致', {
      status: 409
    });
  }
  const next = normalizeJournal({ ...journal, ownedRemoval });
  await writeJsonAtomic(projectRoot, paths.lifecyclePublication, next, { beforeWrite });
  return next;
};

export const updateLifecycleRestoreDelivery = async (
  projectRoot,
  paths,
  deletionId,
  { outputIdentityByGroup, unownedOutputByGroup, missingOutputByGroup = {} },
  { beforeWrite = null } = {}
) => {
  const journal = await readLifecyclePublication(projectRoot, paths);
  if (!journal || journal.deletionId !== deletionId || journal.operation !== 'restore') {
    fail('GALLERY_LIFECYCLE_RECOVERY_REQUIRED', '图库恢复 delivery 状态所有权不一致', {
      status: 409
    });
  }
  const next = normalizeJournal({
    ...journal,
    restore: {
      ...journal.restore,
      outputIdentityByGroup,
      unownedOutputByGroup,
      missingOutputByGroup
    }
  });
  await writeJsonAtomic(projectRoot, paths.lifecyclePublication, next, { beforeWrite });
  return next;
};
