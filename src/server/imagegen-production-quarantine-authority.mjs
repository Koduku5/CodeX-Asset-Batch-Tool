import { normalizeClaimFenceV1 } from '../../engine/scripts/lib/imagegen-claim-contract.mjs';
import { createQuarantinedResult, quarantinedResultSha256, validateQuarantinedResult } from './builtin-generation/quarantined-result-contract.mjs';
import { ImagegenProductionCoordinatorError } from './imagegen-production-coordinator-contracts.mjs';

export const claimFenceFromIdentity = (identity) => normalizeClaimFenceV1({
  projectId: identity.projectId,
  lane: identity.lane,
  executionId: identity.executionId,
  slot: identity.slot,
  claimId: identity.claimId,
  nonce: identity.nonce,
  fenceEpoch: identity.fenceEpoch,
  runtimeGeneration: identity.runtimeGeneration
});

export const quarantinedResultFromStoredAuthorities = ({ claim, receipt, identity }) => {
  const disposition = claim?.integrityDispositions?.at(-1) ?? null;
  const diagnostic = claim?.state?.overlay === 'integrity_blocked'
    ? claim.overlayDiagnostic
    : disposition?.action === 'recheck_quarantined_result'
      || disposition?.action === 'discard_quarantined_result'
      ? disposition.blockedDiagnostic
      : null;
  if (!diagnostic || typeof diagnostic.reasonCode !== 'string'
    || typeof diagnostic.message !== 'string'
    || typeof diagnostic.observedAt !== 'string') {
    throw new ImagegenProductionCoordinatorError(
      'IMAGEGEN_QUARANTINE_REHYDRATION_CONFLICT',
      'released quarantine authority lacks its immutable claim diagnostic'
    );
  }
  return createQuarantinedResult({
    claimId: identity.claimId,
    executionId: identity.executionId,
    lane: identity.lane,
    assetKey: claim.queueItemKey,
    reasonCode: diagnostic.reasonCode,
    message: diagnostic.message.slice(0, 500),
    generatedImagePath: receipt.savedPath,
    pngSha256: receipt.pngSha256,
    threadId: receipt.threadId,
    turnId: receipt.turnId,
    itemId: receipt.itemId,
    createdAt: diagnostic.observedAt
  });
};

export const exactQuarantinedResultForRecord = (record, value) => {
  const result = validateQuarantinedResult(value);
  if (result.claimId !== record.fence.claimId
    || result.executionId !== record.fence.executionId
    || result.lane !== record.fence.lane
    || result.assetKey !== record.claim.queueItemKey) {
    throw new ImagegenProductionCoordinatorError(
      'IMAGEGEN_QUARANTINE_AUTHORITY_MISMATCH',
      '隔离结果不属于当前完整 ClaimFence 与资产身份'
    );
  }
  if (record.quarantinedResult !== null
    && record.quarantinedResult !== undefined
    && quarantinedResultSha256(record.quarantinedResult)
      !== quarantinedResultSha256(result)) {
    throw new ImagegenProductionCoordinatorError(
      'IMAGEGEN_QUARANTINE_AUTHORITY_MISMATCH',
      '隔离结果与持久 scheduler quarantine authority 不一致'
    );
  }
  return result;
};
