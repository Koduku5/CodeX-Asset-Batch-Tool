import { lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import {
  classifyTransientPipelineLockOwner,
  readPipelineLock,
  releasePipelineLockIfPresent
} from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import { fail, screenplayPipelinePaths } from './contracts.mjs';
import { readMergeBlocks } from './first-merge-block-state.mjs';
import { inspectScreenplayPipelineState } from './state-store.mjs';
import {
  readScreenplayRun,
  reconcileCompletedScreenplayCompletionRepair,
  reconcileScreenplayCompletion,
  recordScreenplayCancelInterruptions,
  requestScreenplayCancel
} from './run-control.mjs';
import { deregisterScreenplaySchedulerProject } from './scheduler-state.mjs';

const waitForDeletionBarrier = () => new Promise((resolve) => setTimeout(resolve, 25));
const ADMISSION_LOCK_FILE = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.json$/u;
const ADMISSION_LOCK_KIND = /^screenplay_(?:episode|merge|review|world|production_notes_stage|production_note|excel)_admission$/u;
const LOCK_UUID = '[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}';
const ADMISSION_LOCK_PUBLISH_FILE = new RegExp(
  `^(?<base>\\.pipeline\\.mutation\\.lock|${LOCK_UUID}\\.json)\\.publish-(?<processId>[1-9][0-9]*)-${LOCK_UUID}\\.tmp$`,
  'u'
);
const ADMISSION_LOCK_STALE_FILE = new RegExp(
  `^(?<base>\\.pipeline\\.mutation\\.lock|${LOCK_UUID}\\.json)\\.stale\\.(?<token>${LOCK_UUID})\\.${LOCK_UUID}$`,
  'u'
);

const validAdmissionLock = (lock, { mutationGuard = false } = {}) => (
  lock?.protocolVersion === 2
  && lock.leaseMode === 'transient'
  && typeof lock.token === 'string' && lock.token
  && (mutationGuard ? lock.kind === 'lock_mutation' : ADMISSION_LOCK_KIND.test(lock.kind ?? ''))
);

const inspectAdmissionTransientArtifact = async (lockDirectory, entry) => {
  const publish = ADMISSION_LOCK_PUBLISH_FILE.exec(entry.name);
  const stale = publish === null ? ADMISSION_LOCK_STALE_FILE.exec(entry.name) : null;
  if (publish === null && stale === null) return null;
  if (!entry.isFile() || entry.isSymbolicLink()) {
    fail(
      'SCREENPLAY_DELETE_QUIESCENCE_INVALID',
      '剧本 run admission lock 临时条目不是普通文件，禁止删除项目'
    );
  }
  const match = publish ?? stale;
  const target = join(lockDirectory, entry.name);
  let lock;
  try {
    lock = await readPipelineLock(target);
  } catch {
    // A publisher can be observed between exclusive create and its final
    // fsynced JSON write. Without complete owner identity it is not safe to
    // distinguish that live candidate from a crash remnant.
    if (publish !== null) return true;
    fail(
      'SCREENPLAY_DELETE_QUIESCENCE_INVALID',
      '剧本 run admission lock 隔离条目损坏，禁止删除项目'
    );
  }
  if (lock === null) return true;
  const mutationGuard = match.groups.base === '.pipeline.mutation.lock';
  if (!validAdmissionLock(lock, { mutationGuard })) {
    if (publish !== null) return true;
    fail(
      'SCREENPLAY_DELETE_QUIESCENCE_INVALID',
      '剧本 run admission lock 隔离条目无法证明所有权，禁止删除项目'
    );
  }
  if (stale !== null) {
    if (lock.token !== stale.groups.token) {
      fail(
        'SCREENPLAY_DELETE_QUIESCENCE_INVALID',
        '剧本 run admission lock 隔离条目令牌不匹配，禁止删除项目'
      );
    }
    // quarantineStaleLock never restores a .stale file. Once its exact
    // token-bound rename is visible, the artifact is non-authoritative even
    // if the reaper that performed the rename crashed before unlinking it.
    await rm(target, { force: true });
    return true;
  }
  if (Number(publish.groups.processId) !== lock.processId) return true;
  const owner = await classifyTransientPipelineLockOwner(lock);
  if (owner === 'dead' || owner === 'identity_mismatch') {
    await rm(target, { force: true });
  }
  return true;
};

const inspectPersistentDeletionBarrier = async (projectRoot) => {
  const paths = screenplayPipelinePaths(projectRoot);
  const directoryInfo = await lstat(paths.screenplayRunCallLocks).catch((error) => {
    if (error?.code === 'ENOENT') return null;
    throw error;
  });
  let pending = false;
  if (directoryInfo !== null) {
    if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) {
      fail(
        'SCREENPLAY_DELETE_QUIESCENCE_INVALID',
        '剧本 run admission lock 目录损坏，禁止将未知状态视为已终止'
      );
    }
    const entries = await readdir(paths.screenplayRunCallLocks, { withFileTypes: true });
    if (entries.length > 1024) {
      fail('SCREENPLAY_DELETE_QUIESCENCE_INVALID', '剧本 run admission lock 数量超过安全上限');
    }
    for (const entry of entries) {
      const mutationGuard = entry.name === '.pipeline.mutation.lock';
      const transientPending = await inspectAdmissionTransientArtifact(
        paths.screenplayRunCallLocks,
        entry
      );
      if (transientPending !== null) {
        pending ||= transientPending;
        continue;
      }
      if ((!mutationGuard && !ADMISSION_LOCK_FILE.test(entry.name))
        || !entry.isFile() || entry.isSymbolicLink()) {
        fail(
          'SCREENPLAY_DELETE_QUIESCENCE_INVALID',
          '剧本 run admission lock 目录包含未知或不安全条目'
        );
      }
      const target = join(paths.screenplayRunCallLocks, entry.name);
      const lock = await readPipelineLock(target);
      if (lock === null) continue;
      if (!validAdmissionLock(lock, { mutationGuard })) {
        fail(
          'SCREENPLAY_DELETE_QUIESCENCE_INVALID',
          '剧本 run admission lock 无法证明所有权，禁止删除项目'
        );
      }
      const owner = await classifyTransientPipelineLockOwner(lock);
      if (owner === 'alive' || owner === 'unknown') {
        pending = true;
        continue;
      }
      if (mutationGuard) {
        await releasePipelineLockIfPresent(
          join(paths.screenplayRunCallLocks, 'deletion-quiescence-probe.json'),
          { token: 'absence-probe' }
        );
        pending = true;
        continue;
      }
      await releasePipelineLockIfPresent(target, { token: lock.token });
      pending = true;
    }
  }

  const workbookLock = await readPipelineLock(paths.pipelineLock);
  if (workbookLock !== null) {
    if (workbookLock.protocolVersion !== 2
      || workbookLock.leaseMode !== 'transient'
      || workbookLock.kind !== 'workbook_build'
      || workbookLock.key !== 'current-formal'
      || typeof workbookLock.token !== 'string' || !workbookLock.token) {
      fail(
        'SCREENPLAY_DELETE_QUIESCENCE_INVALID',
        '删除屏障遇到非预期主流水线锁，禁止删除项目'
      );
    }
    const owner = await classifyTransientPipelineLockOwner(workbookLock);
    if (owner === 'alive' || owner === 'unknown') {
      pending = true;
    } else {
      await releasePipelineLockIfPresent(paths.pipelineLock, { token: workbookLock.token });
      pending = true;
    }
  }
  return pending;
};

