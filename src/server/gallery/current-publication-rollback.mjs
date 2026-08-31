import { dirname } from 'node:path';

import { retireCurrentPublicationCandidate } from './current-publication-candidate.mjs';
import { cleanupCurrentOwnedFile } from './current-publication-cleanup.mjs';
import {
  assertExpectedCurrentPng,
  matchesPreviousCurrentIdentity,
  optionalCurrentFileInfo,
  readStableCurrentPng
} from './current-publication-images.mjs';
import {
  removeCurrentPublicationJournal,
  writeCurrentPublicationJournal
} from './current-publication-journal.mjs';
import {
  withMissingCurrentOutput,
  withOwnedCurrentOutput,
  withUnownedCurrentOutput
} from './current-publication-state.mjs';
import { moveFileNoReplace } from './exclusive-move.mjs';
import { GalleryServiceError, fail } from './errors.mjs';
import { readCurrentState } from './gallery-index.mjs';
import { syncGalleryDirectory, writeJsonAtomic } from './persistence.mjs';
import {
  fileIdentity,
  pngSnapshotsMatch,
  preparedIdentitySurvivesHardLink,
  sameFileAcrossPublicationRename,
  sameFileIdentity
} from './publication-identity.mjs';
import { projectPath } from './path-safety.mjs';

export const runCurrentPublicationCleanup = async (
  projectRoot,
  paths,
  journal,
  { kind, sourceRelativePath, expectedIdentity, beforeWrite = null, maybeFault }
) => {
  const cleaned = await cleanupCurrentOwnedFile({
    projectRoot,
    journal,
    kind,
    sourceRelativePath,
    expectedIdentity,
    writeJournal: (next) => writeCurrentPublicationJournal(
      projectRoot, paths, next, beforeWrite
    ),
    maybeFault
  });
  if (kind === 'candidate') {
    await retireCurrentPublicationCandidate({ projectRoot, journal: cleaned, maybeFault });
  }
  return cleaned;
};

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
  let disposition = 'unowned';
  try {
    const restored = await readStableCurrentPng(projectRoot, target);
    if (pngSnapshotsMatch(restored.snapshot, journal.previous.snapshot)
      && matchesPreviousCurrentIdentity(journal, restored.identity)) {
      restoredIdentity = restored.identity;
      disposition = 'owned';
    }
  } catch (error) {
    if (!(error instanceof GalleryServiceError) || ![
      'GALLERY_CURRENT_OUTPUT_CONFLICT',
      'GALLERY_PATH_MISSING',
      'GALLERY_PATH_UNSAFE',
      'INVALID_GALLERY_IMAGE'
    ].includes(error.code)) throw error;
    if (error.code === 'GALLERY_PATH_MISSING') disposition = 'missing';
  }
  const recoveredState = disposition === 'owned'
    ? withOwnedCurrentOutput(
      currentState, journal.groupId, restoredIdentity
    )
    : disposition === 'missing'
      ? withMissingCurrentOutput(currentState, journal.groupId, journal.previous.imageId)
      : withUnownedCurrentOutput(currentState, journal.groupId, journal.previous.imageId);
  await writeJsonAtomic(projectRoot, paths.current, recoveredState, { beforeWrite });
  await maybeFault('after_current_rollback_state_persist');
};

