import { constants as fsConstants } from 'node:fs';
import {
  copyFile,
  lstat,
  open,
  readFile,
  rename,
  rm,
  unlink
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { installExclusivePublication } from '../../../engine/scripts/lib/exclusive-publication.mjs';
import { GalleryServiceError, fail } from './errors.mjs';
import { readCurrentState } from './gallery-index.mjs';
import { storeCurrentOperation } from './current-version-operations.mjs';
import { syncGalleryDirectory, writeJsonAtomic } from './persistence.mjs';
import { inspectPng } from './png.mjs';
import { assertSafePath, projectPath, readSafeJson } from './path-safety.mjs';

const snapshotsMatch = (left, right) => left?.sha256 === right?.sha256
  && left?.size === right?.size
  && left?.width === right?.width
  && left?.height === right?.height;

const fileIdentity = (info) => Object.freeze({
  dev: info.dev,
  ino: info.ino,
  size: info.size,
  birthtimeMs: info.birthtimeMs,
  ctimeMs: info.ctimeMs,
  mtimeMs: info.mtimeMs
});

const sameFileIdentity = (left, right) => left?.dev === right?.dev
  && left?.ino === right?.ino
  && left?.size === right?.size
  && left?.birthtimeMs === right?.birthtimeMs
  && left?.ctimeMs === right?.ctimeMs
  && left?.mtimeMs === right?.mtimeMs;

const preparedIdentitySurvivesHardLink = (prepared, linked) => prepared?.dev === linked?.dev
  && prepared?.ino === linked?.ino
  && prepared?.size === linked?.size
  && prepared?.birthtimeMs === linked?.birthtimeMs
  && prepared?.mtimeMs === linked?.mtimeMs;

const sameFileAcrossRename = (before, after) => before?.dev === after?.dev
  && before?.ino === after?.ino
  && before?.size === after?.size
  && before?.birthtimeMs === after?.birthtimeMs
  && before?.mtimeMs === after?.mtimeMs;

const validFileIdentity = (value) => value && typeof value === 'object'
  && ['dev', 'ino', 'size', 'birthtimeMs', 'ctimeMs', 'mtimeMs']
    .every((key) => Number.isFinite(value[key]));

const matchesPreviousIdentity = (journal, identity) => Boolean(
  sameFileIdentity(journal.previousIdentity, identity)
    || sameFileAcrossRename(journal.previousIdentity, identity)
    || sameFileIdentity(journal.backupIdentity, identity)
    || sameFileAcrossRename(journal.backupIdentity, identity)
);

const optionalInfo = async (target) => {
  try {
    return await lstat(target);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
};

const readStablePng = async (projectRoot, target) => {
  await assertSafePath(projectRoot, target, { type: 'file' });
  const before = await lstat(target);
  if (!before.isFile() || before.isSymbolicLink()) {
    fail('GALLERY_CURRENT_OUTPUT_CONFLICT', '输出主图不是安全普通文件', { status: 409 });
  }
  const bytes = await readFile(target);
  const snapshot = inspectPng(bytes, { label: '输出主图' });
  const after = await lstat(target);
  if (!sameFileIdentity(fileIdentity(before), fileIdentity(after))) {
    fail('GALLERY_CURRENT_OUTPUT_CONFLICT', '输出主图在校验期间发生变化', { status: 409 });
  }
  return Object.freeze({ snapshot, identity: fileIdentity(after) });
};

const assertOneOfExpectedPng = async (projectRoot, target, expectedSnapshots, label) => {
  let stable;
  try {
    stable = await readStablePng(projectRoot, target);
  } catch (error) {
    if (error instanceof GalleryServiceError
      && ['INVALID_GALLERY_IMAGE', 'GALLERY_PATH_MISSING'].includes(error.code)) {
      fail('GALLERY_CURRENT_OUTPUT_CONFLICT', `${label}内容无效`, { status: 409, cause: error });
    }
    throw error;
  }
  if (!expectedSnapshots.some((expected) => snapshotsMatch(stable.snapshot, expected))) {
    fail('GALLERY_CURRENT_OUTPUT_CONFLICT', `${label} SHA-256 与图片版本身份不一致`, {
      status: 409
    });
  }
  return stable;
};

const assertExpectedPng = (projectRoot, target, expected, label) => assertOneOfExpectedPng(
  projectRoot, target, [expected], label
);

const removeOwned = async (projectRoot, target, expectedIdentity) => {
  const info = await optionalInfo(target);
  if (!info) return false;
  await assertSafePath(projectRoot, target, { type: 'file' });
  if (!info.isFile() || info.isSymbolicLink()
    || !sameFileIdentity(fileIdentity(info), expectedIdentity)) {
    fail('GALLERY_CURRENT_RECOVERY_REQUIRED', '设置当前主图的文件所有权发生冲突', {
      status: 409
    });
  }
  await unlink(target);
  await syncGalleryDirectory(dirname(target));
  return true;
};

const publicationConflict = (message) => new GalleryServiceError(
  'GALLERY_CURRENT_OUTPUT_CONFLICT',
  `输出主图 exclusive publication 冲突：${message}`,
  { status: 409 }
);

const writeJournal = async (projectRoot, paths, journal, beforeWrite) => {
  await writeJsonAtomic(projectRoot, paths.currentPublication, journal, { beforeWrite });
  return journal;
};

const readJournal = async (projectRoot, paths) => {
  const value = await readSafeJson(projectRoot, paths.currentPublication, { optional: true });
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || value.version !== 1 || value.kind !== 'gallery-current-publication'
    || typeof value.operationId !== 'string' || typeof value.targetPath !== 'string'
    || typeof value.candidatePath !== 'string' || typeof value.backupPath !== 'string'
    || !validFileIdentity(value.previousIdentity)
    || (value.backupIdentity !== null && !validFileIdentity(value.backupIdentity))
    || (value.publishedIdentity !== null && !validFileIdentity(value.publishedIdentity))
    || !value.previous || !value.next || !value.currentState || !value.result) {
    fail('GALLERY_CURRENT_RECOVERY_REQUIRED', '设置当前主图事务日志无效', { status: 409 });
  }
  return value;
};

const removeJournal = async (projectRoot, paths, operationId) => {
  const current = await readJournal(projectRoot, paths);
  if (current?.operationId !== operationId) {
    fail('GALLERY_CURRENT_RECOVERY_REQUIRED', '设置当前主图事务日志所有权不一致', {
      status: 409
    });
  }
  await rm(paths.currentPublication, { force: true });
  await syncGalleryDirectory(dirname(paths.currentPublication));
};

const cleanupCandidate = async (projectRoot, candidate, identity) => {
  if (!identity) return;
  await removeOwned(projectRoot, candidate, identity);
};

const rollbackJournal = async (projectRoot, paths, journal) => {
  const target = projectPath(projectRoot, journal.targetPath).absolute;
  const backup = projectPath(projectRoot, journal.backupPath).absolute;
  const candidate = projectPath(projectRoot, journal.candidatePath).absolute;
  const targetInfo = await optionalInfo(target);
  if (targetInfo) {
    const current = await readStablePng(projectRoot, target);
    if (snapshotsMatch(current.snapshot, journal.previous.snapshot)) {
      if (!matchesPreviousIdentity(journal, current.identity)) {
        fail('GALLERY_CURRENT_RECOVERY_REQUIRED', '已恢复输出主图不属于待回滚事务', {
          status: 409
        });
      }
    } else if (snapshotsMatch(current.snapshot, journal.next.snapshot)
      && journal.publishedIdentity
      && sameFileIdentity(current.identity, journal.publishedIdentity)) {
      await removeOwned(projectRoot, target, journal.publishedIdentity);
    } else {
      fail('GALLERY_CURRENT_RECOVERY_REQUIRED', '输出主图不再属于待回滚事务', { status: 409 });
    }
  }
  if (!await optionalInfo(target)) {
    const restored = await assertExpectedPng(
      projectRoot, backup, journal.previous.snapshot, '待恢复输出主图'
    );
    if (!matchesPreviousIdentity(journal, restored.identity)) {
      fail('GALLERY_CURRENT_RECOVERY_REQUIRED', '待恢复输出主图身份不一致', { status: 409 });
    }
    await rename(backup, target);
    await syncGalleryDirectory(dirname(target));
    await assertExpectedPng(projectRoot, target, journal.previous.snapshot, '恢复后的输出主图');
  } else if (await optionalInfo(backup)) {
    const redundant = await assertExpectedPng(
      projectRoot, backup, journal.previous.snapshot, '冗余输出主图备份'
    );
    if (!matchesPreviousIdentity(journal, redundant.identity)) {
      fail('GALLERY_CURRENT_RECOVERY_REQUIRED', '冗余输出主图备份身份不一致', { status: 409 });
    }
    await removeOwned(projectRoot, backup, redundant.identity);
  }
  await cleanupCandidate(projectRoot, candidate, journal.candidateIdentity);
  await removeJournal(projectRoot, paths, journal.operationId);
};

export const recoverCurrentVersionPublication = async ({
  projectRoot,
  paths,
  beforeWrite = null
}) => {
  const journal = await readJournal(projectRoot, paths);
  if (!journal) return null;
  if (beforeWrite) await beforeWrite();
  const current = await readCurrentState(projectRoot, paths);
  const currentVersionId = current?.currentByGroup?.[journal.groupId] ?? null;
  if (currentVersionId === journal.next.imageId) {
    const target = projectPath(projectRoot, journal.targetPath).absolute;
    const committed = await assertExpectedPng(
      projectRoot, target, journal.next.snapshot, '已提交输出主图'
    );
    if (!journal.publishedIdentity
      || !sameFileIdentity(committed.identity, journal.publishedIdentity)) {
      fail('GALLERY_CURRENT_RECOVERY_REQUIRED', '已提交输出主图身份不属于待恢复事务', {
        status: 409
      });
    }
    await storeCurrentOperation(projectRoot, paths, {
      operationId: journal.operationId,
      imageId: journal.next.imageId,
      result: journal.result
    }, { beforeWrite });
    const backup = projectPath(projectRoot, journal.backupPath).absolute;
    if (await optionalInfo(backup)) {
      await removeOwned(projectRoot, backup, journal.backupIdentity);
    }
    await cleanupCandidate(
      projectRoot,
      projectPath(projectRoot, journal.candidatePath).absolute,
      journal.candidateIdentity
    );
    await removeJournal(projectRoot, paths, journal.operationId);
    return Object.freeze({ status: 'committed', operationId: journal.operationId });
  }
  if (currentVersionId !== journal.previous.imageId) {
    fail('GALLERY_CURRENT_RECOVERY_REQUIRED', 'current 指针不属于待恢复事务', { status: 409 });
  }
  await rollbackJournal(projectRoot, paths, journal);
  return Object.freeze({ status: 'rolled_back', operationId: journal.operationId });
};

export const publishCurrentVersion = async ({
  context,
  paths,
  groupId,
  operationId,
  previousReceipt,
  nextReceipt,
  targetRelativePath,
  currentState,
  result,
  allowExistingNextOutput = false,
  beforeWrite = null,
  maybeFault = async () => {}
}) => {
  const projectRoot = context.projectRoot;
  const target = projectPath(projectRoot, targetRelativePath);
  const blob = projectPath(projectRoot, nextReceipt.blobPath);
  const token = `${basename(target.absolute)}.${operationId}`;
  const candidate = join(dirname(target.absolute), `.${token}.gallery-current.tmp`);
  const backup = join(dirname(target.absolute), `.${token}.gallery-current.previous`);
  const candidateRelative = projectPath(projectRoot, targetRelativePath).relative
    .replace(/[^/]+$/u, `.${token}.gallery-current.tmp`);
  const backupRelative = projectPath(projectRoot, targetRelativePath).relative
    .replace(/[^/]+$/u, `.${token}.gallery-current.previous`);
  const previous = await assertOneOfExpectedPng(
    projectRoot,
    target.absolute,
    allowExistingNextOutput
      ? [previousReceipt.source, nextReceipt.source]
      : [previousReceipt.source],
    '切换前输出主图'
  );
  await assertSafePath(projectRoot, blob.absolute, { type: 'file' });
  await assertExpectedPng(projectRoot, blob.absolute, nextReceipt.source, '所选图片版本 blob');
  if (await optionalInfo(candidate) || await optionalInfo(backup)) {
    fail('GALLERY_CURRENT_RECOVERY_REQUIRED', '设置当前主图候选或备份已存在', { status: 409 });
  }

  await copyFile(blob.absolute, candidate, fsConstants.COPYFILE_EXCL);
  await assertSafePath(projectRoot, candidate, { type: 'file' });
  let handle;
  try {
    handle = await open(candidate, 'r+');
    await handle.sync();
  } finally {
    await handle?.close().catch(() => {});
  }
  await syncGalleryDirectory(dirname(candidate));
  const prepared = await assertExpectedPng(
    projectRoot, candidate, nextReceipt.source, '输出主图发布候选'
  );
  let journal = {
    version: 1,
    kind: 'gallery-current-publication',
    phase: 'prepared',
    operationId,
    groupId,
    targetPath: target.relative,
    candidatePath: candidateRelative,
    backupPath: backupRelative,
    candidateIdentity: prepared.identity,
    previousIdentity: previous.identity,
    backupIdentity: null,
    publishedIdentity: null,
    previous: { imageId: previousReceipt.imageId, snapshot: previous.snapshot },
    next: { imageId: nextReceipt.imageId, snapshot: nextReceipt.source },
    currentState,
    result
  };
  await writeJournal(projectRoot, paths, journal, beforeWrite);
  let currentPersisted = false;
  try {
    if (beforeWrite) await beforeWrite();
    await rename(target.absolute, backup);
    await syncGalleryDirectory(dirname(target.absolute));
    const detached = await assertExpectedPng(
      projectRoot, backup, previous.snapshot, '切换前输出主图备份'
    );
    if (!sameFileAcrossRename(previous.identity, detached.identity)) {
      fail('GALLERY_CURRENT_OUTPUT_CONFLICT', '切换前输出主图身份在备份时发生变化', {
        status: 409
      });
    }
    await maybeFault('after_output_detach');
    journal = { ...journal, phase: 'output_detached', backupIdentity: detached.identity };
    await writeJournal(projectRoot, paths, journal, beforeWrite);
    await installExclusivePublication({
      root: projectRoot,
      sourcePath: candidate,
      targetPath: target.absolute,
      preparedIdentity: prepared.identity,
      expected: nextReceipt.source,
      assertSafePath: (root, path, { targetMayBeMissing }) => assertSafePath(
        root, path, { type: targetMayBeMissing ? null : 'file', mayBeMissing: targetMayBeMissing }
      ),
      readSnapshot: async (path) => (await readStablePng(projectRoot, path)).snapshot,
      snapshotsMatch,
      fileIdentity,
      sameFileIdentity,
      preparedIdentitySurvivesHardLink,
      unlinkSourceAnchored: async ({ sourcePath, expectedIdentity, syncDirectory }) => {
        await removeOwned(projectRoot, sourcePath, expectedIdentity);
        await syncDirectory(dirname(sourcePath));
      },
      syncDirectory: syncGalleryDirectory,
      conflict: publicationConflict,
      faultPayload: (payload) => payload,
      maybeFault: async (stage, payload) => {
        if (stage !== 'after_published_hash') return;
        journal = {
          ...journal,
          phase: 'output_published',
          publishedIdentity: payload.targetIdentity
        };
        await writeJournal(projectRoot, paths, journal, beforeWrite);
      }
    });
    const published = await assertExpectedPng(
      projectRoot, target.absolute, nextReceipt.source, '已发布输出主图'
    );
    if (!sameFileIdentity(published.identity, journal.publishedIdentity)) {
      fail('GALLERY_CURRENT_OUTPUT_CONFLICT', '已发布输出主图身份在事务登记后发生变化', {
        status: 409
      });
    }
    await maybeFault('after_output_publish');
    await maybeFault('before_current_persist');
    await writeJsonAtomic(projectRoot, paths.current, currentState, { beforeWrite });
    currentPersisted = true;
    journal = { ...journal, phase: 'current_persisted' };
    await writeJournal(projectRoot, paths, journal, beforeWrite);
    await maybeFault('after_current_persist');
    await storeCurrentOperation(projectRoot, paths, {
      operationId,
      imageId: nextReceipt.imageId,
      result
    }, { beforeWrite });
    await removeOwned(projectRoot, backup, detached.identity);
    await removeJournal(projectRoot, paths, operationId);
    return result;
  } catch (error) {
    if (error?.simulateProcessCrash === true) throw error;
    if (!currentPersisted) {
      try {
        await recoverCurrentVersionPublication({ projectRoot, paths, beforeWrite });
      } catch (rollbackError) {
        throw new GalleryServiceError(
          'GALLERY_CURRENT_RECOVERY_REQUIRED',
          '设置当前主图失败且无法精确回滚',
          { status: 409, cause: new AggregateError([error, rollbackError]) }
        );
      }
    }
    throw error;
  }
};
