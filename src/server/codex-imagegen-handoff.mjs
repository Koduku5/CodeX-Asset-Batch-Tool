import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';

import {
  classifyProjectExecutionLease,
  createProjectExecutionId,
  normalizeProjectExecutionLease,
  writeJsonAtomic
} from '../../engine/scripts/lib/pipeline_runtime.mjs';
import { isBuiltinTransitionMarker } from '../../engine/scripts/lib/image-job/claim-contracts.mjs';
import { PROJECT_ID_PATTERN } from './project-root-index.mjs';
import { resolveProjectScreenplayRoot } from './project-storage/layout.mjs';
import { screenplayStoragePaths } from '../../engine/scripts/lib/project-storage-layout.mjs';
import {
  DEFAULT_SOFTWARE_SKILLS_ROOT,
  resolveSoftwareSkillPath
} from './software-skill-layout.mjs';
import {
  canonicalSoftwareScriptsRoot,
  DEFAULT_SOFTWARE_SCRIPTS_ROOT,
  resolveSoftwareScriptFile
} from './software-runtime-layout.mjs';
import {
  MAX_LOCK_BYTES,
  MAX_SKILL_BYTES,
  MAX_STATE_BYTES,
  CodexImagegenHandoffError,
  activeBackendFrom,
  activeReason,
  batchMatchesPreset,
  emptyCounts,
  fail,
  isObject,
  makeHandoffText,
  publicSummary,
  quotaSummary,
  validateBatchShape,
  validateLock,
  validatePresetShape,
  validateProgress,
  validateQueue
} from './codex-imagegen-handoff/contracts.mjs';

export {
  CODEX_IMAGEGEN_HANDOFF_SUMMARY_VERSION,
  CodexImagegenHandoffError
} from './codex-imagegen-handoff/contracts.mjs';

const DEFAULT_SOFTWARE_ROOT = DEFAULT_SOFTWARE_SKILLS_ROOT;

const pathNameEquals = (left, right) => process.platform === 'win32'
  ? left.toLocaleLowerCase('en-US') === right.toLocaleLowerCase('en-US')
  : left === right;

const isDirectChild = (parent, target, expectedName) => {
  const child = relative(parent, target);
  return Boolean(child)
    && !child.startsWith('..')
    && !isAbsolute(child)
    && !child.includes('/')
    && !child.includes('\\')
    && pathNameEquals(child, expectedName);
};

const sameIdentity = (left, right) => left.dev === right.dev
  && left.ino === right.ino
  && left.birthtimeMs === right.birthtimeMs;

const sameSnapshot = (left, right) => sameIdentity(left, right)
  && left.size === right.size
  && left.mtimeMs === right.mtimeMs;

const isWithin = (root, target) => {
  const offset = relative(root, target);
  return Boolean(offset) && offset !== '..' && !offset.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(offset);
};

const skillFingerprint = (contents) => createHash('sha256').update(contents).digest('hex');

