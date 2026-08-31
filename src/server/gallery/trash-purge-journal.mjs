import { lstat, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { IMAGE_ID_PATTERN } from './constants.mjs';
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
import { listSafeFiles, syncGalleryDirectory, writeJsonImmutable } from './persistence.mjs';
import { fileIdentity, sameFileIdentity, validFileIdentity } from './publication-identity.mjs';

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
    || !GALLERY_DELETION_ID_PATTERN.test(value.deletionId)) {
    fail('GALLERY_TRASH_PURGE_INVALID', '回收站永久清理日志无效', { status: 409 });
  }
  const receiptTargets = normalizeTargets(value.receiptTargets, true);
  const receiptImageIds = receiptTargets.map((target) => basename(target.path, '.json'));
  const purgedImageIds = value.purgedImageIds ?? receiptImageIds;
  if (!Array.isArray(purgedImageIds)
    || purgedImageIds.some((imageId) => !IMAGE_ID_PATTERN.test(imageId))
    || new Set(purgedImageIds).size !== purgedImageIds.length
    || receiptImageIds.some((imageId) => !purgedImageIds.includes(imageId))) {
    fail('GALLERY_TRASH_PURGE_INVALID', '回收站永久清理回执路径无效', { status: 409 });
  }
  return Object.freeze({
    version: 1,
    kind: 'gallery-trash-purge',
    deletionId: value.deletionId,
    tombstoneProjectionVersion: value.tombstoneProjectionVersion === 1 ? 1 : null,
    receiptTargets,
    purgedImageIds: Object.freeze([...purgedImageIds]),
    blobTargets: normalizeTargets(value.blobTargets, false),
    sourceTargets: normalizeTargets(value.sourceTargets, false),
    nextBindings: normalizeBindingState(value.nextBindings),
    nextTrash: normalizeTrashState(value.nextTrash)
  });
};

const journalPath = (paths, deletionId) => join(paths.trashPurges, `${deletionId}.json`);

const readJournal = async (projectRoot, target) => {
  const value = await readSafeJson(projectRoot, target, { optional: true });
  return value === null ? null : normalizeJournal(value);
};

const readJournals = async (projectRoot, paths) => {
  const files = await listSafeFiles(projectRoot, paths.trashPurges, { optional: true });
  const journals = [];
  for (const file of files.sort((left, right) => left.name.localeCompare(right.name))) {
    if (!file.name.endsWith('.json')) continue;
    const journal = await readJournal(projectRoot, file.path);
    if (file.name !== `${journal.deletionId}.json`) {
      fail('GALLERY_TRASH_PURGE_INVALID', '回收站永久清理日志文件名无效', { status: 409 });
    }
    journals.push(journal);
  }
  return journals;
};

export const beginTrashPurge = async (projectRoot, paths, value, { beforeWrite } = {}) => {
  const journal = normalizeJournal({
    ...value,
    version: 1,
    kind: 'gallery-trash-purge'
  });
  const target = journalPath(paths, journal.deletionId);
  if (await readJournal(projectRoot, target)) {
    fail('GALLERY_TRASH_PURGE_RECOVERY_REQUIRED', '当前回收站项目已有永久清理记录', {
      status: 409
    });
  }
  const created = await writeJsonImmutable(projectRoot, target, journal, { beforeWrite });
  if (!created) {
    fail('GALLERY_TRASH_PURGE_RECOVERY_REQUIRED', '永久清理记录命名空间已被占用', {
      status: 409
    });
  }
  return journal;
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

const assertRequiredTargetsAbsent = async (projectRoot, targets) => {
  for (const target of targets) {
    const location = projectPath(projectRoot, target.path);
    await assertSafePath(projectRoot, location.absolute, { mayBeMissing: true });
    try {
      await lstat(location.absolute, { bigint: true });
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw error;
    }
    fail('GALLERY_TRASH_PURGE_OWNERSHIP_CONFLICT',
      `回收站永久清理后回执命名空间被重新占用：${target.path}`, { status: 409 });
  }
};

export const recoverTrashPurge = async ({
  projectRoot,
  paths,
  beforeWrite,
  lifecycleFault = async () => {}
}) => {
  const journals = await readJournals(projectRoot, paths);
  const incompleteTombstones = journals.find((journal) => (
    journal.tombstoneProjectionVersion !== 1
  ));
  if (incompleteTombstones) {
    fail('GALLERY_TRASH_PURGE_TOMBSTONE_INCOMPLETE',
      `永久清理记录缺少完整版本墓碑：${incompleteTombstones.deletionId}`, { status: 409 });
  }
  const purgedImageIds = Object.freeze([...new Set(journals.flatMap((journal) => (
    journal.purgedImageIds
  )))]);
  let trash = normalizeTrashState(await readSafeJson(projectRoot, paths.trash, { optional: true }));
  let recovered = null;
  for (const journal of journals) {
    if (!trash.entries.some((entry) => entry.deletionId === journal.deletionId)) continue;
    for (const target of journal.receiptTargets) {
      await removeTarget({
        projectRoot,
        target,
        lifecycleFault,
        beforeStage: 'before_trash_purge_receipt_unlink',
        afterStage: 'after_trash_purge_receipt_delete'
      });
    }
    for (const target of journal.blobTargets) {
      await removeTarget({
        projectRoot,
        target,
        lifecycleFault,
        beforeStage: 'before_trash_purge_blob_unlink',
        afterStage: 'after_trash_purge_blob_delete'
      });
    }
    for (const target of journal.sourceTargets) {
      await removeTarget({
        projectRoot,
        target,
        lifecycleFault,
        beforeStage: 'before_trash_purge_source_unlink',
        afterStage: 'after_trash_purge_source_delete'
      });
    }
    await lifecycleFault('before_trash_purge_state_commit');
    await assertRequiredTargetsAbsent(projectRoot, journal.receiptTargets);
    await rm(paths.index, { force: true });
    await syncGalleryDirectory(dirname(paths.index));
    await writeBindingState(projectRoot, paths, journal.nextBindings, { beforeWrite });
    await lifecycleFault('after_trash_purge_binding_commit');
    await assertRequiredTargetsAbsent(projectRoot, journal.receiptTargets);
    await writeTrashState(projectRoot, paths, journal.nextTrash, { beforeWrite });
    trash = journal.nextTrash;
    await lifecycleFault('after_trash_purge_trash_commit');
    await lifecycleFault('after_trash_purge_state_commit');
    recovered = journal;
  }
  return Object.freeze({ recovered, purgedImageIds });
};
