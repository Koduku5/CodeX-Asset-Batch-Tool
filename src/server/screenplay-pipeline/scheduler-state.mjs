import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import {
  acquirePipelineLock,
  classifyTransientPipelineLockOwner,
  readPipelineLock,
  releasePipelineLock
} from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { fail } from './contracts.mjs';
import { episodeOperationIdIsValid } from './episode-extraction-contracts.mjs';

export const GLOBAL_EPISODE_TICKET_LIMIT = 12;
export const DEFAULT_PROJECT_EPISODE_TICKET_LIMIT = 3;
export const GLOBAL_MERGE_TICKET_LIMIT = 4;

const PROJECT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const MAX_LOCK_ATTEMPTS = 1000;
const LOCK_RETRY_DELAY_MS = 10;
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const STATE_MUTATIONS = new Map();
const statePaths = (workspaceRoot) => {
  const root = join(workspaceRoot, 'state', 'screenplay-scheduler');
  return Object.freeze({
    state: join(root, 'scheduler.v1.json'),
    mutationLock: join(root, '.mutation.lock.json'),
    ownerLock: join(root, '.owner.lock.json'),
    episodeSlot: (slot) => join(root, 'episode-slots', `slot-${String(slot).padStart(2, '0')}.lock.json`),
    mergeSlot: (slot) => join(root, 'merge-slots', `slot-${String(slot).padStart(2, '0')}.lock.json`)
  });
};
const initialState = () => ({ protocolVersion: 1, sequence: 0, projects: [], operations: [] });
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');

const validateState = (value) => {
  if (!exactKeys(value, ['operations', 'projects', 'protocolVersion', 'sequence'])
    || value.protocolVersion !== 1
    || !Number.isSafeInteger(value.sequence) || value.sequence < 0
    || !Array.isArray(value.projects) || !Array.isArray(value.operations)) {
    fail('SCREENPLAY_SCHEDULER_STATE_INVALID', '剧本全局调度状态无效');
  }
  const projectIds = new Set();
  let previousAdmission = 0;
  for (const project of value.projects) {
    if (!exactKeys(project, [
      'admissionSequence', 'episodeLastGrantedSequence', 'episodeTicketLimit',
      'mergeReady', 'projectId'
    ])
      || !PROJECT_ID.test(project.projectId) || projectIds.has(project.projectId)
      || !Number.isSafeInteger(project.admissionSequence)
      || project.admissionSequence <= previousAdmission || project.admissionSequence > value.sequence
      || !Number.isSafeInteger(project.episodeLastGrantedSequence)
      || project.episodeLastGrantedSequence < 0
      || !Number.isSafeInteger(project.episodeTicketLimit)
      || project.episodeTicketLimit < 1
      || project.episodeTicketLimit > GLOBAL_EPISODE_TICKET_LIMIT
      || !(project.mergeReady === null
        || (exactKeys(project.mergeReady, ['blockId', 'readySequence'])
          && /^block-[0-9]{3,}$/u.test(project.mergeReady.blockId)
          && Number.isSafeInteger(project.mergeReady.readySequence)
          && project.mergeReady.readySequence > 0
          && project.mergeReady.readySequence <= value.sequence))) {
      fail('SCREENPLAY_SCHEDULER_STATE_INVALID', '剧本项目调度状态无效');
    }
    projectIds.add(project.projectId);
    previousAdmission = project.admissionSequence;
  }
  const operationIds = new Set();
  for (const operation of value.operations) {
    const validConfigure = exactKeys(
      operation,
      ['episodeTicketLimit', 'kind', 'operationId', 'projectId']
    )
      && operation.kind === 'configure_episode_tickets'
      && projectIds.has(operation.projectId)
      && Number.isSafeInteger(operation.episodeTicketLimit)
      && operation.episodeTicketLimit >= 1
      && operation.episodeTicketLimit <= GLOBAL_EPISODE_TICKET_LIMIT;
    const validRunResult = (result) => exactKeys(result, [
      'maximumActiveEpisodes', 'maximumActiveMerges', 'operationId'
    ])
      && result.operationId === operation.operationId
      && Number.isSafeInteger(result.maximumActiveEpisodes)
      && result.maximumActiveEpisodes >= 0
      && result.maximumActiveEpisodes <= GLOBAL_EPISODE_TICKET_LIMIT
      && Number.isSafeInteger(result.maximumActiveMerges)
      && result.maximumActiveMerges >= 0
      && result.maximumActiveMerges <= GLOBAL_MERGE_TICKET_LIMIT;
    const validRun = exactKeys(operation, ['kind', 'operationId', 'result', 'status'])
      && operation.kind === 'run_scheduler'
      && ['running', 'completed'].includes(operation.status)
      && (operation.status === 'running'
        ? operation.result === null
        : validRunResult(operation.result));
    if (!episodeOperationIdIsValid(operation.operationId)
      || operationIds.has(operation.operationId)
      || (!validConfigure && !validRun)) {
      fail('SCREENPLAY_SCHEDULER_STATE_INVALID', '剧本调度 operation journal 无效');
    }
    operationIds.add(operation.operationId);
  }
  return structuredClone(value);
};

