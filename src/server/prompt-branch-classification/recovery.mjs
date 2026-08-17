import { constants as fsConstants } from 'node:fs';
import {
  copyFile,
  lstat,
  readFile,
  readdir,
  rename,
  rm
} from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

import {
  acquirePipelineLock,
  classifyTransientPipelineLockOwner,
  readPipelineLock,
  releasePipelineLock
} from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import { exactKeys, fail } from './contracts.mjs';
import {
  PROJECT_STORAGE_LAYOUT_VERSION,
  projectStorageLayoutVersionForScreenplayRoot,
  screenplayStoragePaths
} from '../../../engine/scripts/lib/project-storage-layout.mjs';

export const CLASSIFICATION_LOCK_KIND = 'prompt_branch_classification';
export const CLASSIFICATION_LOCK_KEY = 'prompt_routes';
export const CLASSIFICATION_TRANSACTION_VERSION = 1;
export const CLASSIFICATION_JOURNAL_NAME = 'transaction.json';

const STAGE_NAME_PATTERN = /^\.提示词分支分类-([A-Za-z0-9-]{8,80})$/u;
const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9-]{8,80}$/u;
const MAX_JOURNAL_BYTES = 1024 * 1024;

const outside = (root, candidate) => {
  const offset = relative(root, candidate);
  return offset === '..' || offset.startsWith(`..${sep}`) || isAbsolute(offset);
};

const lstatOrNull = async (target) => {
  try {
    return await lstat(target);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
};

const usesGroupedStages = (cacheRoot) => (
  projectStorageLayoutVersionForScreenplayRoot(cacheRoot) === PROJECT_STORAGE_LAYOUT_VERSION
);

export const classificationStageRoot = (cacheRoot, sessionToken) => {
  if (!SESSION_TOKEN_PATTERN.test(sessionToken)) {
    fail('CLASSIFICATION_RECOVERY_REQUIRED', '提示词分支分类会话标记无效');
  }
  return usesGroupedStages(cacheRoot)
    ? resolve(screenplayStoragePaths(cacheRoot).promptBranchStaging, sessionToken)
    : resolve(cacheRoot, `.提示词分支分类-${sessionToken}`);
};

export const classificationCheckpointPath = (cacheRoot) => (
  usesGroupedStages(cacheRoot)
    ? resolve(screenplayStoragePaths(cacheRoot).promptBranchStaging, 'checkpoint.json')
    : resolve(cacheRoot, '.提示词分支分类.checkpoint.json')
);

const safeStageRoot = (projectRoot, cacheRoot, sessionToken) => {
  const target = classificationStageRoot(cacheRoot, sessionToken);
  if (outside(projectRoot, target)) {
    fail('CLASSIFICATION_RECOVERY_REQUIRED', '提示词分支分类恢复目录越出项目根');
  }
  return target;
};

const readJournal = async (projectRoot, stageRoot, sessionToken) => {
  const journalPath = join(stageRoot, CLASSIFICATION_JOURNAL_NAME);
  const info = await lstatOrNull(journalPath);
  if (info === null) return null;
  if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > MAX_JOURNAL_BYTES) {
    fail('CLASSIFICATION_RECOVERY_REQUIRED', '提示词分支分类恢复日志不安全');
  }
  let journal;
  try {
    journal = JSON.parse(await readFile(journalPath, 'utf8'));
  } catch (error) {
    fail('CLASSIFICATION_RECOVERY_REQUIRED', '提示词分支分类恢复日志无法解析', error);
  }
  if (!exactKeys(journal, ['version', 'sessionToken', 'snapshots'])
    || journal.version !== CLASSIFICATION_TRANSACTION_VERSION
    || journal.sessionToken !== sessionToken
    || !exactKeys(journal.snapshots, ['matching', 'queue', 'progress'])) {
    fail('CLASSIFICATION_RECOVERY_REQUIRED', '提示词分支分类恢复日志无效，禁止自动覆盖项目状态');
  }
  return journal;
};

const replaceFromBackup = async (projectRoot, backup, target, sessionToken) => {
  if (outside(projectRoot, backup) || outside(projectRoot, target)) {
    fail('CLASSIFICATION_RECOVERY_REQUIRED', '提示词分支分类恢复路径越出项目根');
  }
  const backupInfo = await lstatOrNull(backup);
  if (!backupInfo?.isFile() || backupInfo.isSymbolicLink()) {
    fail('CLASSIFICATION_RECOVERY_REQUIRED', '提示词分支分类恢复备份缺失或不安全');
  }
  const temporary = `${target}.restore-${sessionToken}`;
  const staleTemporary = await lstatOrNull(temporary);
  if (staleTemporary) {
    if (!staleTemporary.isFile() || staleTemporary.isSymbolicLink()) {
      fail('CLASSIFICATION_RECOVERY_REQUIRED', '提示词分支分类恢复临时文件不安全');
    }
    await rm(temporary, { force: true });
  }
  await copyFile(backup, temporary, fsConstants.COPYFILE_EXCL);
  try {
    const current = await lstatOrNull(target);
    if (current) {
      if (!current.isFile() || current.isSymbolicLink()) {
        fail('CLASSIFICATION_RECOVERY_REQUIRED', '提示词分支分类恢复目标不安全');
      }
    }
    // Preserve the current target until the backup is atomically installed.
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
};

const cleanupOrphanStages = async (cacheRoot) => {
  const grouped = usesGroupedStages(cacheRoot);
  const container = grouped ? screenplayStoragePaths(cacheRoot).promptBranchStaging : cacheRoot;
  let entries;
  try { entries = await readdir(container, { withFileTypes: true }); } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    const matches = grouped ? SESSION_TOKEN_PATTERN.test(entry.name) : STAGE_NAME_PATTERN.test(entry.name);
    if (entry.isDirectory() && matches) {
      await rm(join(container, entry.name), { recursive: true, force: true });
    }
  }
};

