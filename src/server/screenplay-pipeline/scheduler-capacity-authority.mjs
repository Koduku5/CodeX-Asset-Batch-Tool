import { randomUUID } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import {
  acquirePipelineLock,
  classifyTransientPipelineLockOwner,
  readPipelineLock,
  releasePipelineLock,
  releasePipelineLockIfPresent
} from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import { fail } from './contracts.mjs';
import { episodeOperationIdIsValid } from './episode-extraction-contracts.mjs';
import {
  AGENT_WORK_KINDS,
  GLOBAL_AGENT_SESSION_LIMIT,
  PRODUCTION_NOTE_CONCURRENCY,
  MAX_CAPACITY_LOCK_BYTES,
  MAX_CAPACITY_WAITERS,
  OWNER_CLASSIFICATION_CONCURRENCY,
  OWNER_CLASSIFICATION_TIMEOUT_MS,
  PROJECT_ID,
  schedulerStatePaths
} from './scheduler-state-schema.mjs';
import { withSchedulerStateMutation } from './scheduler-state-store.mjs';

const LOCK_RETRY_DELAY_MS = 10;
const CAPACITY_WAITER_ID = /^[a-f0-9]{32}$/u;
const CAPACITY_WAITER_NAME = /^waiter-([a-f0-9]{32})\.lock\.json$/u;
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export const readBoundedSchedulerLock = async (target) => {
  try {
    const info = await lstat(target);
    if (!info.isFile() || info.isSymbolicLink()
      || info.size < 1 || info.size > MAX_CAPACITY_LOCK_BYTES) {
      fail('SCREENPLAY_SCHEDULER_STATE_INVALID', '剧本 Agent 容量 authority 不是有界普通文件');
    }
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  return readPipelineLock(target);
};

const mapConcurrent = async (values, maximumConcurrency, operation) => {
  const results = new Array(values.length);
  let nextIndex = 0;
  const workers = Array.from(
    { length: Math.min(maximumConcurrency, values.length) },
    async () => {
      while (nextIndex < values.length) {
        const index = nextIndex;
        nextIndex += 1;
        results[index] = await operation(values[index], index);
      }
    }
  );
  await Promise.all(workers);
  return results;
};

export const classifySchedulerOwnerBounded = async (lock, { classifyOwner, timeoutMs }) => {
  let timeout;
  try {
    return await Promise.race([
      Promise.resolve().then(() => classifyOwner(lock)).catch(() => 'unknown'),
      new Promise((resolve) => {
        timeout = setTimeout(() => resolve('unknown'), timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timeout);
  }
};

const enqueueCapacityWaiter = async (
  workspaceRoot,
  { pool, projectId, operationId },
  authorizeWait
) => {
  const waiterId = randomUUID().replaceAll('-', '');
  const target = schedulerStatePaths(workspaceRoot).capacityWaiter(waiterId);
  let lock = null;
  try {
    return await withSchedulerStateMutation(workspaceRoot, async (state) => {
      const project = state.projects.find((entry) => entry.projectId === projectId);
      if (!project) fail('SCREENPLAY_SCHEDULER_PROJECT_NOT_ADMITTED', '项目尚未加入剧本调度');
      state.sequence += 1;
      const sequence = state.sequence;
      lock = await acquirePipelineLock(target, {
        kind: 'screenplay_agent_session_waiter',
        key: waiterId,
        waiterId,
        pool,
        projectId,
        operationId,
        sequence,
        leaseMode: 'transient'
      }, { checkTransaction: false, recoverStale: false });
      return {
        changed: true,
        value: Object.freeze({
          waiterId, pool, projectId, operationId, sequence, target, token: lock.token
        })
      };
    }, { authorizeWait });
  } catch (error) {
    if (lock !== null) {
      await releasePipelineLockIfPresent(target, { token: lock.token }).catch(() => undefined);
    }
    throw error;
  }
};

const removeCapacityWaiter = async (waiter) => {
  if (!waiter) return;
  await releasePipelineLockIfPresent(waiter.target, { token: waiter.token });
};

const capacityLeaseIsValid = (lock, slot) => (
  lock?.kind === 'screenplay_agent_session_capacity'
  && lock.slot === slot
  && AGENT_WORK_KINDS.has(lock.workKind)
  && PROJECT_ID.test(lock.projectId ?? '')
  && episodeOperationIdIsValid(lock.key)
);

const readCapacityWaiters = async (workspaceRoot, classification) => {
  const paths = schedulerStatePaths(workspaceRoot);
  const names = await readdir(paths.capacityWaiters).catch((error) => {
    if (error?.code === 'ENOENT') return [];
    throw error;
  });
  const recognizedNames = names.filter((name) => CAPACITY_WAITER_NAME.test(name));
  if (recognizedNames.length > MAX_CAPACITY_WAITERS) {
    fail('SCREENPLAY_SCHEDULER_STATE_INVALID', '剧本 Agent 容量等待者超过持久上限');
  }
  const classified = await mapConcurrent(
    recognizedNames,
    OWNER_CLASSIFICATION_CONCURRENCY,
    async (name) => {
      const match = CAPACITY_WAITER_NAME.exec(name);
      if (!match) return null;
      const target = join(paths.capacityWaiters, name);
      const lock = await readBoundedSchedulerLock(target);
      if (lock === null) return null;
      const valid = lock.kind === 'screenplay_agent_session_waiter'
        && lock.key === match[1]
        && lock.waiterId === match[1]
        && CAPACITY_WAITER_ID.test(lock.waiterId)
        && AGENT_WORK_KINDS.has(lock.pool)
        && PROJECT_ID.test(lock.projectId ?? '')
        && episodeOperationIdIsValid(lock.operationId)
        && Number.isSafeInteger(lock.sequence)
        && lock.sequence > 0;
      if (!valid) fail('SCREENPLAY_SCHEDULER_STATE_INVALID', '剧本 Agent 容量等待 authority 无效');
      const owner = await classifySchedulerOwnerBounded(lock, classification);
      if (['dead', 'identity_mismatch'].includes(owner)) {
        await releasePipelineLockIfPresent(target, { token: lock.token });
        return null;
      }
      return Object.freeze({
        waiterId: lock.waiterId,
        pool: lock.pool,
        projectId: lock.projectId,
        operationId: lock.operationId,
        sequence: lock.sequence,
        target,
        token: lock.token
      });
    }
  );
  const waiters = classified.filter(Boolean);
  return waiters.sort((left, right) => left.sequence - right.sequence
    || left.waiterId.localeCompare(right.waiterId));
};

const readOccupiedCapacity = async (workspaceRoot, classification) => {
  const pathFor = schedulerStatePaths(workspaceRoot).agentSlot;
  const entries = await mapConcurrent(
    Array.from({ length: GLOBAL_AGENT_SESSION_LIMIT }, (_, offset) => offset + 1),
    OWNER_CLASSIFICATION_CONCURRENCY,
    async (slot) => {
      const target = pathFor(slot);
      const lock = await readBoundedSchedulerLock(target);
      if (lock === null) return null;
      if (!capacityLeaseIsValid(lock, slot)) {
        fail('SCREENPLAY_SCHEDULER_STATE_INVALID', '剧本 Agent 容量 authority 无效');
      }
      const owner = await classifySchedulerOwnerBounded(lock, classification);
      if (['dead', 'identity_mismatch'].includes(owner)) {
        await releasePipelineLockIfPresent(target, { token: lock.token });
        return null;
      }
      return Object.freeze({ slot, target, lock });
    }
  );
  return entries.filter(Boolean);
};

const readCapacityAuthoritySnapshot = async (workspaceRoot, classification) => {
  const [occupied, waiters] = await Promise.all([
    readOccupiedCapacity(workspaceRoot, classification),
    readCapacityWaiters(workspaceRoot, classification)
  ]);
  return Object.freeze({ occupied, waiters });
};

const tryAcquirePoolCapacity = async (
  workspaceRoot,
  { pool, projectId, operationId },
  waiter,
  authorizeWait,
  classification
) => {
  let acquiredLease = null;
  try {
    await authorizeWait();
    const authority = await readCapacityAuthoritySnapshot(workspaceRoot, classification);
    await authorizeWait();
    const result = await withSchedulerStateMutation(workspaceRoot, async (state) => {
      const project = state.projects.find((entry) => entry.projectId === projectId);
      if (!project) fail('SCREENPLAY_SCHEDULER_PROJECT_NOT_ADMITTED', '项目尚未加入剧本调度');
      const capacity = GLOBAL_AGENT_SESSION_LIMIT;
      const pathFor = schedulerStatePaths(workspaceRoot).agentSlot;
      await authorizeWait();
      const occupied = [];
      for (let slot = 1; slot <= capacity; slot += 1) {
        const current = await readBoundedSchedulerLock(pathFor(slot));
        if (current !== null) {
          if (!capacityLeaseIsValid(current, slot)) {
            fail('SCREENPLAY_SCHEDULER_STATE_INVALID', '剧本 Agent 容量 authority 无效');
          }
          occupied.push(Object.freeze({ slot, target: pathFor(slot), lock: current }));
        }
      }
      await authorizeWait();
      const classifiedWaiterIds = new Set(authority.waiters.map(({ waiterId }) => waiterId));
      const currentWaiterNames = await readdir(schedulerStatePaths(workspaceRoot).capacityWaiters)
        .catch((error) => {
          if (error?.code === 'ENOENT') return [];
          throw error;
        });
      const unclassifiedWaiterAppeared = currentWaiterNames.some((name) => {
        const match = CAPACITY_WAITER_NAME.exec(name);
        return match !== null && !classifiedWaiterIds.has(match[1]);
      });
      if (unclassifiedWaiterAppeared) return { changed: false, value: null };
      const fairWaiters = [];
      for (const queued of authority.waiters) {
        const current = await readBoundedSchedulerLock(queued.target);
        if (current?.token === queued.token) fairWaiters.push(queued);
      }
      const firstWaiterByProject = new Map();
      const projectUsage = (queued) => occupied.filter(({ lock }) => (
        lock.projectId === queued.projectId
        && (queued.pool === 'merge'
          ? lock.workKind === 'merge'
          : queued.pool === 'world'
            ? lock.workKind === 'world'
            : !['merge', 'world'].includes(lock.workKind))
      )).length;
      const projectLimitFor = (queued) => {
        const queuedProject = state.projects.find((entry) => entry.projectId === queued.projectId);
        if (!queuedProject) return 0;
        return ['merge', 'world'].includes(queued.pool) ? 1
          : queued.pool === 'production_note' ? PRODUCTION_NOTE_CONCURRENCY : queuedProject.episodeTicketLimit;
      };
      for (const queued of fairWaiters) {
        if (!firstWaiterByProject.has(queued.projectId)
          && projectUsage(queued) < projectLimitFor(queued)) {
          firstWaiterByProject.set(queued.projectId, queued);
        }
      }
      const selected = [...firstWaiterByProject.values()]
        .sort((left, right) => (
          (state.projects.find(({ projectId: id }) => id === left.projectId)
            ?.episodeLastGrantedSequence ?? 0)
            - (state.projects.find(({ projectId: id }) => id === right.projectId)
              ?.episodeLastGrantedSequence ?? 0)
          || left.sequence - right.sequence
          || left.projectId.localeCompare(right.projectId)
        ))[0] ?? null;
      if (selected?.waiterId !== waiter.waiterId) {
        return { changed: false, value: null };
      }
      const currentWaiter = await readBoundedSchedulerLock(waiter.target);
      if (currentWaiter === null || currentWaiter.token !== waiter.token) {
        return { changed: false, value: null };
      }
      for (let slot = 1; slot <= capacity; slot += 1) {
        if (occupied.some((entry) => entry.slot === slot)) continue;
        const target = pathFor(slot);
        try {
          const lock = await acquirePipelineLock(target, {
            kind: 'screenplay_agent_session_capacity',
            key: operationId,
            workKind: pool,
            projectId,
            slot,
            leaseMode: 'transient'
          }, { checkTransaction: false, recoverStale: false });
          acquiredLease = Object.freeze({
            pool, projectId, slot, target, token: lock.token
          });
          state.sequence += 1;
          project.episodeLastGrantedSequence = state.sequence;
          return { changed: true, value: acquiredLease };
        } catch (error) {
          if (error?.code !== 'PIPELINE_LOCKED') throw error;
        }
      }
      return { changed: false, value: null };
    }, { authorizeWait });
    acquiredLease = null;
    return result;
  } catch (error) {
    if (acquiredLease !== null) {
      await releasePipelineLockIfPresent(acquiredLease.target, {
        token: acquiredLease.token
      }).catch(() => undefined);
    }
    throw error;
  }
};

export const withScreenplayPoolCapacity = async (
  workspaceRoot,
  {
    pool,
    projectId,
    operationId,
    authorizeWait = async () => {},
    classifyOwner = classifyTransientPipelineLockOwner,
    ownerClassificationTimeoutMs = OWNER_CLASSIFICATION_TIMEOUT_MS
  },
  operation
) => {
  if (!AGENT_WORK_KINDS.has(pool)) {
    throw new TypeError('pool must be episode, merge, world, or production_note');
  }
  if (!PROJECT_ID.test(projectId ?? '')) fail('INVALID_PROJECT_ID', '项目 ID 无效');
  if (!episodeOperationIdIsValid(operationId)) fail('INVALID_OPERATION_ID', 'operationId 格式无效');
  if (typeof authorizeWait !== 'function') throw new TypeError('authorizeWait must be a function');
  if (typeof classifyOwner !== 'function') throw new TypeError('classifyOwner must be a function');
  if (!Number.isSafeInteger(ownerClassificationTimeoutMs) || ownerClassificationTimeoutMs < 1) {
    throw new TypeError('ownerClassificationTimeoutMs must be a positive integer');
  }
  if (typeof operation !== 'function') throw new TypeError('capacity operation must be a function');
  let waiter = await enqueueCapacityWaiter(
    workspaceRoot, { pool, projectId, operationId }, authorizeWait
  );
  let lease = null;
  try {
    while (lease === null) {
      await authorizeWait();
      lease = await tryAcquirePoolCapacity(
        workspaceRoot,
        { pool, projectId, operationId },
        waiter,
        authorizeWait,
        { classifyOwner, timeoutMs: ownerClassificationTimeoutMs }
      );
      if (lease === null) await wait(LOCK_RETRY_DELAY_MS);
    }
    await removeCapacityWaiter(waiter);
    waiter = null;
    await authorizeWait();
    return await operation();
  } finally {
    await removeCapacityWaiter(waiter);
    if (lease !== null) await releasePipelineLock(lease.target, { token: lease.token });
  }
};
