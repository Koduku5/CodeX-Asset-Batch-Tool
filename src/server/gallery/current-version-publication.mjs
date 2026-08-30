import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { installExclusivePublication } from '../../../engine/scripts/lib/exclusive-publication.mjs';
import { prepareCurrentPublicationCandidate } from './current-publication-candidate.mjs';
import { cleanupCurrentOwnedFile } from './current-publication-cleanup.mjs';
import {
  assertExpectedCurrentPng as assertExpectedPng,
  assertOneOfExpectedCurrentPng as assertOneOfExpectedPng,
  currentPublicationConflict as publicationConflict,
  matchesPreviousCurrentIdentity as matchesPreviousIdentity,
  optionalCurrentFileInfo as optionalInfo,
  readStableCurrentPng as readStablePng
} from './current-publication-images.mjs';
import {
  readCurrentPublicationJournal,
  removeCurrentPublicationJournal,
  writeCurrentPublicationJournal
} from './current-publication-journal.mjs';
import {
  committedCurrentOutputOwned,
  withOwnedCurrentOutput,
  withUnownedCurrentOutput
} from './current-publication-state.mjs';
import { moveFileNoReplace } from './exclusive-move.mjs';
import { GalleryServiceError, fail } from './errors.mjs';
import { readCurrentState } from './gallery-index.mjs';
import { storeCurrentOperation } from './current-version-operations.mjs';
import { syncGalleryDirectory, writeJsonAtomic } from './persistence.mjs';
import {
  fileIdentity,
  pngSnapshotsMatch,
  preparedIdentitySurvivesHardLink,
  sameFileAcrossPublicationRename,
  sameFileIdentity
} from './publication-identity.mjs';
import { assertSafePath, projectPath } from './path-safety.mjs';

const writeJournal = writeCurrentPublicationJournal;

const runCleanup = (
  projectRoot,
  paths,
  journal,
  { kind, sourceRelativePath, expectedIdentity, beforeWrite = null, maybeFault }
) => cleanupCurrentOwnedFile({
  projectRoot,
  journal,
  kind,
  sourceRelativePath,
  expectedIdentity,
  writeJournal: (next) => writeJournal(projectRoot, paths, next, beforeWrite),
  maybeFault
});

const readJournal = readCurrentPublicationJournal;
const removeJournal = removeCurrentPublicationJournal;

const persistRolledBackOutputOwnership = async (
  projectRoot,
  paths,
  journal,
  beforeWrite,
  maybeFault
) => {
  const currentState = await readCurrentState(projectRoot, paths);
  const target = projectPath(projectRoot, journal.targetPath).absolute;
  let restoredIdentity = null;
  try {
    const restored = await assertExpectedPng(
      projectRoot, target, journal.previous.snapshot, '回滚后的输出主图'
    );
    if (matchesPreviousIdentity(journal, restored.identity)) {
      restoredIdentity = restored.identity;
    }
  } catch (error) {
    if (!(error instanceof GalleryServiceError) || ![
      'GALLERY_CURRENT_OUTPUT_CONFLICT',
      'GALLERY_PATH_MISSING',
      'GALLERY_PATH_UNSAFE'
    ].includes(error.code)) throw error;
  }
  const recoveredState = restoredIdentity
    ? withOwnedCurrentOutput(
      currentState, journal.groupId, journal.previous.imageId, restoredIdentity
    )
    : withUnownedCurrentOutput(currentState, journal.groupId, journal.previous.imageId);
  await writeJsonAtomic(projectRoot, paths.current, recoveredState, { beforeWrite });
  await maybeFault('after_current_rollback_state_persist');
};

