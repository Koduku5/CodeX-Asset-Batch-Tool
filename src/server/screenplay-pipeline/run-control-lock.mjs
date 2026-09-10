import {
  acquirePipelineLock,
  releasePipelineLock
} from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';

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
  releaseLock = releasePipelineLock,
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

  const serializeLocally = async (target, operation) => {
    const previous = localTails.get(target) ?? null;
    let releaseLocal;
    const current = new Promise((resolve) => { releaseLocal = resolve; });
    localTails.set(target, current);
    try {
      if (previous !== null) await previous;
      return await operation();
    } finally {
      releaseLocal();
      if (localTails.get(target) === current) localTails.delete(target);
    }
  };

  return (target, operation) => {
    if (typeof target !== 'string' || !target || typeof operation !== 'function') {
      throw new TypeError('run-control lock target and operation are required');
    }
    return serializeLocally(target, async () => {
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
        () => releaseLock(target, { token: lock.token })
      );
    });
  };
};
