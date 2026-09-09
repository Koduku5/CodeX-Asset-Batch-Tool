import { join } from 'node:path';

import { fail } from './contracts.mjs';
import { episodeOperationIdIsValid } from './episode-extraction-contracts.mjs';

export const GLOBAL_AGENT_SESSION_LIMIT = 12;
export const GLOBAL_EPISODE_TICKET_LIMIT = GLOBAL_AGENT_SESSION_LIMIT;
export const DEFAULT_PROJECT_EPISODE_TICKET_LIMIT = 3;
export const PRODUCTION_NOTE_CONCURRENCY = 3;

export const PROJECT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
export const AGENT_WORK_KINDS = new Set(['episode', 'merge', 'world', 'production_note']);
export const MAX_SCHEDULER_STATE_BYTES = 1024 * 1024;
export const MAX_SCHEDULER_PROJECTS = 4096;
export const MAX_SCHEDULER_OPERATIONS = 4096;
export const MAX_CAPACITY_WAITERS = 4096;
export const MAX_CAPACITY_LOCK_BYTES = 64 * 1024;
export const OWNER_CLASSIFICATION_CONCURRENCY = 16;
export const OWNER_CLASSIFICATION_TIMEOUT_MS = 1_000;

export const schedulerStatePaths = (workspaceRoot) => {
  const root = join(workspaceRoot, 'state', 'screenplay-scheduler');
  return Object.freeze({
    state: join(root, 'scheduler.v1.json'),
    mutationLock: join(root, '.mutation.lock.json'),
    ownerLock: join(root, '.owner.lock.json'),
    agentSlot: (slot) => join(root, 'agent-slots', `slot-${String(slot).padStart(2, '0')}.lock.json`),
    capacityWaiters: join(root, 'capacity-waiters'),
    capacityWaiter: (waiterId) => join(root, 'capacity-waiters', `waiter-${waiterId}.lock.json`)
  });
};

export const initialSchedulerState = () => ({
  protocolVersion: 1,
  sequence: 0,
  projects: [],
  operations: []
});

const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');

export const reserveSchedulerOperationEntry = (state) => {
  if (state.operations.length < MAX_SCHEDULER_OPERATIONS) return;
  const removable = state.operations.findIndex((entry) => (
    entry.kind !== 'run_scheduler' || entry.status === 'completed'
  ));
  if (removable < 0) {
    fail('SCREENPLAY_SCHEDULER_STATE_INVALID', '剧本调度活动 operation 已达到持久上限');
  }
  state.operations.splice(removable, 1);
};

export const validateSchedulerState = (value) => {
  if (!exactKeys(value, ['operations', 'projects', 'protocolVersion', 'sequence'])
    || value.protocolVersion !== 1
    || !Number.isSafeInteger(value.sequence) || value.sequence < 0
    || !Array.isArray(value.projects) || value.projects.length > MAX_SCHEDULER_PROJECTS
    || !Array.isArray(value.operations) || value.operations.length > MAX_SCHEDULER_OPERATIONS) {
    fail('SCREENPLAY_SCHEDULER_STATE_INVALID', '剧本全局调度状态无效');
  }
  const state = structuredClone(value);
  for (const operation of state.operations) {
    if (exactKeys(operation, ['kind', 'operationId', 'result', 'status'])
      && operation.kind === 'run_scheduler') {
      operation.projectId = null;
    }
  }
  const projectIds = new Set();
  let previousAdmission = 0;
  for (const project of state.projects) {
    if (!exactKeys(project, [
      'admissionSequence', 'episodeLastGrantedSequence', 'episodeTicketLimit',
      'mergeReady', 'projectId'
    ])
      || !PROJECT_ID.test(project.projectId) || projectIds.has(project.projectId)
      || !Number.isSafeInteger(project.admissionSequence)
      || project.admissionSequence <= previousAdmission || project.admissionSequence > state.sequence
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
          && project.mergeReady.readySequence <= state.sequence))) {
      fail('SCREENPLAY_SCHEDULER_STATE_INVALID', '剧本项目调度状态无效');
    }
    projectIds.add(project.projectId);
    previousAdmission = project.admissionSequence;
  }
  const operationIds = new Set();
  for (const operation of state.operations) {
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
      && result.maximumActiveMerges <= GLOBAL_AGENT_SESSION_LIMIT;
    const validRun = exactKeys(operation, [
      'kind', 'operationId', 'projectId', 'result', 'status'
    ])
      && operation.kind === 'run_scheduler'
      && (operation.projectId === null || PROJECT_ID.test(operation.projectId))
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
  return state;
};

export const ensureSchedulerProject = (state, projectId) => {
  let project = state.projects.find((entry) => entry.projectId === projectId);
  if (project) return { project, changed: false };
  if (state.projects.length >= MAX_SCHEDULER_PROJECTS) {
    fail('SCREENPLAY_SCHEDULER_STATE_INVALID', '剧本调度项目数超过持久上限');
  }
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

export const publicSchedulerStatus = (state) => Object.freeze({
  globalAgentSessionLimit: GLOBAL_AGENT_SESSION_LIMIT,
  projects: state.projects.map((project) => Object.freeze({
    projectId: project.projectId,
    episodeTicketLimit: project.episodeTicketLimit,
    admissionSequence: project.admissionSequence
  }))
});
