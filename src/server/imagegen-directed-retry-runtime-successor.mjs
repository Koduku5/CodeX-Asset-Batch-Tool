import { createHash } from 'node:crypto';

import { normalizeClaimFenceV1 } from '../../engine/scripts/lib/imagegen-claim-contract.mjs';

const uuidFrom = (label, fence, runtimeGeneration) => {
  const digest = createHash('sha256').update(JSON.stringify([
    label,
    fence.projectId,
    fence.lane,
    fence.executionId,
    fence.slot,
    fence.claimId,
    fence.nonce,
    fence.fenceEpoch,
    fence.runtimeGeneration,
    runtimeGeneration
  ])).digest('hex').slice(0, 32).split('');
  digest[12] = '4';
  digest[16] = ['8', '9', 'a', 'b'][Number.parseInt(digest[16], 16) % 4];
  const value = digest.join('');
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
};

/** Deterministic successor for a pending directed retry withdrawn by a runtime switch. */
export const directedRetryRuntimeSuccessorFence = (rawFence, runtimeGeneration) => {
  const fence = normalizeClaimFenceV1(rawFence);
  if (typeof runtimeGeneration !== 'string' || !/^[a-f0-9]{32}$/u.test(runtimeGeneration)
    || runtimeGeneration === fence.runtimeGeneration
    || fence.fenceEpoch >= Number.MAX_SAFE_INTEGER) {
    throw new TypeError('directed retry runtime successor input is invalid');
  }
  return normalizeClaimFenceV1({
    ...fence,
    claimId: uuidFrom('claim', fence, runtimeGeneration),
    nonce: uuidFrom('nonce', fence, runtimeGeneration),
    fenceEpoch: fence.fenceEpoch + 1,
    runtimeGeneration
  });
};