const captureBuiltinSkillSnapshot = ({ builtinImagegenSkillPath, softwareRoot }) => {
  if (
    typeof builtinImagegenSkillPath !== 'string'
    || !isAbsolute(builtinImagegenSkillPath)
    || typeof softwareRoot !== 'string'
    || !isAbsolute(softwareRoot)
  ) {
    fail('BUILTIN_SKILL_PATH_INVALID', '内置 ImageGen 通用 Skill 路径配置无效', { status: 500 });
  }
  const configuredRoot = resolve(softwareRoot);
  const configuredSkill = resolve(builtinImagegenSkillPath);
  const expectedSkill = resolveSoftwareSkillPath(configuredRoot, 'ka-builtin-imagegen');
  if (!pathNameEquals(configuredSkill, expectedSkill)
    || !isWithin(configuredRoot, configuredSkill)
    || basename(configuredSkill) !== 'SKILL.md') {
    fail('BUILTIN_SKILL_UNTRUSTED', '内置 ImageGen 通用 Skill 不在受信任的软件目录内', { status: 500 });
  }
  try {
    const rootBefore = lstatSync(configuredRoot);
    if (rootBefore.isSymbolicLink() || !rootBefore.isDirectory()) {
      fail('BUILTIN_SKILL_UNTRUSTED', '软件目录不安全', { status: 500 });
    }
    const canonicalRoot = realpathSync(configuredRoot);
    const before = lstatSync(configuredSkill);
    if (before.isSymbolicLink() || !before.isFile() || before.size < 1 || before.size > MAX_SKILL_BYTES) {
      fail('BUILTIN_SKILL_UNTRUSTED', '内置 ImageGen 通用 Skill 不是安全的普通文件', { status: 500 });
    }
    const canonicalSkill = realpathSync(configuredSkill);
    if (!isWithin(canonicalRoot, canonicalSkill)) {
      fail('BUILTIN_SKILL_UNTRUSTED', '内置 ImageGen 通用 Skill 越出软件目录', { status: 500 });
    }
    const contents = readFileSync(configuredSkill);
    const after = lstatSync(configuredSkill);
    const verifiedRoot = lstatSync(configuredRoot);
    const verifiedCanonicalRoot = realpathSync(configuredRoot);
    const verifiedCanonicalSkill = realpathSync(configuredSkill);
    if (
      after.isSymbolicLink()
      || !after.isFile()
      || !sameSnapshot(before, after)
      || !sameIdentity(rootBefore, verifiedRoot)
      || !isWithin(verifiedCanonicalRoot, verifiedCanonicalSkill)
    ) {
      fail('BUILTIN_SKILL_CHANGED', '内置 ImageGen 通用 Skill 在检查期间发生变化', { status: 409 });
    }
    return Object.freeze({
      path: configuredSkill,
      softwareRoot: configuredRoot,
      softwareIdentity: rootBefore,
      info: after,
      fingerprint: skillFingerprint(contents)
    });
  } catch (error) {
    if (error instanceof CodexImagegenHandoffError) throw error;
    fail('BUILTIN_SKILL_UNAVAILABLE', '内置 ImageGen 通用 Skill 不可读取', { status: 503, cause: error });
  }
};

const verifyBuiltinSkillSnapshot = async (snapshot) => {
  try {
    const rootBefore = await lstat(snapshot.softwareRoot);
    const canonicalRoot = await realpath(snapshot.softwareRoot);
    const before = await lstat(snapshot.path);
    if (
      rootBefore.isSymbolicLink()
      || !rootBefore.isDirectory()
      || !sameIdentity(snapshot.softwareIdentity, rootBefore)
      || before.isSymbolicLink()
      || !before.isFile()
      || before.size < 1
      || before.size > MAX_SKILL_BYTES
      || !sameSnapshot(snapshot.info, before)
    ) {
      fail('BUILTIN_SKILL_CHANGED', '内置 ImageGen 通用 Skill 已发生变化，请重启软件', { status: 409 });
    }
    const canonicalSkill = await realpath(snapshot.path);
    if (!isWithin(canonicalRoot, canonicalSkill)) {
      fail('BUILTIN_SKILL_CHANGED', '内置 ImageGen 通用 Skill 已发生变化，请重启软件', { status: 409 });
    }
    const contents = await readFile(snapshot.path);
    const after = await lstat(snapshot.path);
    if (!sameSnapshot(before, after) || skillFingerprint(contents) !== snapshot.fingerprint) {
      fail('BUILTIN_SKILL_CHANGED', '内置 ImageGen 通用 Skill 已发生变化，请重启软件', { status: 409 });
    }
    return snapshot;
  } catch (error) {
    if (error instanceof CodexImagegenHandoffError) throw error;
    fail('BUILTIN_SKILL_UNAVAILABLE', '内置 ImageGen 通用 Skill 不可读取', { status: 503, cause: error });
  }
};

