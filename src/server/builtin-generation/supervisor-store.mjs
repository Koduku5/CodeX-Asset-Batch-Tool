import { randomUUID } from 'node:crypto';
import { lstat, readFile, rename, rm, unlink } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { resolveProjectStorageOwnerRoot } from '../project-storage/layout.mjs';
import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { validateBuiltinGenerationRun } from './supervisor-state.mjs';
import {
  classifyTransientPipelineLockOwner,
  publishJsonExclusive,
  readPipelineLock
} from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';

const STATE_FILENAME = 'builtin-generation-run.v1.json';
const STATE_LOCK_RETRY_LIMIT = 500;
const STATE_LOCK_RETRY_DELAY_MS = 10;
const PROCESS_START_TIME = new Date(Date.now() - process.uptime() * 1000).toISOString();
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const rootPathFromResolution = (resolution, fail) => {
  const root = typeof resolution === 'string' ? resolution : resolution?.rootPath;
  if (typeof root !== 'string' || !root) {
    fail('PROJECT_ROOT_UNAVAILABLE', '项目根不可用', { status: 503 });
  }
  return root;
};

export const createProjectSerialExecutor = () => {
  const serial = new Map();
  return async (projectId, operation) => {
    const previous = serial.get(projectId) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(operation);
    serial.set(projectId, current);
    try {
      return await current;
    } finally {
      if (serial.get(projectId) === current) serial.delete(projectId);
    }
  };
};

export const createBuiltinGenerationSupervisorStore = ({ resolveProjectRoot, fail }) => {
  const storageFor = async (projectId, { create = false } = {}) => {
    const root = rootPathFromResolution(await resolveProjectRoot(projectId), fail);
    const ownerRoot = await resolveProjectStorageOwnerRoot(root, 'promptStudio', { create });
    return ownerRoot ? join(ownerRoot, STATE_FILENAME) : null;
  };

  const readRun = async (projectId) => {
    const path = await storageFor(projectId);
    if (!path) return null;
    let info;
    try {
      info = await lstat(path);
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
    if (!info.isFile() || info.isSymbolicLink() || info.size > 64 * 1024) {
      fail('SUPERVISOR_STATE_UNSAFE', '内置出图 supervisor 状态文件不安全');
    }
    try {
      return validateBuiltinGenerationRun(JSON.parse(await readFile(path, 'utf8')));
    } catch (error) {
      fail('SUPERVISOR_STATE_INVALID', '内置出图 supervisor 状态无法读取', { cause: error });
    }
  };

  const writeRun = async (projectId, run) => {
    const path = await storageFor(projectId, { create: true });
    await writeJsonFileAtomic(path, validateBuiltinGenerationRun(run));
    return run;
  };

  const withRunFileLock = async (projectId, operation) => {
    const statePath = await storageFor(projectId, { create: true });
    // Keep the lock beside the protected state. A separately replaceable lock
    // subdirectory would let a junction swap split two writers across different
    // physical lock roots while both still mutate this one state file.
    const lockPath = `${statePath}.mutation.lock`;
    let acquired = null;
    let lastBusy = null;
    for (let attempt = 0; attempt < STATE_LOCK_RETRY_LIMIT; attempt += 1) {
      const timestamp = new Date().toISOString();
      const candidate = {
        protocolVersion: 2,
        leaseMode: 'transient',
        kind: 'builtin_generation_supervisor_state',
        key: projectId,
        processId: process.pid,
        processStartTime: PROCESS_START_TIME,
        host: hostname(),
        token: randomUUID(),
        createdAt: timestamp,
        updatedAt: timestamp
      };
      try {
        await publishJsonExclusive(lockPath, candidate, { forceLink: true });
        acquired = candidate;
        break;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        const existing = await readPipelineLock(lockPath);
        const ownerState = await classifyTransientPipelineLockOwner(existing);
        if (ownerState === 'dead' || ownerState === 'identity_mismatch') {
          const quarantinePath = `${lockPath}.stale.${existing.token}.${randomUUID()}`;
          try {
            await rename(lockPath, quarantinePath);
            await rm(quarantinePath, { force: true }).catch(() => {});
            continue;
          } catch (staleError) {
            if (staleError?.code === 'ENOENT') continue;
          }
        }
        lastBusy = error;
        await wait(STATE_LOCK_RETRY_DELAY_MS);
      }
    }
    if (acquired === null) {
      fail('SUPERVISOR_STATE_BUSY', '内置出图 supervisor 状态正在被另一个实例安全更新', {
        cause: lastBusy
      });
    }
    try {
      return await operation();
    } finally {
      const current = await readPipelineLock(lockPath);
      if (current?.token !== acquired.token) {
        fail('SUPERVISOR_STATE_LOCK_LOST', '内置出图 supervisor 状态锁身份已变化');
      }
      await unlink(lockPath);
    }
  };

  const sameObservedRun = (current, observedRun) => Boolean(
    current
    && observedRun
    && current.runId === observedRun.runId
    && isDeepStrictEqual(current, observedRun)
  );

  const withObservedRun = async (projectId, observedRun, operation) => {
    if (!observedRun || typeof operation !== 'function') {
      throw new TypeError('observed run and operation are required');
    }
    let operationPromise = null;
    const observed = await withRunFileLock(projectId, async () => {
      const current = await readRun(projectId);
      if (!sameObservedRun(current, observedRun)) {
        return Object.freeze({ matched: false, run: current });
      }
      // Invoke while the observed snapshot is still protected, but never keep
      // the run-state lock across an unbounded control or recovery await. A
      // newer user intent can therefore be persisted immediately and will win
      // the following observed-run commit/reconcile.
      operationPromise = Promise.resolve(operation(current)).then(
        (value) => Object.freeze({ ok: true, value }),
        (error) => Object.freeze({ ok: false, error })
      );
      return Object.freeze({ matched: true, run: current });
    });
    if (!observed.matched) {
      return Object.freeze({ ...observed, value: null });
    }
    const outcome = await operationPromise;
    if (!outcome.ok) throw outcome.error;
    return Object.freeze({ ...observed, value: outcome.value });
  };

  const commitObservedRun = async (projectId, observedRun, mutate) => {
    if (!observedRun || typeof mutate !== 'function') {
      throw new TypeError('observed run and synchronous mutator are required');
    }
    return withRunFileLock(projectId, async () => {
      const current = await readRun(projectId);
      if (!sameObservedRun(current, observedRun)) {
        return Object.freeze({ committed: false, run: current });
      }
      const next = mutate(current);
      if (next && typeof next.then === 'function') {
        throw new TypeError('run mutator must not perform asynchronous work while locked');
      }
      await writeRun(projectId, next);
      return Object.freeze({ committed: true, run: next });
    });
  };

  return Object.freeze({
    readRun, writeRun, withRunFileLock, withObservedRun, commitObservedRun
  });
};
