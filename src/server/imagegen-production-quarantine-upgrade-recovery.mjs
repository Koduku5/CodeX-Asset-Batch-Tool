import {
  normalizeRecoveryFenceV1,
  recoveryFenceV1Equals
} from './imagegen-recovery/contracts.mjs';
import {
  ImagegenProductionCoordinatorError
} from './imagegen-production-coordinator-contracts.mjs';
import {
  quarantinedResultSha256
} from './builtin-generation/quarantined-result-contract.mjs';

/** Replays a durable project-blocker upgrade through scheduler then claim journal. */
export const reconcileQuarantineUpgradeDuringRehydration = async ({
  candidate,
  fence,
  accountContext,
  projectRootIdentity,
  projectIntegrityGate,
  scheduler,
  journal,
  storedClaim,
  storedReceipt,
  invocationReceiptSha256
}) => {
  if (candidate.kind !== 'released'
    || projectIntegrityGate === null
    || typeof projectIntegrityGate.reconcilePendingRecheckUpgrade !== 'function') {
    return Object.freeze({ candidate, storedClaim });
  }
  let nextStoredClaim = storedClaim;
  const replayedUpgrade = await projectIntegrityGate.reconcilePendingRecheckUpgrade({
    projectId: fence.projectId
  }, async ({ previousBlocker, replacementBlocker }) => {
    const recoveryFence = normalizeRecoveryFenceV1({
      accountIdentityHash: accountContext.accountIdentityHash,
      projectRootIdentity,
      ...fence
    });
    if (!recoveryFenceV1Equals(previousBlocker.fullFence, recoveryFence)
      || !recoveryFenceV1Equals(replacementBlocker.fullFence, recoveryFence)) {
      throw new ImagegenProductionCoordinatorError(
        'IMAGEGEN_BLOCKER_UPGRADE_REPLAY_CONFLICT',
        'blocker upgrade saga crossed the released ClaimFence'
      );
    }
    const previousSha256 = quarantinedResultSha256(previousBlocker.quarantinedResult);
    const replacementSha256 = quarantinedResultSha256(replacementBlocker.quarantinedResult);
    const schedulerAlreadyReplaced = candidate.quarantineAuthoritySha256
      === replacementSha256 && candidate.publicationPermit === null;
    if (!schedulerAlreadyReplaced) {
      const permit = candidate.publicationPermit;
      if (candidate.outcome !== 'project_failure'
        || candidate.quarantineAuthoritySha256 !== previousSha256
        || permit?.quarantineAuthoritySha256 !== previousSha256
        || permit.pngSha256 !== storedReceipt.pngSha256
        || permit.receiptSha256 !== invocationReceiptSha256(storedReceipt)) {
        throw new ImagegenProductionCoordinatorError(
          'IMAGEGEN_BLOCKER_UPGRADE_REPLAY_CONFLICT',
          'blocker upgrade saga lost its exact scheduler special permit'
        );
      }
      await scheduler.replaceQuarantinedPublicationAuthority({
        reservationToken: candidate.reservationToken,
        identity: candidate.identity,
        permitId: permit.permitId,
        pngSha256: permit.pngSha256,
        receiptSha256: permit.receiptSha256,
        previousQuarantineAuthoritySha256: previousSha256,
        quarantineAuthoritySha256: replacementSha256
      });
    }
    nextStoredClaim = await journal.inspect(fence);
    if (nextStoredClaim.state.overlay === null) {
      nextStoredClaim = await journal.applyOverlay(fence, 'integrity_blocked', {
        reasonCode: replacementBlocker.quarantinedResult.reasonCode,
        message: replacementBlocker.quarantinedResult.message,
        observedAt: replacementBlocker.quarantinedResult.createdAt
      });
    }
    if (nextStoredClaim.state.overlay !== 'integrity_blocked'
      || nextStoredClaim.overlayDiagnostic.reasonCode
        !== replacementBlocker.quarantinedResult.reasonCode
      || nextStoredClaim.overlayDiagnostic.observedAt
        !== replacementBlocker.quarantinedResult.createdAt) {
      throw new ImagegenProductionCoordinatorError(
        'IMAGEGEN_BLOCKER_UPGRADE_REPLAY_CONFLICT',
        'blocker upgrade saga conflicts with the claim journal diagnostic'
      );
    }
    return Object.freeze({ replacementSha256 });
  });
  return Object.freeze({
    storedClaim: nextStoredClaim,
    candidate: replayedUpgrade === null
      ? candidate
      : Object.freeze({
          ...candidate,
          quarantineAuthoritySha256: replayedUpgrade.replacementSha256,
          publicationPermit: null
        })
  });
};