const readState = async (workspaceRoot) => {
  try {
    return validateState(JSON.parse(await readFile(statePaths(workspaceRoot).state, 'utf8')));
  } catch (error) {
    if (error?.code === 'ENOENT') return initialState();
    if (error?.code === 'SCREENPLAY_SCHEDULER_STATE_INVALID') throw error;
    fail('SCREENPLAY_SCHEDULER_STATE_INVALID', '剧本全局调度状态无法读取', error);
  }
};

const writeState = async (workspaceRoot, value) => {
  const validated = validateState(value);
  const target = statePaths(workspaceRoot).state;
  await mkdir(dirname(target), { recursive: true });
  await writeJsonFileAtomic(target, validated);
  return validated;
};

const withMutation = async (workspaceRoot, operation) => {
  const target = statePaths(workspaceRoot).mutationLock;
  const previous = STATE_MUTATIONS.get(target) ?? Promise.resolve();
  const mutate = async () => {
    let lock = null;
    for (let attempt = 0; attempt < MAX_LOCK_ATTEMPTS && lock === null; attempt += 1) {
      try {
        lock = await acquirePipelineLock(target, {
          kind: 'screenplay_scheduler_state', key: 'global', leaseMode: 'transient'
        }, {
          checkTransaction: false,
          recoverStale: attempt % 100 === 0
        });
      } catch (error) {
        if (error?.code !== 'PIPELINE_LOCKED') throw error;
        await wait(LOCK_RETRY_DELAY_MS);
      }
    }
    if (lock === null) {
      fail('SCREENPLAY_SCHEDULER_STATE_BUSY', '剧本调度状态更新容量获取超时');
    }
    try {
      const state = await readState(workspaceRoot);
      const mutated = await operation(state);
      if (mutated.changed) await writeState(workspaceRoot, state);
      return mutated.value;
    } finally {
      await releasePipelineLock(target, { token: lock.token });
    }
  };
  const result = previous.then(mutate);
  const tail = result.then(() => undefined, () => undefined);
  STATE_MUTATIONS.set(target, tail);
  return result.finally(() => {
    if (STATE_MUTATIONS.get(target) === tail) STATE_MUTATIONS.delete(target);
  });
};

const ensureProject = (state, projectId) => {
  let project = state.projects.find((entry) => entry.projectId === projectId);
  if (project) return { project, changed: false };
  state.sequence += 1;
  project = {
    projectId,
    admissionSequence: state.sequence,
    episodeTicketLimit: DEFAULT_PROJECT_EPISODE_TICKET_LIMIT,
    episodeLastGrantedSequence: 0,
    mergeReady: null
  };
  state.projects.push(project);
  return { project, changed: true };
};

const publicStatus = (state) => Object.freeze({
  globalEpisodeTicketLimit: GLOBAL_EPISODE_TICKET_LIMIT,
  globalMergeTicketLimit: GLOBAL_MERGE_TICKET_LIMIT,
  projects: state.projects.map((project) => Object.freeze({
    projectId: project.projectId,
    episodeTicketLimit: project.episodeTicketLimit,
    admissionSequence: project.admissionSequence
  }))
});

export const admitScreenplaySchedulerProject = async (workspaceRoot, projectId) => {
  if (!PROJECT_ID.test(projectId ?? '')) fail('INVALID_PROJECT_ID', '项目 ID 无效');
  return withMutation(workspaceRoot, async (state) => {
    const admitted = ensureProject(state, projectId);
    return { changed: admitted.changed, value: Object.freeze({ ...admitted.project }) };
  });
};

