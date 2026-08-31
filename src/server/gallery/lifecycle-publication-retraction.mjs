import { lstat } from 'node:fs/promises';
import { dirname } from 'node:path';

import { fail } from './errors.mjs';
import { moveFileNoReplace } from './exclusive-move.mjs';
import { isGalleryFileMissing } from './file-errors.mjs';
import { updateLifecycleOutputPublication } from './lifecycle-publication.mjs';
import { syncGalleryDirectory } from './persistence.mjs';
import { projectPath } from './path-safety.mjs';
import {
  fileIdentity,
  sameFileAcrossPublicationRename,
  sameFileIdentity
} from './publication-identity.mjs';

const optionalIdentity = async (absolutePath) => {
  try {
    return fileIdentity(await lstat(absolutePath, { bigint: true }));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
};

const conflict = (message, cause = undefined) => {
  fail('GALLERY_DELETE_OUTPUT_CONFLICT', message, {
    status: 409,
    ...(cause === undefined ? {} : { cause })
  });
};

export const abandonLifecycleOutputPublication = async ({
  state,
  context,
  paths,
  deletionId,
  candidate,
  backup,
  removeOwnedPng,
  assertRootIdentityUnchanged
}) => {
  for (const owned of [
    ...(state.candidateIdentity ? [{
      path: candidate.relative,
      snapshot: state.next.snapshot,
      identity: state.candidateIdentity
    }] : []),
    ...(state.previous && state.backupIdentity ? [{
      path: backup.relative,
      snapshot: state.previous.snapshot,
      identity: state.backupIdentity
    }] : [])
  ]) {
    try {
      await removeOwnedPng(context, owned.path, owned.snapshot, owned.identity);
    } catch (error) {
      if (!isGalleryFileMissing(error)) throw error;
    }
  }
  await updateLifecycleOutputPublication(
    context.projectRoot,
    paths,
    deletionId,
    null,
    { beforeWrite: () => assertRootIdentityUnchanged(context) }
  );
};

const resetRetraction = async (state, persistState) => {
  const retraction = state.retraction;
  const exactMovedObject = sameFileAcrossPublicationRename(
    retraction.identity,
    retraction.movedIdentity
  );
  const restoredExternal = retraction.phase === 'restored' && !exactMovedObject;
  const phase = restoredExternal ? 'abandoning' : retraction.completionPhase;
  return persistState({
    ...state,
    phase,
    ...(retraction.kind === 'backup'
      && retraction.phase === 'restored'
      && exactMovedObject
      && state.previous
      ? { previous: { ...state.previous, identity: retraction.restoredIdentity } }
      : {}),
    ...(retraction.kind === 'backup'
      ? { backupIdentity: null }
      : { publishedIdentity: null }),
    ...(phase === 'abandoning' && retraction.completionPhase === 'abandoning'
      ? { previous: null }
      : {}),
    ...(retraction.releaseCandidate ? { candidateIdentity: null } : {}),
    retraction: null
  });
};

const abandonUnmovedRetraction = async (state, persistState) => persistState({
  ...state,
  phase: 'abandoning',
  ...(state.retraction.kind === 'backup'
    ? { backupIdentity: null }
    : { publishedIdentity: null }),
  retraction: null
});

export const replayLifecycleRetraction = async ({
  state,
  context,
  persistState,
  removeOwnedPng,
  assertRootIdentityUnchanged,
  lifecycleFault
}) => {
  if (!state.retraction) return state;
  let current = state;
  const target = projectPath(context.projectRoot, current.retraction.targetPath);
  const retract = projectPath(context.projectRoot, current.retraction.retractPath);
  const expectedSnapshot = current.retraction.kind === 'backup'
    ? current.previous.snapshot
    : current.next.snapshot;

  if (current.retraction.phase === 'prepared') {
    const [targetIdentity, retractIdentity] = await Promise.all([
      optionalIdentity(target.absolute),
      optionalIdentity(retract.absolute)
    ]);
    if (targetIdentity && retractIdentity) {
      conflict('publication 回撤的公开与私有命名空间同时被占用');
    }
    if (!targetIdentity && !retractIdentity) {
      return abandonUnmovedRetraction(current, persistState);
    }
    if (retractIdentity || !targetIdentity) {
      conflict('publication 回撤在取得 source 身份前发生未知 namespace 变化');
    }
    if (!sameFileIdentity(targetIdentity, current.retraction.identity)) {
      return abandonUnmovedRetraction(current, persistState);
    }
    current = await persistState({
      ...current,
      retraction: {
        ...current.retraction,
        phase: 'acquiring',
        acquireIdentity: targetIdentity
      }
    });
    await lifecycleFault('after_lifecycle_output_retract_acquire_journal');
  }

  if (current.retraction.phase === 'acquiring') {
    let [targetIdentity, retractIdentity] = await Promise.all([
      optionalIdentity(target.absolute),
      optionalIdentity(retract.absolute)
    ]);
    const recoveredExactMove = targetIdentity && retractIdentity
      && sameFileAcrossPublicationRename(
        current.retraction.acquireIdentity,
        retractIdentity
      );
    if (targetIdentity && retractIdentity) {
      if (!recoveredExactMove) {
        conflict('publication 回撤取得阶段的公开与私有命名空间同时被占用');
      }
    }
    if (recoveredExactMove) {
      // The exact source move committed before its phase write. A newly
      // recreated public namespace belongs to the concurrent writer; replay
      // advances only the journal-owned private object below.
    } else if (targetIdentity) {
      if (!sameFileIdentity(targetIdentity, current.retraction.acquireIdentity)) {
        return abandonUnmovedRetraction(current, persistState);
      }
      await assertRootIdentityUnchanged(context);
      await lifecycleFault('before_lifecycle_output_retract_move');
      targetIdentity = await optionalIdentity(target.absolute);
      if (!targetIdentity
        || !sameFileIdentity(targetIdentity, current.retraction.acquireIdentity)) {
        return abandonUnmovedRetraction(current, persistState);
      }
      try {
        await moveFileNoReplace(target.absolute, retract.absolute, {
          expectedIdentity: current.retraction.acquireIdentity,
          root: context.projectRoot
        });
      } catch (error) {
        if (error?.code === 'ESOURCECHANGED') {
          return abandonUnmovedRetraction(current, persistState);
        }
        if (error?.code === 'EEXIST') {
          conflict('publication 回撤私有命名空间已被占用', error);
        }
        throw error;
      }
      await syncGalleryDirectory(dirname(target.absolute));
      await lifecycleFault('after_lifecycle_output_retract_acquire_move_unjournaled');
      retractIdentity = await optionalIdentity(retract.absolute);
      if (!retractIdentity) conflict('publication 回撤移动后私有文件缺失');
    } else if (!retractIdentity) {
      conflict('publication 回撤取得阶段的两个命名空间同时缺失');
    }
    current = await persistState({
      ...current,
      retraction: {
        ...current.retraction,
        phase: 'moved',
        movedIdentity: retractIdentity
      }
    });
    await lifecycleFault('after_lifecycle_output_retract_move');
  }

  if (current.retraction.phase === 'moved') {
    const [targetIdentity, retractIdentity] = await Promise.all([
      optionalIdentity(target.absolute),
      optionalIdentity(retract.absolute)
    ]);
    const movedIdentity = current.retraction.movedIdentity;
    const exactMovedObject = sameFileAcrossPublicationRename(
      current.retraction.identity,
      movedIdentity
    );
    const shouldDelete = exactMovedObject && current.retraction.disposition === 'delete';
    const restorePath = exactMovedObject
      ? current.retraction.sourcePath
      : current.retraction.targetPath;
    if (retractIdentity) {
      if (!sameFileIdentity(retractIdentity, movedIdentity)) {
        conflict('publication 回撤私有文件身份发生变化');
      }
      if (shouldDelete) {
        const removed = await removeOwnedPng(
          context,
          retract.relative,
          expectedSnapshot,
          movedIdentity
        );
        if (!removed) conflict('publication 回撤私有文件不再属于当前事务');
        await lifecycleFault('after_lifecycle_output_retract_delete');
        current = await persistState({
          ...current,
          retraction: { ...current.retraction, phase: 'deleted' }
        });
      } else {
        current = await persistState({
          ...current,
          retraction: {
            ...current.retraction,
            phase: 'restoring',
            restorePath
          }
        });
        await lifecycleFault('after_lifecycle_output_retract_restore_journal');
      }
    } else if (shouldDelete && (!targetIdentity
      || !sameFileAcrossPublicationRename(movedIdentity, targetIdentity))) {
      await removeOwnedPng(
        context,
        retract.relative,
        expectedSnapshot,
        movedIdentity
      );
      current = await persistState({
        ...current,
        retraction: { ...current.retraction, phase: 'deleted', restorePath: null }
      });
    } else {
      const destination = projectPath(context.projectRoot, restorePath);
      const restoredIdentity = await optionalIdentity(destination.absolute);
      if (targetIdentity && restorePath !== current.retraction.targetPath) {
        conflict('publication 回撤恢复后原 target 被其他写入者占用');
      }
      if (!restoredIdentity
        || !sameFileAcrossPublicationRename(movedIdentity, restoredIdentity)) {
        conflict('publication 回撤命名空间无法按 journal 身份恢复');
      }
      current = await persistState({
        ...current,
        retraction: {
          ...current.retraction,
          phase: 'restored',
          restorePath,
          restoredIdentity
        }
      });
    }
  }

  if (current.retraction.phase === 'restoring') {
    const destination = projectPath(context.projectRoot, current.retraction.restorePath);
    const [retractIdentity, destinationIdentity] = await Promise.all([
      optionalIdentity(retract.absolute),
      optionalIdentity(destination.absolute)
    ]);
    if (retractIdentity && destinationIdentity) {
      if (!sameFileIdentity(retractIdentity, current.retraction.movedIdentity)) {
        conflict('publication 回撤恢复 source 身份发生变化');
      }
      const removed = await removeOwnedPng(
        context,
        retract.relative,
        expectedSnapshot,
        current.retraction.movedIdentity
      );
      if (!removed) conflict('publication 回撤无法清理被外部目标阻挡的精确私有文件');
      current = await persistState({
        ...current,
        retraction: { ...current.retraction, phase: 'deleted', restorePath: null }
      });
    }
    if (current.retraction.phase === 'restoring' && retractIdentity) {
      if (!sameFileIdentity(retractIdentity, current.retraction.movedIdentity)) {
        conflict('publication 回撤恢复 source 身份发生变化');
      }
      await assertRootIdentityUnchanged(context);
      await lifecycleFault('before_lifecycle_output_retract_restore');
      const beforeRestore = await optionalIdentity(retract.absolute);
      if (!beforeRestore
        || !sameFileIdentity(beforeRestore, current.retraction.movedIdentity)) {
        conflict('publication 回撤恢复边界的 source 身份发生变化');
      }
      try {
        await moveFileNoReplace(retract.absolute, destination.absolute, {
          expectedIdentity: current.retraction.movedIdentity,
          root: context.projectRoot
        });
      } catch (error) {
        if (error?.code === 'ESOURCECHANGED') {
          conflict('publication 回撤恢复 source 在原子移动边界发生变化', error);
        }
        if (error?.code === 'EEXIST') {
          conflict('publication 回撤恢复目标已被占用', error);
        }
        throw error;
      }
      await syncGalleryDirectory(dirname(destination.absolute));
      await lifecycleFault('after_lifecycle_output_retract_restore');
    } else if (current.retraction.phase === 'restoring' && !destinationIdentity) {
      conflict('publication 回撤恢复阶段的两个命名空间同时缺失');
    }
    if (current.retraction.phase === 'restoring') {
      const restoredIdentity = await optionalIdentity(destination.absolute);
      if (!restoredIdentity
        || !sameFileAcrossPublicationRename(
          current.retraction.movedIdentity,
          restoredIdentity
        )) {
        conflict('publication 回撤恢复后的文件身份发生变化');
      }
      current = await persistState({
        ...current,
        retraction: {
          ...current.retraction,
          phase: 'restored',
          restoredIdentity
        }
      });
    }
  }

  if (current.retraction.phase === 'deleted') {
    if (await optionalIdentity(retract.absolute)) {
      conflict('已删除的 publication 回撤私有命名空间重新出现');
    }
    current = await resetRetraction(current, persistState);
  } else if (current.retraction.phase === 'restored') {
    const destination = projectPath(context.projectRoot, current.retraction.restorePath);
    const [destinationIdentity, retractIdentity] = await Promise.all([
      optionalIdentity(destination.absolute),
      optionalIdentity(retract.absolute)
    ]);
    if (retractIdentity || !destinationIdentity
      || !sameFileIdentity(current.retraction.restoredIdentity, destinationIdentity)) {
      conflict('已还原的并发写入者文件身份不再匹配 journal');
    }
    current = await resetRetraction(current, persistState);
  }
  return current;
};

export const beginLifecycleRetraction = async ({
  state,
  kind,
  targetPath,
  retractPath,
  sourcePath,
  targetIdentity,
  disposition = kind === 'backup' ? 'restore' : 'delete',
  completionPhase = kind === 'backup' ? 'prepared' : 'detached',
  releaseCandidate = false,
  context,
  persistState,
  removeOwnedPng,
  assertRootIdentityUnchanged,
  lifecycleFault
}) => {
  let current = state;
  if (!current.retraction) {
    current = await persistState({
      ...current,
      phase: kind === 'backup' ? 'backup_installing' : 'installing',
      ...(kind === 'backup'
        ? { backupIdentity: targetIdentity }
        : { publishedIdentity: targetIdentity }),
      retraction: {
        kind,
        phase: 'prepared',
        targetPath,
        retractPath,
        sourcePath,
        disposition,
        completionPhase,
        releaseCandidate,
        identity: targetIdentity,
        acquireIdentity: null,
        movedIdentity: null,
        restoredIdentity: null,
        restorePath: null
      }
    });
    await lifecycleFault('after_lifecycle_output_retract_journal');
  }
  return replayLifecycleRetraction({
    state: current,
    context,
    persistState,
    removeOwnedPng,
    assertRootIdentityUnchanged,
    lifecycleFault
  });
};
