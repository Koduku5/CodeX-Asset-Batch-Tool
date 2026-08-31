import { lstat } from 'node:fs/promises';
import { dirname } from 'node:path';

import { validCurrentCandidateOwnership } from './current-publication-candidate.mjs';
import { validCurrentCleanup } from './current-publication-cleanup.mjs';
import { unlinkFileExact } from './exclusive-move.mjs';
import { fail } from './errors.mjs';
import { syncGalleryDirectory, writeJsonAtomic } from './persistence.mjs';
import {
  fileIdentity,
  sameFileIdentity,
  validFileIdentity
} from './publication-identity.mjs';
import { readSafeJson } from './path-safety.mjs';

const CURRENT_PUBLICATION_PHASES = new Set([
  'candidate_reserving',
  'prepared',
  'backup_acquiring',
  'backup_moved',
  'backup_restoring',
  'backup_restored',
  'output_detached',
  'output_installing',
  'output_installed',
  'output_published',
  'current_persisting',
  'current_persisted'
]);

const validSnapshot = (value) => value && typeof value === 'object'
  && typeof value.sha256 === 'string'
  && Number.isFinite(value.size)
  && Number.isFinite(value.width)
  && Number.isFinite(value.height);

const validPhaseState = (value) => {
  const candidateReserved = value.phase === 'candidate_reserving';
  if (candidateReserved ? value.candidateIdentity !== null
    : !validFileIdentity(value.candidateIdentity)) return false;
  if (candidateReserved && (value.candidateOwnership ?? null) !== null) return false;
  if (!candidateReserved && value.candidatePrefix !== undefined
    && (value.candidateOwnership ?? null) === null) return false;
  const backupRequired = [
    'backup_moved', 'backup_restoring', 'backup_restored', 'output_detached',
    'output_installing', 'output_installed', 'output_published',
    'current_persisting', 'current_persisted'
  ].includes(value.phase);
  if (backupRequired ? !validFileIdentity(value.backupIdentity)
    : value.backupIdentity !== null) return false;
  const publishedRequired = [
    'output_installed', 'output_published', 'current_persisting', 'current_persisted'
  ]
    .includes(value.phase);
  if (publishedRequired && !validFileIdentity(value.publishedIdentity)) return false;
  const publishedOptional = [
    'output_installing', 'backup_restoring', 'backup_restored'
  ].includes(value.phase);
  if (!publishedRequired && value.publishedIdentity !== null
    && !(publishedOptional && validFileIdentity(value.publishedIdentity))) {
    return false;
  }
  return true;
};

export const writeCurrentPublicationJournal = async (
  projectRoot,
  paths,
  journal,
  beforeWrite = null
) => {
  await writeJsonAtomic(projectRoot, paths.currentPublication, journal, { beforeWrite });
  return journal;
};

export const readCurrentPublicationJournal = async (projectRoot, paths) => {
  const value = await readSafeJson(projectRoot, paths.currentPublication, { optional: true });
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || value.version !== 1 || value.kind !== 'gallery-current-publication'
    || !CURRENT_PUBLICATION_PHASES.has(value.phase)
    || typeof value.operationId !== 'string' || typeof value.targetPath !== 'string'
    || typeof value.candidatePath !== 'string' || typeof value.backupPath !== 'string'
    || (value.candidatePrefix !== undefined
      && (typeof value.candidatePrefix !== 'string' || !value.candidatePrefix))
    || !validCurrentCandidateOwnership(value.candidateOwnership ?? null)
    || typeof value.groupId !== 'string'
    || !validFileIdentity(value.previousIdentity)
    || (value.backupIdentity !== null && !validFileIdentity(value.backupIdentity))
    || (value.publishedIdentity !== null && !validFileIdentity(value.publishedIdentity))
    || !validCurrentCleanup(value.cleanup ?? null)
    || !validPhaseState(value)
    || typeof value.previous?.imageId !== 'string' || !validSnapshot(value.previous?.snapshot)
    || typeof value.next?.imageId !== 'string' || !validSnapshot(value.next?.snapshot)
    || !value.currentState || typeof value.currentState !== 'object'
    || !value.result || typeof value.result !== 'object') {
    fail('GALLERY_CURRENT_RECOVERY_REQUIRED', '设置当前主图事务日志无效', { status: 409 });
  }
  return value;
};

export const removeCurrentPublicationJournal = async (
  projectRoot,
  paths,
  operationId,
  { maybeFault = async () => {} } = {}
) => {
  const before = await lstat(paths.currentPublication, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink()) {
    fail('GALLERY_CURRENT_RECOVERY_REQUIRED', '设置当前主图事务日志不是安全普通文件', {
      status: 409
    });
  }
  await maybeFault('after_current_publication_journal_identity_capture_before_read', {
    journalPath: paths.currentPublication,
    journalIdentity: fileIdentity(before)
  });
  const current = await readCurrentPublicationJournal(projectRoot, paths);
  if (current === null) {
    await syncGalleryDirectory(dirname(paths.currentPublication));
    return;
  }
  await maybeFault('after_current_publication_journal_read_before_identity_revalidation', {
    journalPath: paths.currentPublication,
    journalIdentity: fileIdentity(before)
  });
  let after;
  try {
    after = await lstat(paths.currentPublication, { bigint: true });
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    await syncGalleryDirectory(dirname(paths.currentPublication));
    return;
  }
  if (!after.isFile() || after.isSymbolicLink()
    || !sameFileIdentity(fileIdentity(before), fileIdentity(after))) {
    fail('GALLERY_CURRENT_RECOVERY_REQUIRED', '设置当前主图事务日志在读取期间发生变化', {
      status: 409
    });
  }
  if (current?.operationId !== operationId) {
    fail('GALLERY_CURRENT_RECOVERY_REQUIRED', '设置当前主图事务日志所有权不一致', {
      status: 409
    });
  }
  await maybeFault('before_current_publication_journal_exact_delete', {
    journalPath: paths.currentPublication
  });
  try {
    await unlinkFileExact(paths.currentPublication, {
      expectedIdentity: fileIdentity(after),
      root: projectRoot
    });
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      fail('GALLERY_CURRENT_RECOVERY_REQUIRED', '设置当前主图事务日志无法按精确所有权删除', {
        status: 409,
        cause: error
      });
    }
  }
  await syncGalleryDirectory(dirname(paths.currentPublication));
};
