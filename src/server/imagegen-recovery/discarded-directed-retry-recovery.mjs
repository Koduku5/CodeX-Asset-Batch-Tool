import {
  quarantinedResultSha256,
  quarantineReasonRequiresProjectBlock
} from '../builtin-generation/quarantined-result-contract.mjs';
import { recoveryFenceV1ToClaimFenceV1 } from './contracts.mjs';

const exactResult = (left, right) => JSON.stringify(left) === JSON.stringify(right);

const replacementDisposition = (claim, target) => {
  const disposition = claim?.integrityDispositions?.at(-1) ?? null;
  if (claim?.state?.overlay !== 'retired'
    || disposition?.action !== 'discard_quarantined_result'
    || disposition.requeue !== true
    || disposition.replacementFence === null
    || disposition.evidenceSummary?.quarantinedResultSha256
      !== quarantinedResultSha256(target)
    || disposition.blockedDiagnostic?.reasonCode !== target.reasonCode
    || disposition.blockedDiagnostic?.observedAt !== target.createdAt
    || String(disposition.blockedDiagnostic?.message).slice(0, 500) !== target.message) {
    return null;
  }
  return disposition;
};

export const completeDiscardedDirectedRetry = async ({
  context,
  target,
  retiredClaim,
  replacementClaim,
  retentionPort,
  directedRetryPort,
  quarantineAuthorityPort,
  projectIntegrityBlocked
}) => {
  const retained = await retentionPort.retainDiscarded({
    quarantinedResult: target,
    retiredClaim,
    retainForMilliseconds: 7 * 24 * 60 * 60 * 1_000,
    projectIntegrityBlocked
  });
  if (retained !== true) {
    throw new TypeError('diagnostic retention port did not prove durable retention');
  }
  const activated = await directedRetryPort.activateReplacement({
    fullFence: context.fullFence,
    assetKey: context.assetKey,
    retiredClaim,
    replacementClaim,
    quarantinedResult: target
  });
  if (!activated || typeof activated !== 'object') {
    throw new TypeError('directed retry activation returned an invalid result');
  }
  const retiredAuthority = await quarantineAuthorityPort.retire({
    fullFence: context.fullFence,
    quarantinedResult: target
  });
  if (!retiredAuthority || typeof retiredAuthority !== 'object') {
    throw new TypeError('quarantine authority retirement returned an invalid result');
  }
  return Object.freeze({ activated, retiredAuthority });
};

/** Resume journal-committed discard/requeue work without another user action. */
export const resumeDiscardedDirectedRetries = async ({
  contexts,
  quarantinedResults,
  retentionPort,
  directedRetryPort,
  quarantineAuthorityPort
}) => {
  const resumed = new Set();
  for (const context of contexts) {
    // Legacy/non-persistent RecoveryPort contexts have no journal authority
    // and therefore cannot contain a durable discarded-retry disposition.
    if (typeof context?.journal?.inspect !== 'function') continue;
    const target = quarantinedResults.find(({ claimId }) => (
      claimId === context.fullFence.claimId
    )) ?? null;
    if (target === null || (context.quarantinedResult !== null
      && context.quarantinedResult !== undefined
      && !exactResult(context.quarantinedResult, target))) continue;
    const claimFence = context.claimFence
      ?? recoveryFenceV1ToClaimFenceV1(context.fullFence);
    const retiredClaim = await context.journal.inspect(claimFence);
    const disposition = replacementDisposition(retiredClaim, target);
    if (disposition === null) continue;
    const replacementClaim = await context.journal.inspect(disposition.replacementFence);
    if (replacementClaim === null) {
      throw new Error('durable directed retry disposition lost its replacement claim');
    }
    await completeDiscardedDirectedRetry({
      context: { ...context, claimFence },
      target,
      retiredClaim,
      replacementClaim,
      retentionPort,
      directedRetryPort,
      quarantineAuthorityPort,
      projectIntegrityBlocked: quarantineReasonRequiresProjectBlock(target.reasonCode)
    });
    resumed.add(target.claimId);
  }
  return Object.freeze({
    contexts: Object.freeze(contexts.filter(({ fullFence }) => !resumed.has(fullFence.claimId))),
    quarantinedResults: Object.freeze(quarantinedResults.filter(
      ({ claimId }) => !resumed.has(claimId)
    )),
    resumedClaimIds: Object.freeze([...resumed])
  });
};