const recoverDeadOwner = async ({ projectRoot, cacheRoot, lockPath, paths, existing, onProgress }) => {
  const ownerState = await classifyTransientPipelineLockOwner(existing);
  if (!['dead', 'identity_mismatch'].includes(ownerState)) return false;
  const sessionToken = existing?.stageToken;
  if (existing?.kind !== CLASSIFICATION_LOCK_KIND
    || existing?.key !== CLASSIFICATION_LOCK_KEY
    || existing?.transactionVersion !== CLASSIFICATION_TRANSACTION_VERSION
    || typeof sessionToken !== 'string'
    || !/^[A-Za-z0-9-]{8,80}$/u.test(sessionToken)) {
    fail('CLASSIFICATION_RECOVERY_REQUIRED', '检测到无法自动恢复的旧版提示词分支分类锁，请保留 Cache 并执行显式恢复');
  }
  const stageRoot = safeStageRoot(projectRoot, cacheRoot, sessionToken);
  const stageInfo = await lstatOrNull(stageRoot);
  if (stageInfo !== null) {
    if (!stageInfo.isDirectory() || stageInfo.isSymbolicLink()) {
      fail('CLASSIFICATION_RECOVERY_REQUIRED', '提示词分支分类恢复目录不安全，禁止自动处理');
    }
    const journal = await readJournal(projectRoot, stageRoot, sessionToken);
    if (journal) {
      for (const name of ['queue', 'progress', 'matching']) {
        const snapshot = journal.snapshots[name];
        if (!exactKeys(snapshot, ['existed', 'backup'])
          || typeof snapshot.existed !== 'boolean'
          || snapshot.backup !== `${name}.backup.json`) {
          fail('CLASSIFICATION_RECOVERY_REQUIRED', '提示词分支分类恢复快照无效，禁止自动覆盖项目状态');
        }
        if (snapshot.existed) {
          await replaceFromBackup(projectRoot, join(stageRoot, snapshot.backup), paths[name], sessionToken);
        } else {
          await rm(paths[name], { force: true });
        }
      }
    }
    await rm(stageRoot, { recursive: true, force: true });
  }
  await releasePipelineLock(lockPath, {
    token: existing.token,
    kind: CLASSIFICATION_LOCK_KIND,
    key: CLASSIFICATION_LOCK_KEY
  });
  onProgress('已自动恢复上次异常中断的提示词分支分类');
  return true;
};

export const prepareClassificationOperation = async ({
  projectRoot,
  cacheRoot,
  lockPath,
  paths,
  sessionToken,
  onProgress,
  readLock = readPipelineLock,
  acquireLock = acquirePipelineLock,
  releaseLock = releasePipelineLock,
  cleanupStages = cleanupOrphanStages
}) => {
  let existing;
  try {
    existing = await readLock(lockPath);
  } catch (error) {
    fail('CLASSIFICATION_RECOVERY_REQUIRED', '提示词分支分类锁损坏，禁止自动覆盖项目状态', error);
  }
  if (existing && !(await recoverDeadOwner({ projectRoot, cacheRoot, lockPath, paths, existing, onProgress }))) {
    fail('CLASSIFICATION_BUSY', '该项目已有提示词分支分类正在运行');
  }
  let lock;
  try {
    lock = await acquireLock(lockPath, {
      kind: CLASSIFICATION_LOCK_KIND,
      key: CLASSIFICATION_LOCK_KEY,
      leaseMode: 'transient',
      stageToken: sessionToken,
      transactionVersion: CLASSIFICATION_TRANSACTION_VERSION
    }, { recoverStale: false });
  } catch (error) {
    if (error?.code === 'PIPELINE_LOCKED') {
      fail('CLASSIFICATION_BUSY', '该项目已有提示词分支分类正在运行', error);
    }
    throw error;
  }
  try {
    // The lock must be owned before scanning stages. Otherwise a contender
    // that observed the old unlocked state could delete the new owner's stage.
    await cleanupStages(cacheRoot);
  } catch (error) {
    try {
      await releaseLock(lockPath, {
        token: lock.token,
        kind: CLASSIFICATION_LOCK_KIND,
        key: CLASSIFICATION_LOCK_KEY,
        stageToken: sessionToken
      });
    } catch (releaseError) {
      fail(
        'CLASSIFICATION_RECOVERY_REQUIRED',
        '提示词分支分类孤立暂存清理失败且无法安全释放新锁',
        new AggregateError([error, releaseError], '分类暂存清理与锁释放均失败')
      );
    }
    fail('CLASSIFICATION_RECOVERY_REQUIRED', '提示词分支分类孤立暂存无法安全清理', error);
  }
  return lock;
};

export const releaseClassificationOperation = async ({ lockPath, lock, sessionToken }) => {
  try {
    await releasePipelineLock(lockPath, {
      token: lock.token,
      kind: CLASSIFICATION_LOCK_KIND,
      key: CLASSIFICATION_LOCK_KEY,
      stageToken: sessionToken
    });
  } catch (error) {
    fail('CLASSIFICATION_LOCK_CHANGED', '提示词分支分类锁已变化，禁止释放', error);
  }
};