export const rollbackCurrentPublication = async ({
  projectRoot,
  paths,
  journal,
  beforeWrite = null,
  maybeFault = async () => {}
}) => {
  const target = projectPath(projectRoot, journal.targetPath).absolute;
  const backup = projectPath(projectRoot, journal.backupPath).absolute;
  const candidate = projectPath(projectRoot, journal.candidatePath).absolute;
  const targetInfo = await optionalCurrentFileInfo(target);
  const detachDidNotCommit = journal.phase === 'backup_acquiring'
    && targetInfo?.isFile() && !targetInfo.isSymbolicLink()
    && sameFileIdentity(journal.previousIdentity, fileIdentity(targetInfo));
  if (targetInfo && !detachDidNotCommit) {
    let current = null;
    try {
      current = await readStableCurrentPng(projectRoot, target, { maybeFault });
    } catch (error) {
      if (!(error instanceof GalleryServiceError) || ![
        'GALLERY_CURRENT_OUTPUT_CONFLICT',
        'GALLERY_PATH_MISSING',
        'GALLERY_PATH_UNSAFE',
        'INVALID_GALLERY_IMAGE'
      ].includes(error.code)) throw error;
    }
    if (current && pngSnapshotsMatch(current.snapshot, journal.next.snapshot)) {
      if (!journal.publishedIdentity) {
        const exactMove = sameFileAcrossPublicationRename(
          journal.candidateIdentity,
          current.identity
        );
        const exactLink = preparedIdentitySurvivesHardLink(
          journal.candidateIdentity,
          current.identity
        );
        if (!exactMove && !exactLink) {
          current = null;
        } else {
          journal = {
            ...journal,
            phase: 'output_installed',
            publishedIdentity: current.identity
          };
          await writeCurrentPublicationJournal(projectRoot, paths, journal, beforeWrite);
        }
      } else if (!sameFileIdentity(journal.publishedIdentity, current.identity)
        && preparedIdentitySurvivesHardLink(journal.publishedIdentity, current.identity)
        && (sameFileAcrossPublicationRename(journal.candidateIdentity, current.identity)
          || preparedIdentitySurvivesHardLink(journal.candidateIdentity, current.identity))) {
        journal = {
          ...journal,
          phase: 'output_installed',
          publishedIdentity: current.identity
        };
        await writeCurrentPublicationJournal(projectRoot, paths, journal, beforeWrite);
        await maybeFault('after_current_candidate_retire_identity_journaled');
      }
    }
    if (current && pngSnapshotsMatch(current.snapshot, journal.previous.snapshot)) {
      if (!matchesPreviousCurrentIdentity(journal, current.identity)) current = null;
    } else if (current && pngSnapshotsMatch(current.snapshot, journal.next.snapshot)
      && journal.publishedIdentity
      && sameFileIdentity(current.identity, journal.publishedIdentity)) {
      journal = await runCurrentPublicationCleanup(projectRoot, paths, journal, {
        kind: 'published',
        sourceRelativePath: journal.targetPath,
        expectedIdentity: journal.publishedIdentity,
        beforeWrite,
        maybeFault
      });
    }
  }
  if (detachDidNotCommit) {
    journal = await runCurrentPublicationCleanup(projectRoot, paths, journal, {
      kind: 'candidate',
      sourceRelativePath: journal.candidatePath,
      expectedIdentity: journal.candidateIdentity,
      beforeWrite,
      maybeFault
    });
    await persistRolledBackOutputOwnership(
      projectRoot, paths, journal, beforeWrite, maybeFault
    );
    await removeCurrentPublicationJournal(
      projectRoot, paths, journal.operationId, { maybeFault }
    );
    return;
  }
  if (!await optionalCurrentFileInfo(target)) {
    if (!await optionalCurrentFileInfo(backup)) {
      journal = await runCurrentPublicationCleanup(projectRoot, paths, journal, {
        kind: 'candidate',
        sourceRelativePath: journal.candidatePath,
        expectedIdentity: journal.candidateIdentity,
        beforeWrite,
        maybeFault
      });
      await persistRolledBackOutputOwnership(
        projectRoot, paths, journal, beforeWrite, maybeFault
      );
      await removeCurrentPublicationJournal(
        projectRoot, paths, journal.operationId, { maybeFault }
      );
      return;
    }
    const restored = await assertExpectedCurrentPng(
      projectRoot, backup, journal.previous.snapshot, '待恢复输出主图'
    );
    if (!matchesPreviousCurrentIdentity(journal, restored.identity)) {
      fail('GALLERY_CURRENT_RECOVERY_REQUIRED', '待恢复输出主图身份不一致', { status: 409 });
    }
    if (!journal.backupIdentity) {
      journal = { ...journal, phase: 'backup_moved', backupIdentity: restored.identity };
      await writeCurrentPublicationJournal(projectRoot, paths, journal, beforeWrite);
    }
    journal = { ...journal, phase: 'backup_restoring' };
    await writeCurrentPublicationJournal(projectRoot, paths, journal, beforeWrite);
    await maybeFault('before_current_output_backup_restore_move', {
      targetPath: target,
      backupPath: backup
    });
    await moveFileNoReplace(backup, target, {
      expectedIdentity: restored.identity,
      root: projectRoot
    });
    await syncGalleryDirectory(dirname(target));
    await maybeFault('after_current_output_backup_restore_move_before_identity_journal', {
      targetPath: target
    });
    const restoredTarget = await assertExpectedCurrentPng(
      projectRoot, target, journal.previous.snapshot, '恢复后的输出主图'
    );
    if (!sameFileAcrossPublicationRename(restored.identity, restoredTarget.identity)) {
      fail('GALLERY_CURRENT_RECOVERY_REQUIRED', '恢复后的输出主图身份不一致', { status: 409 });
    }
    journal = { ...journal, phase: 'backup_restored' };
    await writeCurrentPublicationJournal(projectRoot, paths, journal, beforeWrite);
  } else {
    const redundantInfo = await optionalCurrentFileInfo(backup);
    const redundantIdentity = redundantInfo && redundantInfo.isFile()
      && !redundantInfo.isSymbolicLink()
      ? fileIdentity(redundantInfo)
      : null;
    if (redundantIdentity && matchesPreviousCurrentIdentity(journal, redundantIdentity)) {
      await maybeFault('after_current_redundant_backup_identity_capture_before_cleanup', {
        backupPath: backup,
        backupIdentity: redundantIdentity
      });
      let redundant = null;
      try {
        redundant = await assertExpectedCurrentPng(
          projectRoot, backup, journal.previous.snapshot, '冗余输出主图备份'
        );
      } catch (error) {
        if (!(error instanceof GalleryServiceError) || ![
          'GALLERY_CURRENT_OUTPUT_CONFLICT',
          'GALLERY_PATH_MISSING',
          'GALLERY_PATH_UNSAFE',
          'INVALID_GALLERY_IMAGE'
        ].includes(error.code)) throw error;
      }
      if (redundant && sameFileIdentity(redundantIdentity, redundant.identity)) {
        journal = await runCurrentPublicationCleanup(projectRoot, paths, journal, {
          kind: 'backup',
          sourceRelativePath: journal.backupPath,
          expectedIdentity: redundantIdentity,
          beforeWrite,
          maybeFault
        });
      }
    }
  }
  journal = await runCurrentPublicationCleanup(projectRoot, paths, journal, {
    kind: 'candidate',
    sourceRelativePath: journal.candidatePath,
    expectedIdentity: journal.candidateIdentity,
    beforeWrite,
    maybeFault
  });
  await persistRolledBackOutputOwnership(
    projectRoot, paths, journal, beforeWrite, maybeFault
  );
  await removeCurrentPublicationJournal(
    projectRoot, paths, journal.operationId, { maybeFault }
  );
};
