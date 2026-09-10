import fs from "node:fs/promises";
import path from "node:path";

import {
  acquirePipelineLock,
  releasePipelineLock,
} from "../lock-protocol.mjs";
import { screenplayStoragePaths } from "../../project-storage-layout.mjs";

export const PIPELINE_TRANSACTION_GUARD_NAME = ".pipeline.transaction.lock";

const GUARD_KIND = "pipeline_transaction";
const GUARD_KEY = "cache_transaction";
const GUARD_WAIT_MS = 10;
const GUARD_TIMEOUT_MS = 5000;
const GUARD_RELEASE_ATTEMPTS = 3;
const GUARD_RELEASE_WAIT_MS = 10;
const GUARD_RELEASE_PENDING = "PIPELINE_TRANSACTION_GUARD_RELEASE_PENDING";
const LOCK_MUTATION_GUARD_NAME = ".pipeline.mutation.lock";

const pendingGuardReleases = new Map();
const transactionTails = new Map();
let transactionGuardRelease = releasePipelineLock;

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const guardKey = (guardPath) => {
  const resolved = path.resolve(guardPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};

const guardExists = async (guardPath) => {
  try {
    await fs.lstat(guardPath);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
};

const readJson = async (target) => {
  try {
    return JSON.parse(await fs.readFile(target, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
};

const mutationPathForGuard = (guard) => {
  if (guard.mutationPath) return guard.mutationPath;
  const guardDirectory = path.dirname(guard.guardPath);
  if (path.basename(guardDirectory) === "locks"
    && path.basename(path.dirname(guardDirectory)) === ".runtime") {
    const cacheRoot = path.dirname(path.dirname(guardDirectory));
    return screenplayStoragePaths(cacheRoot).mutationLock;
  }
  return path.join(guardDirectory, LOCK_MUTATION_GUARD_NAME);
};

const captureOwnedMutationGuard = async (guard) => {
  if (guard.mutationToken) return;
  const { guardPath } = guard;
  const mutationPath = mutationPathForGuard(guard);
  const mutation = await readJson(mutationPath);
  if (mutation === null) return;
  if (mutation.kind !== "lock_mutation"
    || mutation.key !== path.basename(guardPath)
    || mutation.leaseMode !== "transient"
    || mutation.processId !== process.pid
    || mutation.host !== guard.lock.host
    || mutation.processStartTime !== guard.lock.processStartTime
    || typeof mutation.token !== "string"
    || !mutation.token.trim()) {
    return;
  }
  guard.mutationToken = mutation.token;
};

const cleanCapturedMutationGuard = async (guard) => {
  if (!guard.mutationToken) return;
  const mutationPath = mutationPathForGuard(guard);
  const current = await readJson(mutationPath);
  if (current === null) {
    guard.mutationToken = null;
    return;
  }
  if (current?.token !== guard.mutationToken) {
    throw new Error("Pipeline lock mutation guard changed before retained cleanup");
  }
  try {
    await fs.unlink(mutationPath);
    guard.mutationToken = null;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    guard.mutationToken = null;
  }
};

const releaseTransactionGuard = async (guard) => {
  const { guardPath, lock } = guard;
  let lastError = null;
  for (let attempt = 1; attempt <= GUARD_RELEASE_ATTEMPTS; attempt += 1) {
    try {
      await cleanCapturedMutationGuard(guard);
      if (!await guardExists(guardPath)) {
        return { released: true, attempts: attempt - 1, error: null };
      }
      await transactionGuardRelease(guardPath, { token: lock.token });
      return { released: true, attempts: attempt, error: null };
    } catch (error) {
      lastError = error;
      try {
        await captureOwnedMutationGuard(guard);
        await cleanCapturedMutationGuard(guard);
        if (!await guardExists(guardPath)) {
          return { released: true, attempts: attempt, error: null };
        }
      } catch (probeError) {
        lastError = probeError;
      }
      if (attempt < GUARD_RELEASE_ATTEMPTS) await delay(GUARD_RELEASE_WAIT_MS);
    }
  }
  return { released: false, attempts: GUARD_RELEASE_ATTEMPTS, error: lastError };
};

const safeCauseCode = (error) => (
  typeof error?.code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/u.test(error.code)
    ? error.code
    : null
);

const retainPendingGuardRelease = (guard, outcome) => {
  const key = guardKey(guard.guardPath);
  const previous = pendingGuardReleases.get(key);
  const now = new Date().toISOString();
  const evidence = Object.freeze({
    code: GUARD_RELEASE_PENDING,
    guardName: PIPELINE_TRANSACTION_GUARD_NAME,
    attempts: (previous?.evidence.attempts ?? 0) + outcome.attempts,
    firstFailedAt: previous?.evidence.firstFailedAt ?? now,
    lastFailedAt: now,
    processId: process.pid,
    causeCode: safeCauseCode(outcome.error),
  });
  pendingGuardReleases.set(key, {
    guard,
    error: outcome.error,
    evidence,
  });
  return evidence;
};

const clearPendingGuardRelease = (guard) => {
  const key = guardKey(guard.guardPath);
  const pending = pendingGuardReleases.get(key);
  if (!pending || pending.guard.lock.token === guard.lock.token) pendingGuardReleases.delete(key);
};

export const setPipelineTransactionGuardReleaseForTesting = (releaseGuard = null) => {
  transactionGuardRelease = releaseGuard ?? releasePipelineLock;
};

const makePendingReleaseError = (evidence) => {
  const error = new Error(
    "A pipeline transaction guard from a prior operation could not be released; "
      + "sanitized release evidence has been retained",
  );
  error.name = "PipelineTransactionGuardReleaseError";
  error.code = GUARD_RELEASE_PENDING;
  error.guardReleaseEvidence = { ...evidence };
  return error;
};

export const getPipelineTransactionGuardReleaseEvidence = (cacheRoot) => {
  const key = guardKey(screenplayStoragePaths(cacheRoot).transactionGuard);
  const pending = pendingGuardReleases.get(key);
  return pending ? { ...pending.evidence } : null;
};

export const cleanCapturedPipelineMutationGuardForTesting = cleanCapturedMutationGuard;

const retryPendingGuardRelease = async (guardPath) => {
  const key = guardKey(guardPath);
  const pending = pendingGuardReleases.get(key);
  if (!pending) return;
  const outcome = await releaseTransactionGuard(pending.guard);
  if (outcome.released) {
    if (pendingGuardReleases.get(key) === pending) pendingGuardReleases.delete(key);
    return;
  }
  const evidence = retainPendingGuardRelease(pending.guard, outcome);
  throw makePendingReleaseError(evidence);
};

const acquireTransactionGuard = async (cacheRoot, { onBusy = null } = {}) => {
  const storage = screenplayStoragePaths(cacheRoot);
  const guardPath = storage.transactionGuard;
  await retryPendingGuardRelease(guardPath);
  const deadline = Date.now() + GUARD_TIMEOUT_MS;
  let lastError;
  while (Date.now() <= deadline) {
    try {
      const lock = await acquirePipelineLock(guardPath, {
        kind: GUARD_KIND,
        key: GUARD_KEY,
        leaseMode: "transient",
      }, {
        // The guard exists to recover that pending transaction.
        checkTransaction: false,
      });
      return { guardPath, mutationPath: storage.mutationLock, lock };
    } catch (error) {
      if (error?.code !== "PIPELINE_LOCKED") throw error;
      lastError = error;
      await onBusy?.(error.lock);
      await delay(GUARD_WAIT_MS);
    }
  }
  throw lastError ?? new Error("Pipeline transaction guard acquisition timed out");
};

const withTransactionGuardUnqueued = async (
  cacheRoot,
  operation,
  {
    onBusy = null,
    suppressReleaseErrorAfterSuccess = false,
  } = {},
) => {
  const guard = await acquireTransactionGuard(cacheRoot, { onBusy });
  let result;
  try {
    result = await operation();
  } catch (error) {
    const outcome = await releaseTransactionGuard(guard);
    if (!outcome.released) {
      const evidence = retainPendingGuardRelease(guard, outcome);
      if (error && typeof error === "object") {
        error.guardReleaseError = makePendingReleaseError(evidence);
        error.guardReleaseEvidence = { ...evidence };
      }
    } else {
      clearPendingGuardRelease(guard);
    }
    throw error;
  }
  const outcome = await releaseTransactionGuard(guard);
  if (outcome.released) {
    clearPendingGuardRelease(guard);
    return result;
  }
  const evidence = retainPendingGuardRelease(guard, outcome);
  if (!suppressReleaseErrorAfterSuccess) throw makePendingReleaseError(evidence);
  return result;
};

export const withPipelineTransactionGuard = async (cacheRoot, operation, options = {}) => {
  // Queue whole local transactions before attempting the cross-process guard.
  // Retrying that guard for every local reader starves owners and consumes
  // their callers' deadlines even though all work belongs to this process.
  const key = guardKey(screenplayStoragePaths(cacheRoot).transactionGuard);
  const previous = transactionTails.get(key);
  let release;
  const current = new Promise(resolve => { release = resolve; });
  transactionTails.set(key, current);
  try {
    if (previous) {
      // Keep the existing waiting notification, once, without filesystem retries.
      if (options.onBusy) await options.onBusy(await readJson(screenplayStoragePaths(cacheRoot).transactionGuard));
      await previous;
    }
    return await withTransactionGuardUnqueued(cacheRoot, operation, options);
  } finally {
    if (previous) await previous;
    release();
    if (transactionTails.get(key) === current) transactionTails.delete(key);
  }
};