const rollbackJournal = async (
  projectRoot,
  paths,
  journal,
  beforeWrite = null,
  maybeFault = async () => {}
) => {
  const target = projectPath(projectRoot, journal.targetPath).absolute;
  const backup = projectPath(projectRoot, journal.backupPath).absolute;
  const candidate = projectPath(projectRoot, journal.candidatePath).absolute;
  const targetInfo = await optionalInfo(target);
  const detachDidNotCommit = journal.phase === 'backup_acquiring'
    && targetInfo?.isFile() && !targetInfo.isSymbolicLink()
    && sameFileIdentity(journal.previousIdentity, fileIdentity(targetInfo));
  if (targetInfo && !detachDidNotCommit) {
    let current = null;
    try {
      current = await readStablePng(projectRoot, target, { maybeFault });
    } catch (error) {
      if (!(error instanceof GalleryServiceError) || ![
        'GALLERY_CURRENT_OUTPUT_CONFLICT',
        'GALLERY_PATH_MISSING',
        'GALLERY_PATH_UNSAFE',
        'INVALID_GALLERY_IMAGE'
      ].includes(error.code)) throw error;
    }
    if (current && pngSnapshotsMatch(current.snapshot, journal.next.snapshot)) {
      const candidateInfo = await optionalInfo(candidate);
      if (!journal.publishedIdentity) {
        const exactMove = !candidateInfo
          && sameFileAcrossPublicationRename(journal.candidateIdentity, current.identity);
        const exactLink = candidateInfo
          && preparedIdentitySurvivesHardLink(
            journal.candidateIdentity,
            fileIdentity(candidateInfo)
          )
          && preparedIdentitySurvivesHardLink(fileIdentity(candidateInfo), current.identity);
        if (!exactMove && !exactLink) {
          current = null;
        } else {
          journal = {
            ...journal,
            phase: 'output_installed',
            publishedIdentity: current.identity
          };
          await writeJournal(projectRoot, paths, journal, beforeWrite);
        }
      } else if (!sameFileIdentity(journal.publishedIdentity, current.identity)
        && !candidateInfo
        && preparedIdentitySurvivesHardLink(journal.publishedIdentity, current.identity)
        && sameFileAcrossPublicationRename(journal.candidateIdentity, current.identity)) {
        journal = {
          ...journal,
          phase: 'output_installed',
          publishedIdentity: current.identity
        };
        await writeJournal(projectRoot, paths, journal, beforeWrite);
        await maybeFault('after_current_candidate_retire_identity_journaled');
      }
    }
    if (current && pngSnapshotsMatch(current.snapshot, journal.previous.snapshot)) {
      if (!matchesPreviousIdentity(journal, current.identity)) {
        current = null;
      }
    } else if (current && pngSnapshotsMatch(current.snapshot, journal.next.snapshot)
      && journal.publishedIdentity
      && sameFileIdentity(current.identity, journal.publishedIdentity)) {
      journal = await runCleanup(projectRoot, paths, journal, {
        kind: 'published',
        sourceRelativePath: journal.targetPath,
        expectedIdentity: journal.publishedIdentity,
        beforeWrite,
        maybeFault
      });
    }
  }
  if (detachDidNotCommit) {
    journal = await runCleanup(projectRoot, paths, journal, {
      kind: 'candidate',
      sourceRelativePath: journal.candidatePath,
      expectedIdentity: journal.candidateIdentity,
      beforeWrite,
      maybeFault
    });
    await persistRolledBackOutputOwnership(
      projectRoot, paths, journal, beforeWrite, maybeFault
    );
    await removeJournal(projectRoot, paths, journal.operationId);
    return;
  }
  if (!await optionalInfo(target)) {
    if (!await optionalInfo(backup)) {
      journal = await runCleanup(projectRoot, paths, journal, {
        kind: 'candidate',
        sourceRelativePath: journal.candidatePath,
        expectedIdentity: journal.candidateIdentity,
        beforeWrite,
        maybeFault
      });
      await persistRolledBackOutputOwnership(
        projectRoot, paths, journal, beforeWrite, maybeFault
      );
      await removeJournal(projectRoot, paths, journal.operationId);
      return;
    }
    const restored = await assertExpectedPng(
      projectRoot, backup, journal.previous.snapshot, '待恢复输出主图'
    );
    if (!matchesPreviousIdentity(journal, restored.identity)) {
      fail('GALLERY_CURRENT_RECOVERY_REQUIRED', '待恢复输出主图身份不一致', { status: 409 });
    }
    if (!journal.backupIdentity) {
      journal = { ...journal, phase: 'backup_moved', backupIdentity: restored.identity };
      await writeJournal(projectRoot, paths, journal, beforeWrite);
    }
    journal = { ...journal, phase: 'backup_restoring' };
    await writeJournal(projectRoot, paths, journal, beforeWrite);
    await moveFileNoReplace(backup, target, { expectedIdentity: restored.identity });
    await syncGalleryDirectory(dirname(target));
    await maybeFault('after_current_output_backup_restore_move_before_identity_journal', {
      targetPath: target
    });
    const restoredTarget = await assertExpectedPng(
      projectRoot, target, journal.previous.snapshot, '恢复后的输出主图'
    );
    if (!sameFileAcrossPublicationRename(restored.identity, restoredTarget.identity)) {
      fail('GALLERY_CURRENT_RECOVERY_REQUIRED', '恢复后的输出主图身份不一致', { status: 409 });
    }
    journal = { ...journal, phase: 'backup_restored' };
    await writeJournal(projectRoot, paths, journal, beforeWrite);
  } else if (await optionalInfo(backup)) {
    const redundant = await assertExpectedPng(
      projectRoot, backup, journal.previous.snapshot, '冗余输出主图备份'
    );
    if (!matchesPreviousIdentity(journal, redundant.identity)) {
      fail('GALLERY_CURRENT_RECOVERY_REQUIRED', '冗余输出主图备份身份不一致', { status: 409 });
    }
    journal = await runCleanup(projectRoot, paths, journal, {
      kind: 'backup',
      sourceRelativePath: journal.backupPath,
      expectedIdentity: redundant.identity,
      beforeWrite,
      maybeFault
    });
  }
  journal = await runCleanup(projectRoot, paths, journal, {
    kind: 'candidate',
    sourceRelativePath: journal.candidatePath,
    expectedIdentity: journal.candidateIdentity,
    beforeWrite,
    maybeFault
  });
  await persistRolledBackOutputOwnership(
    projectRoot, paths, journal, beforeWrite, maybeFault
  );
  await removeJournal(projectRoot, paths, journal.operationId);
};

