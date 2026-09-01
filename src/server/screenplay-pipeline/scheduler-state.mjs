import {
  acquirePipelineLock,
  classifyTransientPipelineLockOwner,
  releasePipelineLock
} from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import { fail } from './contracts.mjs';
import { episodeOperationIdIsValid } from './episode-extraction-contracts.mjs';
import {
  classifySchedulerOwnerBounded,
  readBoundedSchedulerLock
} from './scheduler-capacity-authority.mjs';
import {
  ensureSchedulerProject,
  GLOBAL_EPISODE_TICKET_LIMIT,
  OWNER_CLASSIFICATION_TIMEOUT_MS,
  PROJECT_ID,
  publicSchedulerStatus,
  reserveSchedulerOperationEntry,
  schedulerStatePaths,
  validateSchedulerState
} from './scheduler-state-schema.mjs';
import {
  readSchedulerStateDocument,
  withSchedulerStateMutation
} from './scheduler-state-store.mjs';

export {
  DEFAULT_PROJECT_EPISODE_TICKET_LIMIT,
  GLOBAL_AGENT_SESSION_LIMIT,
  GLOBAL_EPISODE_TICKET_LIMIT
} from './scheduler-state-schema.mjs';
export { withScreenplayPoolCapacity } from './scheduler-capacity-authority.mjs';

export const admitScreenplaySchedulerProject = async (workspaceRoot, projectId) => {
  if (!PROJECT_ID.test(projectId ?? '')) fail('INVALID_PROJECT_ID', '项目 ID 无效');
  return withSchedulerStateMutation(workspaceRoot, async (state) => {
    const admitted = ensureSchedulerProject(state, projectId);
    return { changed: admitted.changed, value: Object.freeze({ ...admitted.project }) };
  });
};

