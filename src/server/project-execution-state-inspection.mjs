import { lstat, readFile, realpath } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { getImageRevisionPaths } from '../../engine/scripts/lib/image-revision/paths.mjs';
import {
  makeEmptyImageRevisionProgress,
  validateImageRevisionProgress
} from '../../engine/scripts/lib/image-revision/progress-contracts.mjs';
import {
  makeEmptyImageRevisionQueue,
  validateImageRevisionQueue
} from '../../engine/scripts/lib/image-revision/queue-contracts.mjs';
import { validateSupervisorStore } from './gallery/revision-supervisor-state.mjs';
import { PipelineTaskRunnerError, escapesRoot } from './pipeline-task/contracts.mjs';
import {
  canonicalProjectRoot,
  rootPathFromResolution
} from './pipeline-task/runtime-resolution.mjs';

export const MAX_PROJECT_STATE_BYTES = 16 * 1024 * 1024;
export const MAX_PROJECT_LOCK_BYTES = 64 * 1024;
export const API_BATCH_OPERATIONS = new Set(['generate', 'directory_redraw']);
export const GALLERY_IMAGEGEN_LANES = new Set(['gallery-revision', 'gallery-derivation']);
const DERIVATION_OPERATIONS = new Set(['derivation', 'derivation_revision']);

export const projectExecutionBusy = (message = '该项目已有任务或出图会话正在运行') => {
  throw new PipelineTaskRunnerError('PROJECT_TASK_BUSY', message, { status: 409 });
};

export const readDirectProjectJson = async (
  cacheDir,
  targetValue,
  { required = false, maxBytes = MAX_PROJECT_STATE_BYTES } = {}
) => {
  const target = resolve(targetValue);
  const expectedRelative = relative(cacheDir, target);
  if (!expectedRelative || escapesRoot(expectedRelative)) {
    throw new PipelineTaskRunnerError('PROJECT_STATE_UNSAFE', '项目执行状态文件越出 Cache', { status: 409 });
  }
  let info;
  try {
    info = await lstat(target);
  } catch (error) {
    if (!required && error?.code === 'ENOENT') return null;
    throw new PipelineTaskRunnerError('PROJECT_STATE_UNAVAILABLE', '项目执行状态不可读取', { status: 503 });
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > maxBytes) {
    throw new PipelineTaskRunnerError('PROJECT_STATE_UNSAFE', '项目执行状态文件不安全', { status: 409 });
  }
  const canonical = await realpath(target);
  if (escapesRoot(relative(cacheDir, canonical)) || relative(cacheDir, canonical) !== expectedRelative) {
    throw new PipelineTaskRunnerError('PROJECT_STATE_UNSAFE', '项目执行状态文件越出 Cache', { status: 409 });
  }
  try {
    return JSON.parse(await readFile(canonical, 'utf8'));
  } catch {
    throw new PipelineTaskRunnerError('PROJECT_STATE_INVALID', '项目执行状态不是有效 JSON', { status: 409 });
  }
};

export const resolveProjectExecutionCache = async (
  projectId,
  resolveProjectRoot,
  resolveProjectCache,
  migrateProjectLayout
) => {
  const projectRoot = await canonicalProjectRoot(rootPathFromResolution(await resolveProjectRoot(projectId)));
  const resolveContainedCache = async () => {
    const cacheDir = await realpath(await resolveProjectCache(projectRoot, { create: true }));
    if (escapesRoot(relative(projectRoot, cacheDir)) || relative(projectRoot, cacheDir) === '') {
      throw new PipelineTaskRunnerError('PROJECT_STATE_UNSAFE', '项目缓存目录越出项目根目录', { status: 409 });
    }
    return cacheDir;
  };
  await resolveContainedCache();
  await migrateProjectLayout(projectRoot);
  return { projectRoot, cacheDir: await resolveContainedCache() };
};

const readOptionalProjectJson = async (
  projectRoot,
  target,
  label,
  maxBytes = MAX_PROJECT_STATE_BYTES
) => {
  const containment = relative(projectRoot, target);
  if (!containment || escapesRoot(containment)) {
    throw new PipelineTaskRunnerError('PROJECT_STATE_UNSAFE', `${label}越出项目根`, { status: 409 });
  }
  let info;
  try { info = await lstat(target); } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > maxBytes) {
    throw new PipelineTaskRunnerError('PROJECT_STATE_UNSAFE', `${label}不是安全 JSON 文件`, { status: 409 });
  }
  const canonical = await realpath(target);
  if (escapesRoot(relative(projectRoot, canonical))) {
    throw new PipelineTaskRunnerError('PROJECT_STATE_UNSAFE', `${label}越出项目根`, { status: 409 });
  }
  try { return JSON.parse(await readFile(canonical, 'utf8')); } catch {
    throw new PipelineTaskRunnerError('PROJECT_STATE_INVALID', `${label}不是有效 JSON`, { status: 409 });
  }
};

export const readGalleryActivityKinds = async (projectRoot) => {
  const paths = getImageRevisionPaths(projectRoot);
  const supervisorPath = resolve(paths.revisionCacheDir, 'supervisor.json');
  const [rawQueue, rawProgress, rawSupervisor] = await Promise.all([
    readOptionalProjectJson(projectRoot, paths.queuePath, '图库队列'),
    readOptionalProjectJson(projectRoot, paths.progressPath, '图库进度'),
    readOptionalProjectJson(projectRoot, supervisorPath, '图库调度状态')
  ]);
  if (!rawQueue && !rawProgress && !rawSupervisor) return new Set();
  const queue = validateImageRevisionQueue(rawQueue ?? makeEmptyImageRevisionQueue());
  const progress = validateImageRevisionProgress(rawProgress ?? makeEmptyImageRevisionProgress());
  const supervisor = rawSupervisor ? validateSupervisorStore(rawSupervisor) : null;
  const activeBatchIds = new Set(Object.values(progress.items)
    .filter((state) => ['claim_pending', 'generating'].includes(state?.status))
    .map((state) => state.batchId));
  for (const [batchId, record] of Object.entries(supervisor?.batches ?? {})) {
    if (['dispatched', 'active'].includes(record.status)
      || ['pending', 'recovering', 'retry_wait', 'blocked'].includes(record.recovery?.state)) {
      activeBatchIds.add(batchId);
    }
  }
  const result = new Set();
  for (const batchId of activeBatchIds) {
    const items = queue.items.filter((item) => item.batchId === batchId);
    if (!items.length) {
      throw new PipelineTaskRunnerError('PROJECT_STATE_INVALID', '图库活动批次不属于当前队列', { status: 409 });
    }
    const derivation = items.every((item) => DERIVATION_OPERATIONS.has(item.operation));
    const revision = items.every((item) => !DERIVATION_OPERATIONS.has(item.operation));
    if (!derivation && !revision) {
      throw new PipelineTaskRunnerError('PROJECT_STATE_INVALID', '图库活动批次混用了返修与衍生任务', { status: 409 });
    }
    result.add(derivation ? 'derivation' : 'revision');
  }
  return result;
};
