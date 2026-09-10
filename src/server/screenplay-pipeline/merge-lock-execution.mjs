import {
  acquirePipelineLock,
  releasePipelineLock
} from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';

import { fail, screenplayPipelinePaths } from './contracts.mjs';

const MAX_LOCK_ATTEMPTS = 1000;
const RETRY_DELAY_MS = 10;
const STALE_RECOVERY_INTERVAL = 100;
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const acquireTransientLock = async (
  { lockPath, identity, busyCode, busyMessage },
  { maxAttempts = MAX_LOCK_ATTEMPTS, returnNullWhenBusy = false } = {}
) => {
  let lock = null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      lock = await acquirePipelineLock(lockPath, identity, {
        checkTransaction: false,
        recoverStale: attempt % STALE_RECOVERY_INTERVAL === 0
      });
      break;
    } catch (error) {
      // Do not multiply an exhausted lower mutation-guard deadline by the
      // publication target's independent retry budget.
      if (error?.code !== 'PIPELINE_LOCKED' || error.lock?.kind === 'lock_mutation') throw error;
      if (attempt + 1 < maxAttempts) await wait(RETRY_DELAY_MS);
    }
  }
  if (lock === null) {
    if (returnNullWhenBusy) return null;
    fail(busyCode, busyMessage);
  }
  return Object.freeze({
    release: () => releasePipelineLock(lockPath, { token: lock.token })
  });
};

const withTransientLock = async (claim, operation) => {
  const lock = await acquireTransientLock(claim);
  try {
    return await operation();
  } finally {
    await lock.release();
  }
};

const projectMergeClaim = (projectRoot, { blockId, operationId, runFence }) => ({
  lockPath: screenplayPipelinePaths(projectRoot).mergeBlockClaimLock,
  identity: {
    kind: 'screenplay_merge',
    key: blockId,
    operationId,
    executionId: runFence.executionId,
    fenceEpoch: runFence.fenceEpoch,
    runId: runFence.runId,
    leaseMode: 'transient'
  },
  busyCode: 'MERGE_BUSY',
  busyMessage: '项目已有活动 merge owner'
});

export const acquireProjectMergeClaim = (projectRoot, binding) => acquireTransientLock(
  projectMergeClaim(projectRoot, binding)
);

export const tryAcquireProjectMergeClaim = (projectRoot, binding) => acquireTransientLock(
  projectMergeClaim(projectRoot, binding),
  { maxAttempts: 1, returnNullWhenBusy: true }
);

export const withProjectMergeClaim = async (projectRoot, binding, operation) => {
  const claim = await acquireProjectMergeClaim(projectRoot, binding);
  try {
    return await operation();
  } finally {
    await claim.release();
  }
};

export const withMergePartitionPublication = (lockPath, operation) => withTransientLock({
  lockPath,
  identity: {
    kind: 'screenplay_first_partition_publication',
    key: 'block-001',
    leaseMode: 'transient'
  },
  busyCode: 'MERGE_PARTITION_BUSY',
  busyMessage: 'partition publication lock 获取超时'
}, operation);

export const withCurrentProductionCommit = (projectRoot, operation) => withTransientLock({
  lockPath: screenplayPipelinePaths(projectRoot).pipelineLock,
  identity: { kind: 'production_publish', key: 'current', leaseMode: 'transient' },
  busyCode: 'PRODUCTION_PUBLICATION_BUSY',
  busyMessage: '正在完成队列准备或资产表写入，请稍后重试锁定'
}, operation);

export const withIdentityReviewPublication = (lockPath, operation) => withTransientLock({
  lockPath,
  identity: {
    kind: 'screenplay_identity_review_publication',
    key: 'identity-review',
    leaseMode: 'transient'
  },
  busyCode: 'IDENTITY_REVIEW_BUSY',
  busyMessage: '审核 draft publication lock 获取超时'
}, operation);

export const withIdentityReviewOwner = (projectRoot, operationId, operation) => withTransientLock({
  lockPath: screenplayPipelinePaths(projectRoot).identityReviewOwnerLock,
  identity: {
    kind: 'screenplay_identity_review_owner',
    key: 'identity-review',
    operationId,
    leaseMode: 'transient'
  },
  busyCode: 'IDENTITY_REVIEW_BUSY',
  busyMessage: '项目已有活动审核 revision owner'
}, operation);

export const withIdentitySealPublication = (lockPath, operation) => withTransientLock({
  lockPath,
  identity: {
    kind: 'screenplay_identity_seal_publication',
    key: 'identity-seal',
    leaseMode: 'transient'
  },
  busyCode: 'IDENTITY_SEAL_BUSY',
  busyMessage: '正式身份 seal publication lock 获取超时'
}, operation);

export const withWorldOverviewPublication = (lockPath, operation) => withTransientLock({
  lockPath,
  identity: {
    kind: 'screenplay_world_overview_publication',
    key: 'world-overview',
    leaseMode: 'transient'
  },
  busyCode: 'WORLD_OVERVIEW_BUSY',
  busyMessage: '世界观 publication lock 获取超时'
}, operation);