export const deregisterScreenplaySchedulerProject = async (workspaceRoot, projectId) => {
  if (!PROJECT_ID.test(projectId ?? '')) fail('INVALID_PROJECT_ID', '项目 ID 无效');
  return withSchedulerStateMutation(workspaceRoot, async (state) => {
    const index = state.projects.findIndex((entry) => entry.projectId === projectId);
    if (index < 0) return { changed: false, value: false };
    state.projects.splice(index, 1);
    state.operations = state.operations.filter((entry) => !(
      entry.kind === 'configure_episode_tickets' && entry.projectId === projectId
    ));
    return { changed: true, value: true };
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
  return withSchedulerStateMutation(workspaceRoot, async (state) => {
    const replay = state.operations.find((entry) => entry.operationId === operationId);
    if (replay) {
      if (replay.projectId !== projectId || replay.episodeTicketLimit !== limit) {
        fail('SCREENPLAY_SCHEDULER_OPERATION_CONFLICT', '调度配置 operation 已绑定其他请求');
      }
      return { changed: false, value: Object.freeze({ projectId, episodeTicketLimit: limit }) };
    }
    const admitted = ensureSchedulerProject(state, projectId);
    admitted.project.episodeTicketLimit = limit;
    reserveSchedulerOperationEntry(state);
    state.operations.push({
      kind: 'configure_episode_tickets', operationId, projectId, episodeTicketLimit: limit
    });
    return { changed: true, value: Object.freeze({ projectId, episodeTicketLimit: limit }) };
  });
};

export const readScreenplaySchedulerStatus = async (workspaceRoot) => (
  publicSchedulerStatus(await readSchedulerStateDocument(workspaceRoot))
);

export const readScreenplaySchedulerActivity = async (
  workspaceRoot,
  projectId,
  {
    classifyOwner = classifyTransientPipelineLockOwner,
    ownerClassificationTimeoutMs = OWNER_CLASSIFICATION_TIMEOUT_MS
  } = {}
) => {
  if (!PROJECT_ID.test(projectId ?? '')) fail('INVALID_PROJECT_ID', '项目 ID 无效');
  if (typeof classifyOwner !== 'function'
    || !Number.isSafeInteger(ownerClassificationTimeoutMs)
    || ownerClassificationTimeoutMs < 1) {
    throw new TypeError('scheduler activity classification is invalid');
  }
  const state = await readSchedulerStateDocument(workspaceRoot);
  const runningOperations = state.operations.filter((entry) => (
    entry.kind === 'run_scheduler'
    && entry.status === 'running'
  ));
  if (runningOperations.length === 0) return Object.freeze({ active: false, operationId: null });
  const owner = await readBoundedSchedulerLock(schedulerStatePaths(workspaceRoot).ownerLock);
  if (owner === null) return Object.freeze({ active: false, operationId: null });
  const operation = runningOperations.find(({ operationId }) => operationId === owner.key);
  if (operation === undefined) {
    return Object.freeze({ active: false, operationId: null });
  }
  if (owner.kind !== 'screenplay_scheduler' || owner.leaseMode !== 'transient') {
    fail('SCREENPLAY_SCHEDULER_STATE_INVALID', '剧本 scheduler owner 与活动 operation 不一致');
  }
  if (operation.projectId !== null && operation.projectId !== projectId) {
    return Object.freeze({ active: false, operationId: null });
  }
  const classification = await classifySchedulerOwnerBounded(owner, {
    classifyOwner,
    timeoutMs: ownerClassificationTimeoutMs
  });
  return Object.freeze({
    active: !['dead', 'identity_mismatch'].includes(classification),
    operationId: operation.operationId
  });
};

export const readScreenplaySchedulerState = async (workspaceRoot) => (
  Object.freeze(validateSchedulerState(await readSchedulerStateDocument(workspaceRoot)))
);

export const recordEpisodeTicketGrant = async (workspaceRoot, projectId) => (
  withSchedulerStateMutation(workspaceRoot, async (state) => {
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
  withSchedulerStateMutation(workspaceRoot, async (state) => {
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
  withSchedulerStateMutation(workspaceRoot, async (state) => {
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

export const beginScreenplaySchedulerOperation = async (
  workspaceRoot,
  { operationId, projectId = null }
) => {
  if (!episodeOperationIdIsValid(operationId)) fail('INVALID_OPERATION_ID', 'operationId 格式无效');
  if (projectId !== null && !PROJECT_ID.test(projectId)) fail('INVALID_PROJECT_ID', '项目 ID 无效');
  return withSchedulerStateMutation(workspaceRoot, async (state) => {
    const existing = state.operations.find((entry) => entry.operationId === operationId);
    if (existing) {
      if (existing.kind !== 'run_scheduler' || existing.projectId !== projectId) {
        fail('SCREENPLAY_SCHEDULER_OPERATION_CONFLICT', 'operation 已绑定其他调度请求');
      }
      const retainedOperations = state.operations.filter((entry) => (
        entry.operationId === operationId
        || entry.kind !== 'run_scheduler'
        || entry.status !== 'running'
      ));
      const prunedOrphans = retainedOperations.length !== state.operations.length;
      if (prunedOrphans) state.operations = retainedOperations;
      return {
        changed: prunedOrphans,
        value: Object.freeze({
          replayed: existing.status === 'completed',
          result: existing.result === null ? null : Object.freeze({ ...existing.result })
        })
      };
    }
    state.operations = state.operations.filter((entry) => (
      entry.kind !== 'run_scheduler' || entry.status !== 'running'
    ));
    reserveSchedulerOperationEntry(state);
    state.operations.push({
      kind: 'run_scheduler', operationId, projectId, status: 'running', result: null
    });
    return { changed: true, value: Object.freeze({ replayed: false, result: null }) };
  });
};

export const completeScreenplaySchedulerOperation = async (
  workspaceRoot,
  operationId,
  result
) => withSchedulerStateMutation(workspaceRoot, async (state) => {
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

export const withScreenplaySchedulerOwner = async (workspaceRoot, operationId, operation) => {
  if (!episodeOperationIdIsValid(operationId)) fail('INVALID_OPERATION_ID', 'operationId 格式无效');
  if (typeof operation !== 'function') throw new TypeError('scheduler operation must be a function');
  const target = schedulerStatePaths(workspaceRoot).ownerLock;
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

export const screenplaySchedulerStatePaths = schedulerStatePaths;