export const recoverCurrentVersionPublication = async ({
  projectRoot,
  paths,
  beforeWrite = null,
  maybeFault = async () => {}
}) => {
  let journal = await readJournal(projectRoot, paths);
  if (!journal) return null;
  if (journal.cleanup) {
    journal = await runCleanup(projectRoot, paths, journal, {
      kind: journal.cleanup.kind,
      sourceRelativePath: journal.cleanup.sourcePath,
      expectedIdentity: journal.cleanup.expectedIdentity,
      beforeWrite
    });
  }
  if (beforeWrite) await beforeWrite();
  const current = await readCurrentState(projectRoot, paths);
  const currentVersionId = current?.currentByGroup?.[journal.groupId] ?? null;
  if (currentVersionId === journal.next.imageId) {
    const target = projectPath(projectRoot, journal.targetPath).absolute;
    const outputOwned = await committedCurrentOutputOwned(projectRoot, target, journal);
    const recoveredState = outputOwned
      ? withOwnedCurrentOutput(
        current, journal.groupId, journal.next.imageId, journal.publishedIdentity
      )
      : withUnownedCurrentOutput(current, journal.groupId, journal.next.imageId);
    await writeJsonAtomic(projectRoot, paths.current, recoveredState, { beforeWrite });
    await storeCurrentOperation(projectRoot, paths, {
      operationId: journal.operationId,
      imageId: journal.next.imageId,
      result: journal.result
    }, { beforeWrite });
    journal = await runCleanup(projectRoot, paths, journal, {
      kind: 'backup',
      sourceRelativePath: journal.backupPath,
      expectedIdentity: journal.backupIdentity,
      beforeWrite
    });
    journal = await runCleanup(projectRoot, paths, journal, {
      kind: 'candidate',
      sourceRelativePath: journal.candidatePath,
      expectedIdentity: journal.candidateIdentity,
      beforeWrite
    });
    await removeJournal(projectRoot, paths, journal.operationId);
    return Object.freeze({ status: 'committed', operationId: journal.operationId });
  }
  if (currentVersionId !== journal.previous.imageId) {
    fail('GALLERY_CURRENT_RECOVERY_REQUIRED', 'current 指针不属于待恢复事务', { status: 409 });
  }
  await rollbackJournal(projectRoot, paths, journal, beforeWrite, maybeFault);
  return Object.freeze({ status: 'rolled_back', operationId: journal.operationId });
};

