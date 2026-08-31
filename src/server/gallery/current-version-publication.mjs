import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { installExclusivePublication } from '../../../engine/scripts/lib/exclusive-publication.mjs';
import {
  prepareCurrentPublicationCandidate,
  recoverCurrentPublicationCandidate
} from './current-publication-candidate.mjs';
import {
  assertCurrentPublicationOutputOwned,
  persistCurrentPublicationPointer
} from './current-publication-commit.mjs';
import {
  assertExpectedCurrentPng as assertExpectedPng,
  assertOneOfExpectedCurrentPng as assertOneOfExpectedPng,
  currentPublicationConflict as publicationConflict,
  optionalCurrentFileInfo as optionalInfo,
  readStableCurrentPng as readStablePng
} from './current-publication-images.mjs';
import {
  readCurrentPublicationJournal,
  removeCurrentPublicationJournal,
  writeCurrentPublicationJournal
} from './current-publication-journal.mjs';
import {
  inspectCommittedCurrentOutput,
  withMissingCurrentOutput,
  withOwnedCurrentOutput,
  withUnownedCurrentOutput
} from './current-publication-state.mjs';
import {
  rollbackCurrentPublication,
  runCurrentPublicationCleanup
} from './current-publication-rollback.mjs';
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
const readJournal = readCurrentPublicationJournal;
const removeJournal = removeCurrentPublicationJournal;

export const recoverCurrentVersionPublication = async ({
  projectRoot,
  paths,
  beforeWrite = null,
  maybeFault = async () => {}
}) => {
  let journal = await readJournal(projectRoot, paths);
  if (!journal) return null;
  journal = await recoverCurrentPublicationCandidate({
    projectRoot,
    journal,
    writeJournal: (next) => writeJournal(projectRoot, paths, next, beforeWrite),
    maybeFault
  });
  if (journal.cleanup) {
    journal = await runCurrentPublicationCleanup(projectRoot, paths, journal, {
      kind: journal.cleanup.kind,
      sourceRelativePath: journal.cleanup.sourcePath,
      expectedIdentity: journal.cleanup.expectedIdentity,
      beforeWrite,
      maybeFault
    });
  }
  if (beforeWrite) await beforeWrite();
  const current = await readCurrentState(projectRoot, paths);
  const currentVersionId = current?.currentByGroup?.[journal.groupId] ?? null;
  if (currentVersionId === journal.next.imageId) {
    const target = projectPath(projectRoot, journal.targetPath).absolute;
    const output = await inspectCommittedCurrentOutput(projectRoot, target, journal);
    const recoveredState = output.disposition === 'owned'
      ? withOwnedCurrentOutput(
        current, journal.groupId, journal.publishedIdentity
      )
      : output.disposition === 'missing'
        ? withMissingCurrentOutput(current, journal.groupId, journal.next.imageId)
        : withUnownedCurrentOutput(current, journal.groupId, journal.next.imageId);
    await writeJsonAtomic(projectRoot, paths.current, recoveredState, { beforeWrite });
    await storeCurrentOperation(projectRoot, paths, {
      operationId: journal.operationId,
      imageId: journal.next.imageId,
      result: journal.result
    }, { beforeWrite });
    journal = await runCurrentPublicationCleanup(projectRoot, paths, journal, {
      kind: 'backup',
      sourceRelativePath: journal.backupPath,
      expectedIdentity: journal.backupIdentity,
      beforeWrite,
      maybeFault
    });
    journal = await runCurrentPublicationCleanup(projectRoot, paths, journal, {
      kind: 'candidate',
      sourceRelativePath: journal.candidatePath,
      expectedIdentity: journal.candidateIdentity,
      beforeWrite,
      maybeFault
    });
    await removeJournal(projectRoot, paths, journal.operationId, { maybeFault });
    return Object.freeze({ status: 'committed', operationId: journal.operationId });
  }
  if (currentVersionId !== journal.previous.imageId) {
    fail('GALLERY_CURRENT_RECOVERY_REQUIRED', 'current 指针不属于待恢复事务', { status: 409 });
  }
  await rollbackCurrentPublication({ projectRoot, paths, journal, beforeWrite, maybeFault });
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
  const candidatePrefix = `.${token}.gallery-current.candidate-`;
  const candidateContainerName = `${candidatePrefix}${randomUUID()}`;
  const candidate = join(dirname(target.absolute), candidateContainerName, 'candidate.png');
  const backup = join(dirname(target.absolute), `.${token}.gallery-current.previous`);
  const candidateRelative = projectPath(projectRoot, targetRelativePath).relative
    .replace(/[^/]+$/u, `${candidateContainerName}/candidate.png`);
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
    candidatePrefix,
    candidateIdentity: null,
    candidateOwnership: null,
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
      candidatePrefix,
      blobPath: blob.absolute,
      expectedSnapshot: nextReceipt.source,
      maybeFault
    });
    journal = {
      ...journal,
      phase: 'prepared',
      candidateIdentity: prepared.identity,
      candidateOwnership: prepared.ownership
    };
    await writeJournal(projectRoot, paths, journal, beforeWrite);
    journal = { ...journal, phase: 'backup_acquiring', backupIdentity: null };
    await writeJournal(projectRoot, paths, journal, beforeWrite);
    await maybeFault('before_current_output_backup_move', {
      targetPath: target.absolute,
      backupPath: backup
    });
    await moveFileNoReplace(target.absolute, backup, {
      expectedIdentity: previous.identity,
      root: projectRoot
    });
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
        journal = await runCurrentPublicationCleanup(projectRoot, paths, journal, {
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
        journal = await runCurrentPublicationCleanup(projectRoot, paths, journal, {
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
      currentState, groupId, published.identity
    );
    journal = await persistCurrentPublicationPointer({
      projectRoot,
      paths,
      journal,
      committedCurrentState,
      beforeWrite,
      maybeFault,
      writeJournal: (next) => writeJournal(projectRoot, paths, next, beforeWrite)
    });
    currentPersisted = true;
    await storeCurrentOperation(projectRoot, paths, {
      operationId,
      imageId: nextReceipt.imageId,
      result
    }, { beforeWrite });
    await maybeFault('after_current_operation_receipt');
    await assertCurrentPublicationOutputOwned({
      projectRoot,
      journal,
      label: 'current 操作回执后的输出主图'
    });
    journal = await runCurrentPublicationCleanup(projectRoot, paths, journal, {
      kind: 'backup',
      sourceRelativePath: journal.backupPath,
      expectedIdentity: detached.identity,
      beforeWrite,
      maybeFault
    });
    journal = await runCurrentPublicationCleanup(projectRoot, paths, journal, {
      kind: 'candidate',
      sourceRelativePath: journal.candidatePath,
      expectedIdentity: journal.candidateIdentity,
      beforeWrite,
      maybeFault
    });
    await assertCurrentPublicationOutputOwned({
      projectRoot,
      journal,
      label: 'current 清理完成后的输出主图'
    });
    await removeJournal(projectRoot, paths, operationId, { maybeFault });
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