export const configureEpisodeTicketLimit = async (
  workspaceRoot,
  { projectId, limit, operationId }
) => {
  if (!PROJECT_ID.test(projectId ?? '')) fail('INVALID_PROJECT_ID', '项目 ID 无效');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > GLOBAL_EPISODE_TICKET_LIMIT) {
    fail('INVALID_EPISODE_TICKET_LIMIT', '单项目 episode ticket 上限必须为 1–12');
  }
  if (!episodeOperationIdIsValid(operationId)) fail('INVALID_OPERATION_ID', 'operationId 格式无效');
  return withMutation(workspaceRoot, async (state) => {
    const replay = state.operations.find((entry) => entry.operationId === operationId);
    if (replay) {
      if (replay.projectId !== projectId || replay.episodeTicketLimit !== limit) {
        fail('SCREENPLAY_SCHEDULER_OPERATION_CONFLICT', '调度配置 operation 已绑定其他请求');
      }
      return { changed: false, value: Object.freeze({ projectId, episodeTicketLimit: limit }) };
    }
    const admitted = ensureProject(state, projectId);
    admitted.project.episodeTicketLimit = limit;
    state.operations.push({
      kind: 'configure_episode_tickets', operationId, projectId, episodeTicketLimit: limit
    });
    return { changed: true, value: Object.freeze({ projectId, episodeTicketLimit: limit }) };
  });
};

export const readScreenplaySchedulerStatus = async (workspaceRoot) => (
  publicStatus(await readState(workspaceRoot))
);

export const readScreenplaySchedulerState = async (workspaceRoot) => (
  Object.freeze(validateState(await readState(workspaceRoot)))
);

export const recordEpisodeTicketGrant = async (workspaceRoot, projectId) => (
  withMutation(workspaceRoot, async (state) => {
    const project = state.projects.find((entry) => entry.projectId === projectId);
    if (!project) fail('SCREENPLAY_SCHEDULER_PROJECT_NOT_ADMITTED', '项目尚未加入剧本调度');
    state.sequence += 1;
    project.episodeLastGrantedSequence = state.sequence;
    return {
      changed: true,
      value: Object.freeze({
        sequence: state.sequence,
        projectId,
        episodeTicketLimit: project.episodeTicketLimit
      })
    };
  })
);

export const markMergeBlockReady = async (workspaceRoot, projectId, blockId) => (
  withMutation(workspaceRoot, async (state) => {
    const project = state.projects.find((entry) => entry.projectId === projectId);
    if (!project) fail('SCREENPLAY_SCHEDULER_PROJECT_NOT_ADMITTED', '项目尚未加入剧本调度');
    if (!/^block-[0-9]{3,}$/u.test(blockId ?? '')) {
      fail('MERGE_BLOCK_NOT_FOUND', '归并块 ID 无效');
    }
    if (project.mergeReady?.blockId === blockId) {
      return { changed: false, value: Object.freeze({ ...project.mergeReady }) };
    }
    state.sequence += 1;
    project.mergeReady = { blockId, readySequence: state.sequence };
    return { changed: true, value: Object.freeze({ ...project.mergeReady }) };
  })
);

export const clearMergeBlockReady = async (workspaceRoot, projectId, blockId = null) => (
  withMutation(workspaceRoot, async (state) => {
    const project = state.projects.find((entry) => entry.projectId === projectId);
    if (!project) fail('SCREENPLAY_SCHEDULER_PROJECT_NOT_ADMITTED', '项目尚未加入剧本调度');
    if (project.mergeReady === null) return { changed: false, value: null };
    if (blockId !== null && project.mergeReady.blockId !== blockId) {
      fail('SCREENPLAY_SCHEDULER_MERGE_READY_CONFLICT', 'merge ready 状态属于其他归并块');
    }
    project.mergeReady = null;
    return { changed: true, value: null };
  })
);

export const beginScreenplaySchedulerOperation = async (workspaceRoot, operationId) => (
  withMutation(workspaceRoot, async (state) => {
    const existing = state.operations.find((entry) => entry.operationId === operationId);
    if (existing) {
      if (existing.kind !== 'run_scheduler') {
        fail('SCREENPLAY_SCHEDULER_OPERATION_CONFLICT', 'operation 已绑定其他调度请求');
      }
      return {
        changed: false,
        value: Object.freeze({
          replayed: existing.status === 'completed',
          result: existing.result === null ? null : Object.freeze({ ...existing.result })
        })
      };
    }
    state.operations.push({
      kind: 'run_scheduler', operationId, status: 'running', result: null
    });
    return { changed: true, value: Object.freeze({ replayed: false, result: null }) };
  })
);

export const completeScreenplaySchedulerOperation = async (
  workspaceRoot,
  operationId,
  result
) => withMutation(workspaceRoot, async (state) => {
  const existing = state.operations.find((entry) => entry.operationId === operationId);
  if (!existing || existing.kind !== 'run_scheduler') {
    fail('SCREENPLAY_SCHEDULER_OPERATION_CONFLICT', 'scheduler operation journal 不属于本次运行');
  }
  if (existing.status === 'completed') {
    if (JSON.stringify(existing.result) !== JSON.stringify(result)) {
      fail('SCREENPLAY_SCHEDULER_OPERATION_CONFLICT', 'scheduler operation 已提交不同结果');
    }
    return { changed: false, value: Object.freeze({ ...existing.result }) };
  }
  existing.status = 'completed';
  existing.result = structuredClone(result);
  return { changed: true, value: Object.freeze({ ...result }) };
});