export const publishCurrentVersion = async ({
  context,
  paths,
  groupId,
  operationId,
  previousReceipt,
  previousOutputIdentity,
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
  const token = `${basename(target.absolute)}.${operationId}.${randomUUID()}`;
  const candidate = join(dirname(target.absolute), `.${token}.gallery-current.tmp`);
  const backup = join(dirname(target.absolute), `.${token}.gallery-current.previous`);
  const candidateRelative = projectPath(projectRoot, targetRelativePath).relative
    .replace(/[^/]+$/u, `.${token}.gallery-current.tmp`);
  const backupRelative = projectPath(projectRoot, targetRelativePath).relative
    .replace(/[^/]+$/u, `.${token}.gallery-current.previous`);
  await maybeFault('before_current_output_initial_capture', {
    targetPath: target.absolute
  });
  const previous = await assertOneOfExpectedPng(
    projectRoot,
    target.absolute,
    allowExistingNextOutput
      ? [previousReceipt.source, nextReceipt.source]
      : [previousReceipt.source],
    '切换前输出主图'
  );
  if (!sameFileIdentity(previous.identity, previousOutputIdentity)) {
    fail('GALLERY_CURRENT_OUTPUT_CONFLICT', '切换前输出主图不再属于当前主图组', {
      status: 409
    });
  }
  await assertSafePath(projectRoot, blob.absolute, { type: 'file' });
  await assertExpectedPng(projectRoot, blob.absolute, nextReceipt.source, '所选图片版本 blob');
  if (await optionalInfo(candidate) || await optionalInfo(backup)) {
    fail('GALLERY_CURRENT_RECOVERY_REQUIRED', '设置当前主图候选或备份已存在', { status: 409 });
  }

  let journal = {
    version: 1,
    kind: 'gallery-current-publication',
    phase: 'candidate_reserving',
    operationId,
    groupId,
    targetPath: target.relative,
    candidatePath: candidateRelative,
    backupPath: backupRelative,
    candidateIdentity: null,
    previousIdentity: previous.identity,
    backupIdentity: null,
    publishedIdentity: null,
    cleanup: null,
    previous: { imageId: previousReceipt.imageId, snapshot: previous.snapshot },
    next: { imageId: nextReceipt.imageId, snapshot: nextReceipt.source },
    currentState,
    result
  };
  await writeJournal(projectRoot, paths, journal, beforeWrite);
  let currentPersisted = false;
  try {
    const prepared = await prepareCurrentPublicationCandidate({
      projectRoot,
      candidatePath: candidate,
      blobPath: blob.absolute,
      expectedSnapshot: nextReceipt.source,
      maybeFault
    });
    journal = { ...journal, phase: 'prepared', candidateIdentity: prepared.identity };
    await writeJournal(projectRoot, paths, journal, beforeWrite);
    journal = { ...journal, phase: 'backup_acquiring', backupIdentity: null };
    await writeJournal(projectRoot, paths, journal, beforeWrite);
    await maybeFault('before_current_output_backup_move', {
      targetPath: target.absolute,
      backupPath: backup
    });
    await moveFileNoReplace(target.absolute, backup, { expectedIdentity: previous.identity });
    await syncGalleryDirectory(dirname(target.absolute));
    await maybeFault('after_current_output_backup_move_before_identity_journal', {
      backupPath: backup
    });
    const detached = await assertExpectedPng(
      projectRoot, backup, previous.snapshot, '切换前输出主图备份'
    );
    if (!sameFileAcrossPublicationRename(previous.identity, detached.identity)) {
      fail('GALLERY_CURRENT_OUTPUT_CONFLICT', '切换前输出主图身份在备份时发生变化', {
        status: 409
      });
    }
    await maybeFault('after_output_detach');
    journal = { ...journal, phase: 'backup_moved', backupIdentity: detached.identity };
    await writeJournal(projectRoot, paths, journal, beforeWrite);
    const publicationMode = process.platform === 'win32' ? 'move' : 'link';
    if (publicationMode === 'move') {
      journal = { ...journal, phase: 'output_installing', publishedIdentity: null };
      await writeJournal(projectRoot, paths, journal, beforeWrite);
    }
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
      snapshotsMatch: pngSnapshotsMatch,
      fileIdentity,
      sameFileIdentity,
      sameFileAcrossPublicationRename,
      preparedIdentitySurvivesHardLink,
      moveFileNoReplace,
      lstat: (path) => lstat(path, { bigint: true }),
      unlinkSourceAnchored: async ({ sourcePath, expectedIdentity, syncDirectory }) => {
        journal = await runCleanup(projectRoot, paths, journal, {
          kind: 'candidate',
          sourceRelativePath: journal.candidatePath,
          expectedIdentity,
          beforeWrite,
          maybeFault
        });
        await syncDirectory(dirname(sourcePath));
      },
      retractPublishedTarget: async ({ targetIdentity, sourceMismatch }) => {
        if (sourceMismatch) return;
        journal = {
          ...journal,
          phase: 'output_installing',
          publishedIdentity: targetIdentity
        };
        await writeJournal(projectRoot, paths, journal, beforeWrite);
        journal = await runCleanup(projectRoot, paths, journal, {
          kind: 'published',
          sourceRelativePath: journal.targetPath,
          expectedIdentity: targetIdentity,
          beforeWrite,
          maybeFault
        });
      },
      syncDirectory: syncGalleryDirectory,
      conflict: publicationConflict,
      faultPayload: (payload) => payload,
      publicationMode,
      maybeFault: async (stage, payload) => {
        if (stage === 'after_namespace_install_before_target_identity_capture') {
          await maybeFault('after_current_output_namespace_install_before_target_identity_capture');
        } else if (stage === 'after_target_identity_capture_before_source_validation') {
          journal = {
            ...journal,
            phase: 'output_installing',
            publishedIdentity: payload.targetIdentity
          };
          await writeJournal(projectRoot, paths, journal, beforeWrite);
          await maybeFault('after_current_output_target_identity_journaled');
        } else if (stage === 'after_candidate_unlink') {
          journal = {
            ...journal,
            phase: 'output_installed',
            publishedIdentity: payload.targetIdentity
          };
          await writeJournal(projectRoot, paths, journal, beforeWrite);
          await maybeFault('after_current_candidate_retire_identity_journaled');
        } else if (stage === 'after_published_hash') {
          journal = {
            ...journal,
            phase: 'output_published',
            publishedIdentity: payload.targetIdentity
          };
          await writeJournal(projectRoot, paths, journal, beforeWrite);
        }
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
    const committedCurrentState = withOwnedCurrentOutput(
      currentState, groupId, nextReceipt.imageId, published.identity
    );
    journal = { ...journal, currentState: committedCurrentState };
    await writeJournal(projectRoot, paths, journal, beforeWrite);
    await maybeFault('after_output_publish');
    await maybeFault('before_current_persist');
    await writeJsonAtomic(projectRoot, paths.current, committedCurrentState, { beforeWrite });
    currentPersisted = true;
    journal = { ...journal, phase: 'current_persisted' };
    await writeJournal(projectRoot, paths, journal, beforeWrite);
    await maybeFault('after_current_persist');
    await storeCurrentOperation(projectRoot, paths, {
      operationId,
      imageId: nextReceipt.imageId,
      result
    }, { beforeWrite });
    await maybeFault('after_current_operation_receipt');
    journal = await runCleanup(projectRoot, paths, journal, {
      kind: 'backup',
      sourceRelativePath: journal.backupPath,
      expectedIdentity: detached.identity,
      beforeWrite,
      maybeFault
    });
    await removeJournal(projectRoot, paths, operationId);
    return result;
  } catch (error) {
    if (error?.simulateProcessCrash === true) throw error;
    if (!currentPersisted) {
      try {
        await recoverCurrentVersionPublication({ projectRoot, paths, beforeWrite, maybeFault });
      } catch (rollbackError) {
        if (rollbackError?.simulateProcessCrash === true) throw rollbackError;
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