const waitForPersistentDeletionBarrier = async (projectRoot) => {
  while (await inspectPersistentDeletionBarrier(projectRoot)) {
    await waitForDeletionBarrier();
  }
};

export const createScreenplayProjectDeletionCoordinator = ({
  workspace,
  schedulerCoordinator,
  activeExtractions,
  waitForAdmittedWork,
  reconcileExcelCompletion,
  interruptProjectTurns
}) => async ({ projectId, operationId } = {}) => {
  const project = await workspace.getProject(projectId);
  const persisted = await inspectScreenplayPipelineState(project.projectRoot, projectId);
  if (persisted?.document.phase === 'frozen') {
    const { document } = persisted;
    const blocks = await readMergeBlocks(project.projectRoot, document);
    let currentRun = await readScreenplayRun(project.projectRoot, document, blocks);
    if (currentRun.completionIntent !== null) {
      if (reconcileExcelCompletion === null) {
        fail(
          'SCREENPLAY_RUN_COMPLETION_RECOVERY_REQUIRED',
          '删除项目前必须提供 Excel 完成事务验证器并完成恢复'
        );
      }
      await reconcileScreenplayCompletion(
        project.projectRoot,
        document,
        blocks,
        (completion) => reconcileExcelCompletion({ projectRoot: project.projectRoot, completion })
      );
      currentRun = await readScreenplayRun(project.projectRoot, document, blocks);
    }
    const terminalRepairPrepared = currentRun.operations.some(({ action, result }) => (
      action === 'repair' && result.status === 'prepared'
    ));
    if (terminalRepairPrepared) {
      if (reconcileExcelCompletion === null) {
        fail(
          'SCREENPLAY_RUN_COMPLETION_RECOVERY_REQUIRED',
          '删除项目前必须恢复 Excel 终态修复事务'
        );
      }
      await reconcileCompletedScreenplayCompletionRepair(
        project.projectRoot,
        document,
        blocks,
        (completion) => reconcileExcelCompletion({ projectRoot: project.projectRoot, completion })
      );
      currentRun = await readScreenplayRun(project.projectRoot, document, blocks);
    }
    if (currentRun.lifecycle !== 'completed') {
      const previousCancel = currentRun.operations.find(({ action }) => action === 'cancel');
      const cancelOperationId = previousCancel?.operationId ?? operationId;
      let cancellation = await requestScreenplayCancel(
        project.projectRoot,
        document,
        blocks,
        cancelOperationId,
        { releaseRetiredLeases: false }
      );
      const interruptionFinal = cancellation.interruptions.length > 0
        && cancellation.interruptions.every(({ status }) => (
          status === 'terminal_reconciled' || status === 'interrupt_requested_before_identity'
        ));
      if (!interruptionFinal) {
        const interruptions = await interruptProjectTurns(Object.freeze({
          projectId,
          previousInterruptions: cancellation.interruptions,
          retiredCalls: cancellation.retiredCalls.map(({ leaseToken: _leaseToken, ...call }) => (
            structuredClone(call)
          ))
        }));
        await recordScreenplayCancelInterruptions(
          project.projectRoot,
          document,
          blocks,
          {
            operationId: cancelOperationId,
            observedOperationRevision: cancellation.run.revision,
            interruptions
          }
        );
      }
    }
  }
  await schedulerCoordinator.quiesceProject(projectId);
  const activeProjectExtractions = [...activeExtractions]
    .filter(([claimKey]) => claimKey.startsWith(`${projectId}\0`))
    .map(([, active]) => active.promise);
  await Promise.allSettled(activeProjectExtractions);
  await waitForAdmittedWork(projectId);
  await waitForPersistentDeletionBarrier(project.projectRoot);
  await deregisterScreenplaySchedulerProject(workspace.workspaceRoot, projectId);
  return Object.freeze({ projectId, quiesced: true });
};
