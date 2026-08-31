import { lstat, rm } from 'node:fs/promises';
import { dirname } from 'node:path';

import { unlinkFileExact } from './exclusive-move.mjs';
import { fail } from './errors.mjs';
import { GALLERY_DELETION_ID_PATTERN } from './identity-contracts.mjs';
import {
  normalizeBindingState,
  normalizeTrashState,
  writeBindingState,
  writeTrashState
} from './lifecycle-state.mjs';
import { assertSafePath, normalizeProjectRelativePath, projectPath, readSafeJson } from './path-safety.mjs';
import { syncGalleryDirectory, writeJsonAtomic } from './persistence.mjs';
import { fileIdentity, sameFileIdentity, validFileIdentity } from './publication-identity.mjs';

const PHASES = Object.freeze([
  'prepared',
  'receipts_removed',
  'blobs_removed',
  'sources_removed',
  'state_committed'
]);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const normalizeTarget = (value, required) => {
  if (!isObject(value) || !validFileIdentity(value.identity)) {
    fail('GALLERY_TRASH_PURGE_INVALID', '回收站永久清理文件身份无效', { status: 409 });
  }
  return Object.freeze({
    path: normalizeProjectRelativePath(value.path),
    identity: Object.freeze({ ...value.identity }),
    required
  });
};

const normalizeTargets = (value, required) => {
  if (!Array.isArray(value)) {
    fail('GALLERY_TRASH_PURGE_INVALID', '回收站永久清理文件清单无效', { status: 409 });
  }
  const targets = value.map((target) => normalizeTarget(target, required));
  if (new Set(targets.map((target) => target.path)).size !== targets.length) {
    fail('GALLERY_TRASH_PURGE_INVALID', '回收站永久清理文件清单重复', { status: 409 });
  }
  return Object.freeze(targets);
};

const normalizeJournal = (value) => {
  if (!isObject(value)
    || value.version !== 1
    || value.kind !== 'gallery-trash-purge'
    || typeof value.deletionId !== 'string'
    || !GALLERY_DELETION_ID_PATTERN.test(value.deletionId)
    || !PHASES.includes(value.phase)) {
    fail('GALLERY_TRASH_PURGE_INVALID', '回收站永久清理日志无效', { status: 409 });
  }
  return Object.freeze({
    version: 1,
    kind: 'gallery-trash-purge',
    deletionId: value.deletionId,
    phase: value.phase,
    receiptTargets: normalizeTargets(value.receiptTargets, true),
    blobTargets: normalizeTargets(value.blobTargets, false),
    sourceTargets: normalizeTargets(value.sourceTargets, false),
    nextBindings: normalizeBindingState(value.nextBindings),
    nextTrash: normalizeTrashState(value.nextTrash)
  });
};

export const readTrashPurgeJournal = async (projectRoot, paths) => {
  const value = await readSafeJson(projectRoot, paths.trashPurge, { optional: true });
  return value === null ? null : normalizeJournal(value);
};

const writeJournal = async (projectRoot, paths, value, beforeWrite) => {
  const normalized = normalizeJournal(value);
  await writeJsonAtomic(projectRoot, paths.trashPurge, normalized, { beforeWrite });
  return normalized;
};

export const beginTrashPurge = async (projectRoot, paths, value, { beforeWrite } = {}) => {
  if (await readTrashPurgeJournal(projectRoot, paths)) {
    fail('GALLERY_TRASH_PURGE_RECOVERY_REQUIRED', '已有回收站永久清理事务等待恢复', {
      status: 409
    });
  }
  return writeJournal(projectRoot, paths, {
    ...value,
    version: 1,
    kind: 'gallery-trash-purge',
    phase: 'prepared'
  }, beforeWrite);
};

const removeTarget = async ({
  projectRoot,
  target,
  lifecycleFault,
  beforeStage = null,
  afterStage = null
}) => {
  const location = projectPath(projectRoot, target.path);
  await assertSafePath(projectRoot, location.absolute, { mayBeMissing: true });
  let current;
  try {
    current = fileIdentity(await lstat(location.absolute, { bigint: true }));
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
  if (!sameFileIdentity(current, target.identity)) {
    if (!target.required) return false;
    fail('GALLERY_TRASH_PURGE_OWNERSHIP_CONFLICT',
      `回收站永久清理回执已被其他写入者替换：${target.path}`, { status: 409 });
  }
  if (beforeStage) await lifecycleFault(beforeStage);
  try {
    await unlinkFileExact(location.absolute, {
      expectedIdentity: target.identity,
      root: projectRoot
    });
  } catch (error) {
    if (error?.code === 'ESOURCECHANGED' && !target.required) return false;
    if (error?.code === 'ESOURCECHANGED') {
      fail('GALLERY_TRASH_PURGE_OWNERSHIP_CONFLICT',
        `回收站永久清理回执在删除窗口被替换：${target.path}`, {
          status: 409,
          cause: error
        });
    }
    throw error;
  }
  await syncGalleryDirectory(dirname(location.absolute));
  if (afterStage) await lifecycleFault(afterStage);
  return true;
};

const phaseAtLeast = (journal, phase) => PHASES.indexOf(journal.phase) >= PHASES.indexOf(phase);

export const recoverTrashPurge = async ({
  projectRoot,
  paths,
  beforeWrite,
  lifecycleFault = async () => {}
}) => {
  let journal = await readTrashPurgeJournal(projectRoot, paths);
  if (!journal) return null;
  if (!phaseAtLeast(journal, 'receipts_removed')) {
    for (const target of journal.receiptTargets) {
      await removeTarget({
        projectRoot,
        target,
        lifecycleFault,
        beforeStage: 'before_trash_purge_receipt_unlink',
        afterStage: 'after_trash_purge_receipt_delete'
      });
    }
    journal = await writeJournal(projectRoot, paths, {
      ...journal,
      phase: 'receipts_removed'
    }, beforeWrite);
  }
  if (!phaseAtLeast(journal, 'blobs_removed')) {
    for (const target of journal.blobTargets) {
      await removeTarget({
        projectRoot,
        target,
        lifecycleFault,
        beforeStage: 'before_trash_purge_blob_unlink',
        afterStage: 'after_trash_purge_blob_delete'
      });
    }
    journal = await writeJournal(projectRoot, paths, {
      ...journal,
      phase: 'blobs_removed'
    }, beforeWrite);
  }
  if (!phaseAtLeast(journal, 'sources_removed')) {
    for (const target of journal.sourceTargets) {
      await removeTarget({ projectRoot, target, lifecycleFault });
    }
    journal = await writeJournal(projectRoot, paths, {
      ...journal,
      phase: 'sources_removed'
    }, beforeWrite);
  }
  if (!phaseAtLeast(journal, 'state_committed')) {
    await lifecycleFault('before_trash_purge_state_commit');
    await writeBindingState(projectRoot, paths, journal.nextBindings, { beforeWrite });
    await writeTrashState(projectRoot, paths, journal.nextTrash, { beforeWrite });
    journal = await writeJournal(projectRoot, paths, {
      ...journal,
      phase: 'state_committed'
    }, beforeWrite);
  }
  await lifecycleFault('after_trash_purge_state_commit');
  await rm(paths.index, { force: true });
  await syncGalleryDirectory(dirname(paths.index));
  await rm(paths.trashPurge, { force: true });
  await syncGalleryDirectory(dirname(paths.trashPurge));
  return journal;
};