const tryAcquirePoolCapacity = async (
  workspaceRoot,
  { pool, projectId, operationId }
) => withMutation(workspaceRoot, async (state) => {
  const project = state.projects.find((entry) => entry.projectId === projectId);
  if (!project) fail('SCREENPLAY_SCHEDULER_PROJECT_NOT_ADMITTED', '项目尚未加入剧本调度');
  const capacity = pool === 'episode'
    ? GLOBAL_EPISODE_TICKET_LIMIT
    : GLOBAL_MERGE_TICKET_LIMIT;
  const projectLimit = pool === 'episode' ? project.episodeTicketLimit : 1;
  const pathFor = pool === 'episode'
    ? statePaths(workspaceRoot).episodeSlot
    : statePaths(workspaceRoot).mergeSlot;
  const occupied = [];
  for (let slot = 1; slot <= capacity; slot += 1) {
    const target = pathFor(slot);
    const lock = await readPipelineLock(target);
    if (lock === null) continue;
    const owner = await classifyTransientPipelineLockOwner(lock);
    if (!['dead', 'identity_mismatch'].includes(owner)) occupied.push({ slot, target, lock });
  }
  if (occupied.filter(({ lock }) => lock.projectId === projectId).length >= projectLimit) {
    return { changed: false, value: null };
  }
  for (let slot = 1; slot <= capacity; slot += 1) {
    if (occupied.some((entry) => entry.slot === slot)) continue;
    const target = pathFor(slot);
    try {
      const lock = await acquirePipelineLock(target, {
        kind: `screenplay_${pool}_capacity`,
        key: operationId,
        projectId,
        slot,
        leaseMode: 'transient'
      }, { checkTransaction: false, recoverStale: true });
      return {
        changed: false,
        value: Object.freeze({ pool, projectId, slot, target, token: lock.token })
      };
    } catch (error) {
      if (error?.code !== 'PIPELINE_LOCKED') throw error;
    }
  }
  return { changed: false, value: null };
});

export const withScreenplayPoolCapacity = async (
  workspaceRoot,
  { pool, projectId, operationId },
  operation
) => {
  if (!['episode', 'merge'].includes(pool)) throw new TypeError('pool must be episode or merge');
  if (!PROJECT_ID.test(projectId ?? '')) fail('INVALID_PROJECT_ID', '项目 ID 无效');
  if (!episodeOperationIdIsValid(operationId)) fail('INVALID_OPERATION_ID', 'operationId 格式无效');
  if (typeof operation !== 'function') throw new TypeError('capacity operation must be a function');
  let lease = null;
  for (let attempt = 0; attempt < MAX_LOCK_ATTEMPTS && lease === null; attempt += 1) {
    lease = await tryAcquirePoolCapacity(workspaceRoot, { pool, projectId, operationId });
    if (lease === null) await wait(LOCK_RETRY_DELAY_MS);
  }
  if (lease === null) {
    fail(
      pool === 'episode' ? 'SCREENPLAY_EPISODE_CAPACITY_BUSY' : 'SCREENPLAY_MERGE_CAPACITY_BUSY',
      `${pool} pool 容量获取超时`
    );
  }
  try {
    return await operation();
  } finally {
    await releasePipelineLock(lease.target, { token: lease.token });
  }
};

export const withScreenplaySchedulerOwner = async (workspaceRoot, operationId, operation) => {
  if (!episodeOperationIdIsValid(operationId)) fail('INVALID_OPERATION_ID', 'operationId 格式无效');
  if (typeof operation !== 'function') throw new TypeError('scheduler operation must be a function');
  const target = statePaths(workspaceRoot).ownerLock;
  let lock;
  try {
    lock = await acquirePipelineLock(target, {
      kind: 'screenplay_scheduler', key: operationId, leaseMode: 'transient'
    }, { checkTransaction: false });
  } catch (error) {
    if (error?.code === 'PIPELINE_LOCKED') {
      fail('SCREENPLAY_SCHEDULER_BUSY', '已有独立 scheduler 实例持有全局调度权威', error);
    }
    throw error;
  }
  try {
    return await operation();
  } finally {
    await releasePipelineLock(target, { token: lock.token });
  }
};

export const screenplaySchedulerStatePaths = statePaths;