const missing = (error) => error?.code === 'ENOENT' || error?.code === 'ENOTDIR';

const inspectDirectory = async (parent, expectedName, { required = true } = {}) => {
  const candidate = resolve(parent, expectedName);
  let found = false;
  try {
    const info = await lstat(candidate);
    found = true;
    if (info.isSymbolicLink() || !info.isDirectory()) {
      fail('STATE_PATH_UNSAFE', '项目状态目录不安全', { status: 403 });
    }
    const canonical = await realpath(candidate);
    if (!isDirectChild(parent, canonical, expectedName)) {
      fail('STATE_PATH_UNSAFE', '项目状态目录不安全', { status: 403 });
    }
    return Object.freeze({ path: canonical, identity: info });
  } catch (error) {
    if (!required && !found && missing(error)) return null;
    if (error instanceof CodexImagegenHandoffError) throw error;
    fail('STATE_UNAVAILABLE', '项目状态目录不可读取', { status: 503, cause: error });
  }
};

const inspectDirectFile = async (parent, target, {
  required = true,
  maxBytes = MAX_STATE_BYTES,
  read = true
} = {}) => {
  const candidate = resolve(target);
  if (!isWithin(parent, candidate)) {
    fail('STATE_FILE_UNSAFE', '项目状态文件越出项目边界', { status: 403 });
  }
  let found = false;
  try {
    const before = await lstat(candidate);
    found = true;
    if (before.isSymbolicLink() || !before.isFile() || before.size > maxBytes) {
      fail('STATE_FILE_UNSAFE', '项目状态文件不安全或超过读取上限', { status: 403 });
    }
    const canonical = await realpath(candidate);
    if (!isWithin(parent, canonical) || !pathNameEquals(resolve(candidate), resolve(canonical))) {
      fail('STATE_FILE_UNSAFE', '项目状态文件越出项目边界', { status: 403 });
    }
    const contents = read ? await readFile(candidate, 'utf8') : null;
    const after = await lstat(candidate);
    const verifiedCanonical = await realpath(candidate);
    if (
      after.isSymbolicLink()
      || !after.isFile()
      || !sameSnapshot(before, after)
      || !isWithin(parent, verifiedCanonical)
      || !pathNameEquals(resolve(candidate), resolve(verifiedCanonical))
      || !pathNameEquals(canonical, verifiedCanonical)
    ) {
      fail('STATE_CHANGED_DURING_READ', '项目状态在检查期间发生变化，请重试', { status: 409 });
    }
    return Object.freeze({ contents, info: after });
  } catch (error) {
    if (!required && !found && missing(error)) return null;
    if (error instanceof CodexImagegenHandoffError) throw error;
    fail('STATE_UNAVAILABLE', '项目状态文件不可读取', { status: 503, cause: error });
  }
};

const verifyDirectFileSnapshot = async (parent, target, snapshot, options = {}) => {
  const current = await inspectDirectFile(parent, target, { ...options, required: true, read: false });
  if (!sameSnapshot(snapshot.info, current.info)) {
    fail('STATE_CHANGED_DURING_READ', '项目状态在检查期间发生变化，请重试', { status: 409 });
  }
};

const parseJsonFile = (file, label) => {
  try {
    const parsed = JSON.parse(file.contents);
    if (!isObject(parsed)) fail('STATE_INVALID', `${label}结构无效`);
    return parsed;
  } catch (error) {
    if (error instanceof CodexImagegenHandoffError) throw error;
    fail('STATE_INVALID', `${label}无法安全解析`, { cause: error });
  }
};

