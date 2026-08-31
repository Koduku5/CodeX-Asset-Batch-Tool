import { dirname } from 'node:path';
import { lstat } from 'node:fs/promises';

import { fail } from './errors.mjs';
import { moveFileNoReplace, unlinkFileExact } from './exclusive-move.mjs';
import { syncGalleryDirectory } from './persistence.mjs';
import {
  fileIdentity,
  sameFileAcrossPublicationRename,
  sameFileIdentity,
  validFileIdentity
} from './publication-identity.mjs';
import { projectPath } from './path-safety.mjs';

const optionalInfo = async (path) => {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
};

export const validCurrentCleanup = (value) => value === null || Boolean(
  value && typeof value === 'object'
  && ['candidate', 'backup', 'published'].includes(value.kind)
  && ['acquiring', 'moved', 'retained'].includes(value.phase)
  && typeof value.sourcePath === 'string'
  && typeof value.discardPath === 'string'
  && validFileIdentity(value.expectedIdentity)
  && (['moved', 'retained'].includes(value.phase)
    ? validFileIdentity(value.movedIdentity)
    : value.movedIdentity === null)
);

const clearCleanup = async (journal, writeJournal) => {
  const cleared = { ...journal, cleanup: null };
  await writeJournal(cleared);
  return cleared;
};

export const cleanupCurrentOwnedFile = async ({
  projectRoot,
  journal,
  kind,
  sourceRelativePath,
  expectedIdentity,
  writeJournal,
  maybeFault = async () => {}
}) => {
  if (!expectedIdentity) return journal;
  let cleanup = journal.cleanup;
  if (cleanup && (cleanup.kind !== kind || cleanup.sourcePath !== sourceRelativePath)) {
    fail('GALLERY_CURRENT_RECOVERY_REQUIRED', '设置当前主图清理事务与待处理文件不一致', { status: 409 });
  }
  if (!cleanup) {
    const source = projectPath(projectRoot, sourceRelativePath);
    const sourceInfo = await optionalInfo(source.absolute);
    if (!sourceInfo) return journal;
    if (!sourceInfo.isFile() || sourceInfo.isSymbolicLink()
      || !sameFileIdentity(fileIdentity(sourceInfo), expectedIdentity)) {
      return journal;
    }
    cleanup = {
      kind,
      phase: 'acquiring',
      sourcePath: source.relative,
      discardPath: `${source.relative}.${journal.operationId}.${kind}.discard`,
      expectedIdentity,
      movedIdentity: null
    };
    journal = { ...journal, cleanup };
    await writeJournal(journal);
  }

  const source = projectPath(projectRoot, cleanup.sourcePath);
  const discard = projectPath(projectRoot, cleanup.discardPath);
  if (cleanup.phase === 'retained') {
    return clearCleanup(journal, writeJournal);
  }
  if (cleanup.phase === 'acquiring') {
    const [sourceInfo, discardInfo] = await Promise.all([
      optionalInfo(source.absolute),
      optionalInfo(discard.absolute)
    ]);
    if (discardInfo) {
      if (!discardInfo.isFile() || discardInfo.isSymbolicLink()
        || !sameFileAcrossPublicationRename(
          cleanup.expectedIdentity,
          fileIdentity(discardInfo)
        )) {
        const sourceStillOwned = sourceInfo?.isFile() && !sourceInfo.isSymbolicLink()
          && sameFileIdentity(fileIdentity(sourceInfo), cleanup.expectedIdentity);
        if (!sourceStillOwned) return clearCleanup(journal, writeJournal);
        fail('GALLERY_CURRENT_RECOVERY_REQUIRED', '设置当前主图清理命名空间被占用', {
          status: 409
        });
      }
    } else if (sourceInfo) {
      if (!sourceInfo.isFile() || sourceInfo.isSymbolicLink()
        || !sameFileIdentity(fileIdentity(sourceInfo), cleanup.expectedIdentity)) {
        return clearCleanup(journal, writeJournal);
      }
      await maybeFault('before_current_cleanup_move', {
        kind,
        sourcePath: source.absolute,
        discardPath: discard.absolute
      });
      try {
        await moveFileNoReplace(source.absolute, discard.absolute, {
          expectedIdentity: cleanup.expectedIdentity,
          root: projectRoot
        });
      } catch (error) {
        if (error?.code === 'ESOURCECHANGED') return clearCleanup(journal, writeJournal);
        throw error;
      }
      await syncGalleryDirectory(dirname(source.absolute));
      await maybeFault('after_current_cleanup_move_before_identity_journal', {
        kind,
        sourcePath: source.absolute,
        discardPath: discard.absolute
      });
    } else {
      return clearCleanup(journal, writeJournal);
    }
    const movedInfo = await optionalInfo(discard.absolute);
    if (!movedInfo || !movedInfo.isFile() || movedInfo.isSymbolicLink()) {
      fail('GALLERY_CURRENT_RECOVERY_REQUIRED', '设置当前主图清理对象丢失', { status: 409 });
    }
    const movedIdentity = fileIdentity(movedInfo);
    if (!sameFileAcrossPublicationRename(cleanup.expectedIdentity, movedIdentity)) {
      fail('GALLERY_CURRENT_RECOVERY_REQUIRED', '设置当前主图清理对象身份不一致', { status: 409 });
    }
    cleanup = { ...cleanup, phase: 'moved', movedIdentity };
    journal = { ...journal, cleanup };
    await writeJournal(journal);
  }

  const discardInfo = await optionalInfo(discard.absolute);
  if (discardInfo) {
    if (!discardInfo.isFile() || discardInfo.isSymbolicLink()
      || !sameFileIdentity(fileIdentity(discardInfo), cleanup.movedIdentity)) {
      return clearCleanup(journal, writeJournal);
    }
    await maybeFault('before_current_cleanup_exact_delete', {
      kind,
      discardPath: discard.absolute
    });
    try {
      await unlinkFileExact(discard.absolute, {
        expectedIdentity: cleanup.movedIdentity,
        root: projectRoot
      });
    } catch (error) {
      if (!['ENOENT', 'ENOTSUP', 'ESOURCECHANGED'].includes(error?.code)) throw error;
      if (error?.code === 'ENOTSUP') {
        // POSIX has no conditional unlink-by-file-id. Retaining the object in
        // its already acquired private namespace is safer than unlinking a
        // same-path replacement after a check/delete race.
        cleanup = { ...cleanup, phase: 'retained' };
        journal = { ...journal, cleanup };
        await writeJournal(journal);
        await maybeFault('after_current_cleanup_retained_before_journal_clear', {
          kind,
          discardPath: discard.absolute
        });
      }
      return clearCleanup(journal, writeJournal);
    }
    await syncGalleryDirectory(dirname(discard.absolute));
    await maybeFault('after_current_cleanup_delete_before_journal', { kind });
  }
  return clearCleanup(journal, writeJournal);
};
