import {
  acquirePipelineLock,
  releasePipelineLockIfPresent
} from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import { resolve } from 'node:path';

import { fail } from './contracts.mjs';

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export const runWithCleanupEvidence = async (operation, cleanup) => {
  if (typeof operation !== 'function' || typeof cleanup !== 'function') {
    throw new TypeError('protected operation and cleanup are required');
  }
  let primaryFailed = false;
  let primaryError;
  let result;
  try {
    result = await operation();
  } catch (error) {
    primaryFailed = true;
    primaryError = error;
  }
  try {
    await cleanup();
  } catch (cleanupError) {
    if (!primaryFailed) throw cleanupError;
    const combined = new AggregateError(
      [primaryError, cleanupError],
      'protected operation and cleanup both failed',
      { cause: primaryError }
    );
    if (typeof primaryError?.code === 'string') combined.code = primaryError.code;
    throw combined;
  }
  if (primaryFailed) throw primaryError;
  return result;
};

export const createScreenplayRunControlLockExecutor = ({
  acquireLock = acquirePipelineLock,
  releaseLock = releasePipelineLockIfPresent,
  waitForRetry = () => wait(10),
  maxAttempts = 1000
} = {}) => {
  if (typeof acquireLock !== 'function'
    || typeof releaseLock !== 'function'
    || typeof waitForRetry !== 'function'
    || !Number.isSafeInteger(maxAttempts)
    || maxAttempts < 1) {
    throw new TypeError('run-control lock executor dependencies are invalid');
  }
  const localTails = new Map();
  const pendingReleases = new Map();
  const targetKey = target => process.platform === 'win32' ? resolve(target).toLowerCase() : resolve(target);
  const releaseOwned = async (target, lock) => {
    const key = targetKey(target);
    let lastError;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await releaseLock(target, { token: lock.token });
        pendingReleases.delete(key);
        return;
      } catch (error) {
        lastError = error;
        pendingReleases.set(key, lock);
        if (attempt < 2) await waitForRetry();
      }
    }
    throw lastError;
  };

  const serializeLocally = async (target, operation) => {
    const key = targetKey(target);
    const previous = localTails.get(key) ?? null;
    let releaseLocal;
    const current = new Promise((resolve) => { releaseLocal = resolve; });
    localTails.set(key, current);
    try {
      if (previous !== null) await previous;
      return await operation();
    } finally {
      releaseLocal();
      if (localTails.get(key) === current) localTails.delete(key);
    }
  };

  return (target, operation) => {
    if (typeof target !== 'string' || !target || typeof operation !== 'function') {
      throw new TypeError('run-control lock target and operation are required');
    }
    return serializeLocally(target, async () => {
      // Cleanup itself enters this executor. Retry the retained exact owner
      // before acquisition; otherwise cleanup waits on its own abandoned lock.
      const pending = pendingReleases.get(targetKey(target));
      if (pending) {
        try { await releaseOwned(target, pending); }
        catch (cause) {
          throw Object.assign(new Error('运行控制锁释放尚未完成，已保留凭证；请恢复原任务', { cause }), {
            code: 'SCREENPLAY_RUN_CONTROL_RELEASE_PENDING'
          });
        }
      }
      let lock = null;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
          lock = await acquireLock(target, {
            kind: 'screenplay_run_control',
            key: 'authority',
            leaseMode: 'transient'
          }, { checkTransaction: false, recoverStale: attempt % 100 === 0 });
          break;
        } catch (error) {
          // The lower guard already spent its deadline; only target-owner
          // contention belongs to this separate retry budget.
          if (error?.code !== 'PIPELINE_LOCKED' || error.lock?.kind === 'lock_mutation') throw error;
          await waitForRetry();
        }
      }
      if (lock === null) fail('SCREENPLAY_RUN_CONTROL_BUSY', '剧本 run authority 正忙');
      return runWithCleanupEvidence(
        operation,
        () => releaseOwned(target, lock)
      );
    });
  };
};
