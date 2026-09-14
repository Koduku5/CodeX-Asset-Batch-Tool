import { normalizeRecoveryFenceV1 } from './imagegen-recovery/contracts.mjs';
import {
  ImagegenProductionCoordinatorError,
  claimKey,
  normalizeAccountContext
} from './imagegen-production-coordinator-contracts.mjs';
import {
  quarantinedResultSha256
} from './builtin-generation/quarantined-result-contract.mjs';

/** Rebuilds an exact unacknowledged terminal quarantine authority from released history. */
export const createQuarantinedRecoveryAcknowledgement = ({
  claims,
  retainedRecoveryClaims,
  exactQuarantinedResultForRecord,
  invocationReceiptSha256,
  manager,
  schedulerFor,
  acknowledgeRecoveryPublication
}) => async ({
  fullFence: rawFence,
  quarantinedResult: rawQuarantinedResult
} = {}) => {
  const fullFence = normalizeRecoveryFenceV1(rawFence);
  const identityKey = claimKey(fullFence);
  const record = claims.get(identityKey) ?? retainedRecoveryClaims.get(identityKey) ?? null;
  if (record === null || record.schedulerIdentity === null
    || record.accountIdentityHash !== fullFence.accountIdentityHash
    || record.execution.projectRootIdentity !== fullFence.projectRootIdentity) {
    throw new ImagegenProductionCoordinatorError(
      'IMAGEGEN_RECOVERY_PUBLICATION_AUTHORITY_MISSING',
      '隔离复检业务确认缺少原 scheduler recovery context'
    );
  }
  const quarantinedResult = exactQuarantinedResultForRecord(
    record,
    rawQuarantinedResult
  );
  const receipt = await record.authorities.receipt.readSnapshot();
  const receiptSha256 = invocationReceiptSha256(receipt);
  const quarantineAuthoritySha256 = quarantinedResultSha256(quarantinedResult);
  const terminalAuthority = await manager.withAccountScopedClientAdmission(
    async (client, rawAccountContext) => {
      const accountContext = normalizeAccountContext(rawAccountContext);
      if (accountContext.accountIdentityHash !== fullFence.accountIdentityHash) {
        throw new ImagegenProductionCoordinatorError(
          'IMAGEGEN_RECOVERY_ACCOUNT_MISMATCH',
          '隔离复检业务确认不属于当前 Codex 账号'
        );
      }
      const scheduler = await schedulerFor(accountContext, client);
      const snapshot = await scheduler.inspect();
      const released = snapshot.releasedReservations?.find(
        (entry) => entry.reservationToken === record.reservationToken
          && claimKey(entry.identity) === identityKey
      ) ?? null;
      if (released === null || released.outcome !== 'provider_success'
        || released.quarantineAuthoritySha256 !== null
        || released.publicationAcknowledgedAt !== null
        || released.publicationPermit?.pngSha256 !== receipt.pngSha256
        || released.publicationPermit?.receiptSha256 !== receiptSha256
        || released.publicationPermit?.quarantineAuthoritySha256
          !== quarantineAuthoritySha256) {
        throw new ImagegenProductionCoordinatorError(
          'IMAGEGEN_TERMINAL_PUBLICATION_AUTHORITY_MISMATCH',
          '隔离复检业务确认无法从 exact released history 重建 terminal authority'
        );
      }
      return Object.freeze({
        identity: Object.freeze({ ...released.identity }),
        reservationToken: released.reservationToken,
        outcome: released.outcome,
        permitId: released.publicationPermit.permitId,
        pngSha256: released.publicationPermit.pngSha256,
        receiptSha256: released.publicationPermit.receiptSha256,
        quarantineAuthoritySha256
      });
    }
  );
  return acknowledgeRecoveryPublication({ fullFence, terminalAuthority });
};