const validateProjectRoot = async (projectId, resolveProjectRoot) => {
  if (typeof projectId !== 'string' || !PROJECT_ID_PATTERN.test(projectId)) {
    fail('INVALID_PROJECT_ID', 'projectId 无效', { status: 400 });
  }
  let resolution;
  try {
    resolution = await resolveProjectRoot(projectId);
  } catch (error) {
    fail('PROJECT_ROOT_UNAVAILABLE', '项目根不可用', { status: 404, cause: error });
  }
  if (
    resolution?.metadata?.projectId !== undefined
    && resolution.metadata.projectId !== projectId
  ) {
    fail('PROJECT_ROOT_UNSAFE', '项目根与 projectId 不一致', { status: 403 });
  }
  if (
    resolution?.metadata?.storageMode !== undefined
    && resolution.metadata.storageMode !== 'isolated-project'
  ) {
    fail('PROJECT_NOT_ISOLATED', '内置出图交接只接受隔离项目', { status: 403 });
  }
  const candidate = typeof resolution === 'string' ? resolution : resolution?.rootPath;
  if (typeof candidate !== 'string' || !isAbsolute(candidate)) {
    fail('PROJECT_ROOT_UNAVAILABLE', '项目根不可用', { status: 503 });
  }
  try {
    const info = await lstat(candidate);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      fail('PROJECT_ROOT_UNSAFE', '项目根不安全', { status: 403 });
    }
    const canonical = await realpath(candidate);
    return Object.freeze({ path: canonical, identity: info });
  } catch (error) {
    if (error instanceof CodexImagegenHandoffError) throw error;
    fail('PROJECT_ROOT_UNAVAILABLE', '项目根不可读取', { status: 503, cause: error });
  }
};

const verifyDirectoryIdentity = async ({ path, identity }, code, message) => {
  try {
    const current = await lstat(path);
    const canonical = await realpath(path);
    if (current.isSymbolicLink() || !current.isDirectory() || !sameIdentity(identity, current) || !pathNameEquals(path, canonical)) {
      fail(code, message, { status: 409 });
    }
  } catch (error) {
    if (error instanceof CodexImagegenHandoffError) throw error;
    fail(code, message, { status: 409, cause: error });
  }
};

export function createCodexImagegenHandoffService({
  resolveProjectRoot,
  beginProjectExecution,
  releaseProjectExecution = async () => false,
  builtinImagegenSkillPath,
  softwareRoot = DEFAULT_SOFTWARE_ROOT,
  softwareScriptsRoot = DEFAULT_SOFTWARE_SCRIPTS_ROOT
} = {}) {
  if (typeof resolveProjectRoot !== 'function') throw new TypeError('resolveProjectRoot must be a function');
  if (typeof beginProjectExecution !== 'function') throw new TypeError('beginProjectExecution must be a function');
  if (typeof releaseProjectExecution !== 'function') throw new TypeError('releaseProjectExecution must be a function');
  const builtinSkill = captureBuiltinSkillSnapshot({ builtinImagegenSkillPath, softwareRoot });

  const resolveWorkerScriptsRoot = async (projectRoot) => {
    try {
      const scriptsRoot = await canonicalSoftwareScriptsRoot(softwareScriptsRoot, { projectRoot });
      await Promise.all([
        resolveSoftwareScriptFile(scriptsRoot, ['commands', 'node.ps1']),
        resolveSoftwareScriptFile(scriptsRoot, ['pipeline', 'get_next_image_job.mjs']),
        resolveSoftwareScriptFile(scriptsRoot, ['pipeline', 'update_image_progress.mjs']),
        resolveSoftwareScriptFile(scriptsRoot, ['pipeline', 'get_next_image_revision_job.mjs']),
        resolveSoftwareScriptFile(scriptsRoot, ['pipeline', 'update_image_revision_progress.mjs'])
      ]);
      return scriptsRoot;
    } catch (error) {
      fail('SOFTWARE_SCRIPTS_UNAVAILABLE', '内置 ImageGen 软件脚本根不可用', {
        status: 503,
        cause: error
      });
    }
  };

  const activeExecutionLock = async (file) => {
    if (!file) return null;
    let lease;
    try {
      lease = normalizeProjectExecutionLease(validateLock(parseJsonFile(file, '项目执行租约')));
    } catch (error) {
      if (error instanceof CodexImagegenHandoffError) throw error;
      fail('STATE_INVALID', '项目执行租约结构无效', { cause: error });
    }
    return await classifyProjectExecutionLease(lease) === 'active' ? lease : null;
  };

  const inspect = async ({ projectId } = {}) => {
    await verifyBuiltinSkillSnapshot(builtinSkill);
    const project = await validateProjectRoot(projectId, resolveProjectRoot);
    const cacheTarget = await resolveProjectScreenplayRoot(project.path);
    const cache = await inspectDirectory(
      dirname(cacheTarget),
      basename(cacheTarget),
      { required: false }
    );
    if (!cache) {
      return {
        project,
        summary: publicSummary({ projectId, status: 'blocked', reasonCode: 'QUEUE_NOT_BUILT' })
      };
    }
    const storage = screenplayStoragePaths(cache.path);

    const [queueFile, presetFile, progressFile, lockFile, operationLockFile, executionLockFile, transactionFile] = await Promise.all([
      inspectDirectFile(cache.path, storage.imageQueue, { required: false }),
      inspectDirectFile(cache.path, storage.builtinPromptPreset, { required: false }),
      inspectDirectFile(cache.path, storage.imageProgress, { required: false }),
      inspectDirectFile(cache.path, storage.pipelineLock, { required: false, maxBytes: MAX_LOCK_BYTES }),
      inspectDirectFile(cache.path, storage.operationLock, { required: false, maxBytes: MAX_LOCK_BYTES }),
      inspectDirectFile(cache.path, storage.executionLock, { required: false, maxBytes: MAX_LOCK_BYTES }),
      inspectDirectFile(cache.path, storage.transactionJournal, { required: false, maxBytes: MAX_STATE_BYTES, read: false })
    ]);

    const mainLock = lockFile ? validateLock(parseJsonFile(lockFile, '流水线锁')) : null;
    const operationLock = operationLockFile
      ? validateLock(parseJsonFile(operationLockFile, '流水线操作锁'))
      : null;
    const executionLock = await activeExecutionLock(executionLockFile);
    const locks = [mainLock, operationLock, executionLock].filter(Boolean);

    if (!queueFile) {
      const backend = locks.length ? activeBackendFrom(new Set(), locks) : null;
      const summary = publicSummary({
        projectId,
        status: locks.length ? 'active' : 'blocked',
        reasonCode: locks.length ? activeReason(backend) : 'QUEUE_NOT_BUILT',
        activeBackend: backend
      });
      return { project, summary };
    }

    const queue = parseJsonFile(queueFile, '出图队列');
    const queueInfo = validateQueue(queue);
    for (const lock of locks) validateLock(lock, queueInfo);

    let counts = emptyCounts();
    counts.total = queue.items.length;
    let progress = null;
    let progressInfo = null;
    if (progressFile) {
      progress = parseJsonFile(progressFile, '出图进度');
      progressInfo = validateProgress(progress, queue, queueInfo);
      counts = progressInfo.counts;
    }

    const base = {
      projectId,
      queueEstablished: true,
      counts,
      activeBackend: null
    };

    if (transactionFile) {
      return { project, summary: publicSummary({ ...base, status: 'blocked', reasonCode: 'RECOVERY_REQUIRED' }) };
    }
    if (queueInfo.operation !== 'generate') {
      return { project, summary: publicSummary({ ...base, status: 'blocked', reasonCode: 'QUEUE_MODE_UNSUPPORTED' }) };
    }
    if (queue.items.length === 0) {
      return { project, summary: publicSummary({ ...base, status: 'blocked', reasonCode: 'QUEUE_EMPTY' }) };
    }
    if (!presetFile) {
      return { project, summary: publicSummary({ ...base, status: 'blocked', reasonCode: 'PRESET_NOT_CONFIGURED' }) };
    }
    const preset = validatePresetShape(parseJsonFile(presetFile, '内置提示词预设'));
    if (!queue.builtinPromptBatch) {
      return { project, summary: publicSummary({ ...base, status: 'blocked', reasonCode: 'BATCH_NOT_ATTACHED' }) };
    }
    const batch = validateBatchShape(queue.builtinPromptBatch);
    const presetMatches = batchMatchesPreset(batch, preset);
    if (!presetMatches) {
      return { project, summary: publicSummary({ ...base, status: 'blocked', reasonCode: 'BATCH_OUT_OF_SYNC' }) };
    }
    base.presetConfigured = true;
    if (!progressFile || !progress || !progressInfo) {
      return { project, summary: publicSummary({ ...base, status: 'blocked', reasonCode: 'PROGRESS_NOT_READY' }) };
    }
    base.quota = quotaSummary(batch, progress, queueInfo, executionLock?.executionId ?? '');
    if (counts.selected === 0) {
      return { project, summary: publicSummary({ ...base, status: 'blocked', reasonCode: 'NO_SELECTED_ITEMS' }) };
    }

    const activeBackends = progressInfo.activeBackends;
    if (locks.length || activeBackends.size) {
      const backend = activeBackendFrom(activeBackends, locks);
      return {
        project,
        summary: publicSummary({
          ...base,
          status: 'active',
          reasonCode: activeReason(backend),
          activeBackend: backend
        })
      };
    }

    const [lateLock, lateOperationLock, lateExecutionLockFile, lateTransaction] = await Promise.all([
      inspectDirectFile(cache.path, storage.pipelineLock, { required: false, maxBytes: MAX_LOCK_BYTES, read: false }),
      inspectDirectFile(cache.path, storage.operationLock, { required: false, maxBytes: MAX_LOCK_BYTES, read: false }),
      inspectDirectFile(cache.path, storage.executionLock, { required: false, maxBytes: MAX_LOCK_BYTES }),
      inspectDirectFile(cache.path, storage.transactionJournal, { required: false, maxBytes: MAX_STATE_BYTES, read: false })
    ]);
    if (lateLock || lateOperationLock || await activeExecutionLock(lateExecutionLockFile) || lateTransaction) {
      fail('STATE_CHANGED_DURING_READ', '项目状态在检查期间发生变化，请重试', { status: 409 });
    }
    await Promise.all([
      verifyDirectFileSnapshot(cache.path, storage.imageQueue, queueFile),
      verifyDirectFileSnapshot(cache.path, storage.builtinPromptPreset, presetFile),
      verifyDirectFileSnapshot(cache.path, storage.imageProgress, progressFile)
    ]);
    await verifyBuiltinSkillSnapshot(builtinSkill);
    await verifyDirectoryIdentity(cache, 'STATE_CHANGED_DURING_READ', '项目 Cache 在检查期间发生变化，请重试');
    await verifyDirectoryIdentity(project, 'PROJECT_ROOT_CHANGED', '项目根在检查期间发生变化，请重试');
    return {
      project,
      summary: publicSummary({ ...base, status: 'ready', reasonCode: 'READY' })
    };
  };

  const getStatus = async (request) => (await inspect(request)).summary;

  const runPauseScript = async ({ scriptPath, projectRoot, key, token }) => new Promise((resolvePause, rejectPause) => {
    const child = spawn(process.execPath, [scriptPath, projectRoot, key, token], {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-2_048); });
    child.once('error', rejectPause);
    child.once('close', (code) => {
      if (code === 0) return resolvePause();
      rejectPause(new Error(stderr || `pause script exited with ${code}`));
    });
  });

  // This is intentionally a queue pause, not an attempt to interrupt the in-flight
  // Codex image_gen call. Releasing the claimed item makes its later receipt fail
  // closed and prevents the worker from advancing to another queue item.
  const pauseCurrent = async ({ projectId } = {}) => {
    await verifyBuiltinSkillSnapshot(builtinSkill);
    const project = await validateProjectRoot(projectId, resolveProjectRoot);
    const cacheTarget = await resolveProjectScreenplayRoot(project.path);
    const cache = await inspectDirectory(dirname(cacheTarget), basename(cacheTarget));
    const storage = screenplayStoragePaths(cache.path);
    const [lockFile, executionLockFile] = await Promise.all([
      inspectDirectFile(cache.path, storage.pipelineLock, { required: false, maxBytes: MAX_LOCK_BYTES }),
      inspectDirectFile(cache.path, storage.executionLock, { required: false, maxBytes: MAX_LOCK_BYTES })
    ]);
    const lock = lockFile ? validateLock(parseJsonFile(lockFile, '流水线锁')) : null;
    if (!lock || lock.kind !== 'image_generation' || lock.leaseMode !== 'durable') {
      fail('IMAGEGEN_NOT_ACTIVE', '当前没有可暂停的内置出图项');
    }
    // A long-running image_gen call can outlive its short outer lease. The
    // durable item lock is the authoritative pause target; a stale or rotated
    // outer lease must never prevent the user from stopping that item.
    let execution = null;
    if (executionLockFile) {
      try {
        execution = normalizeProjectExecutionLease(validateLock(parseJsonFile(executionLockFile, '项目执行租约')));
      } catch (error) {
        if (error instanceof CodexImagegenHandoffError) throw error;
        fail('STATE_INVALID', '项目执行租约结构无效', { cause: error });
      }
    }
    const matchingExecution = execution?.owner === 'builtin-imagegen'
      && execution.executionId === String(lock.executionId ?? '').trim()
      ? execution
      : null;
    const scriptsRoot = await resolveWorkerScriptsRoot(project.path);
    const pauseScript = await resolveSoftwareScriptFile(scriptsRoot, ['pipeline', 'pause_current_image_job.mjs']);
    try {
      await runPauseScript({ scriptPath: pauseScript, projectRoot: project.path, key: lock.key, token: lock.token });
      if (matchingExecution) {
        await releaseProjectExecution({
          projectId,
          cacheDir: cache.path,
          executionId: matchingExecution.executionId,
          owner: matchingExecution.owner,
          token: matchingExecution.token
        });
      }
    } catch (error) {
      if (error instanceof CodexImagegenHandoffError) throw error;
      fail('IMAGEGEN_PAUSE_FAILED', '内置出图未能安全暂停；当前锁和队列均已保留', { cause: error });
    }
    return Object.freeze({ projectId, paused: true });
  };

  // Cancel is deliberately different from pause: it removes the verified
  // pause marker only after the builtin execution lease is gone, restoring the
  // item to its prior attempt ledger so the user can rebuild a different queue.
  const cancelCurrent = async ({ projectId } = {}) => {
    await verifyBuiltinSkillSnapshot(builtinSkill);
    const project = await validateProjectRoot(projectId, resolveProjectRoot);
    const cacheTarget = await resolveProjectScreenplayRoot(project.path);
    const cache = await inspectDirectory(dirname(cacheTarget), basename(cacheTarget));
    const storage = screenplayStoragePaths(cache.path);
    const initialLockFile = await inspectDirectFile(cache.path, storage.pipelineLock, { required: false, maxBytes: MAX_LOCK_BYTES });
    if (initialLockFile) {
      const initialLock = validateLock(parseJsonFile(initialLockFile, '流水线锁'));
      if (initialLock.kind !== 'image_generation' || initialLock.leaseMode !== 'durable') {
        fail('IMAGEGEN_NOT_ACTIVE', '当前没有可取消的内置出图项');
      }
      await pauseCurrent({ projectId });
    }

    const [queueFile, progressFile, lockFile, executionLockFile] = await Promise.all([
      inspectDirectFile(cache.path, storage.imageQueue),
      inspectDirectFile(cache.path, storage.imageProgress),
      inspectDirectFile(cache.path, storage.pipelineLock, { required: false, maxBytes: MAX_LOCK_BYTES }),
      inspectDirectFile(cache.path, storage.executionLock, { required: false, maxBytes: MAX_LOCK_BYTES })
    ]);
    if (lockFile) fail('IMAGEGEN_CANCEL_CONFLICT', '当前出图锁仍在变化，未取消队列');
    const queue = parseJsonFile(queueFile, '出图队列');
    const queueInfo = validateQueue(queue);
    const progress = parseJsonFile(progressFile, '出图进度');
    validateProgress(progress, queue, queueInfo);
    const pausedEntries = Object.entries(progress.items).filter(([, state]) => (
      isBuiltinTransitionMarker(state) && state.transition === 'pause_pending'
    ));
    if (pausedEntries.length > 1) fail('STATE_INVALID', '存在多个暂停标记，未取消队列');
    if (executionLockFile) {
      const execution = normalizeProjectExecutionLease(validateLock(parseJsonFile(executionLockFile, '项目执行租约')));
      if (execution.owner !== 'builtin-imagegen') {
        fail('IMAGEGEN_CANCEL_CONFLICT', '项目已由其他任务接管，未取消队列');
      }
      const released = await releaseProjectExecution({
        projectId, cacheDir: cache.path, executionId: execution.executionId,
        owner: execution.owner, token: execution.token
      });
      if (released !== true) fail('IMAGEGEN_CANCEL_CONFLICT', '内置出图会话仍在变化，未取消队列');
    }
    // A dispatch can fail before the worker has claimed its first item. In that
    // case there is no pause marker to clear, but releasing this prepared lease
    // is precisely what makes the project dispatchable again.
    if (pausedEntries.length === 0) {
      if (executionLockFile) return Object.freeze({ projectId, cancelled: true });
      fail('IMAGEGEN_NOT_PAUSED', '当前没有可取消的内置出图派发');
    }
    const [key, marker] = pausedEntries[0];
    if (!queueInfo.keys.has(key)) fail('STATE_INVALID', '暂停标记不属于当前出图队列');
    progress.items[key] = { attemptLedger: marker.attemptLedger };
    await writeJsonAtomic(storage.imageProgress, progress);
    return Object.freeze({ projectId, cancelled: true });
  };

  // Internal native-host context for other ImageGen work domains. This method
  // deliberately returns canonical paths and must never be exposed through a
  // renderer-facing HTTP route.
  const resolveNativeWorkerContext = async ({ projectId } = {}) => {
    await verifyBuiltinSkillSnapshot(builtinSkill);
    const project = await validateProjectRoot(projectId, resolveProjectRoot);
    const scriptsRoot = await resolveWorkerScriptsRoot(project.path);
    return Object.freeze({
      projectId,
      projectRoot: project.path,
      builtinImagegenSkillPath: builtinSkill.path,
      softwareScriptsRoot: scriptsRoot
    });
  };

  /**
   * Native-host-only payload. Do not expose this method through HTTP or to the renderer:
   * unlike getStatus(), its text deliberately contains the canonical project root and
   * the trusted software-level ImageGen Skill path.
   */
  const createNativeBridgeHandoffText = async (request) => {
    const { project, summary } = await inspect(request);
    if (summary.status !== 'ready') {
      fail('HANDOFF_NOT_READY', summary.message || '项目尚不能交给 Codex 执行内置出图');
    }
    const executionId = createProjectExecutionId();
    const scriptsRoot = await resolveWorkerScriptsRoot(project.path);
    const handoffText = makeHandoffText(
      request.projectId,
      project.path,
      builtinSkill.path,
      scriptsRoot,
      executionId
    );
    await beginProjectExecution({ projectId: request.projectId, executionId });
    return handoffText;
  };

  return Object.freeze({ getStatus, pauseCurrent, cancelCurrent, createNativeBridgeHandoffText, resolveNativeWorkerContext });
}
