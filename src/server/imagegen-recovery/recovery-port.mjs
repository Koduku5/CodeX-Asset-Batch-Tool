import {
  quarantinedResultSha256,
  quarantineReasonRequiresProjectBlock,
  validateQuarantinedResult,
  validateQuarantinedResults
} from '../builtin-generation/quarantined-result-contract.mjs';
import {
  normalizeRecoveryFenceV1,
  normalizeRecoveryPortDecision,
  recoveryFenceV1ToClaimFenceV1
} from './contracts.mjs';
import {
  completeDiscardedDirectedRetry,
  resumeDiscardedDirectedRetries
} from './discarded-directed-retry-recovery.mjs';

const STATE_PRIORITY = Object.freeze({
  recovered: 0,
  no_trusted_image: 1,
  retry_wait: 2,
  integrity_blocked: 3,
  project_integrity_blocked: 4
});
const ACTION_VERSION = 1;
const TERMINAL = Object.freeze({
  recheckCommitted: 'completed',
  discarded: 'completed_with_failures',
  blocked: 'completed_with_blocked'
});

const canonicalNow = (now) => {
  const value = now();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError('now must return a valid Date');
  }
  return value.toISOString();
};
const safeProjectId = (value) => {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512
    || value.trim() !== value || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) {
    throw new TypeError('projectId must be a bounded identifier');
  }
  return value;
};
const projectBlockedBy = (results) => results.some((entry) => (
  quarantineReasonRequiresProjectBlock(entry.reasonCode)
));
const mergeQuarantines = (existing, additions, { projectEscalated = false } = {}) => {
  const byClaim = new Map(existing.map((entry) => [entry.claimId, entry]));
  for (const entry of additions) {
    const prior = byClaim.get(entry.claimId);
    if (prior && JSON.stringify(prior) !== JSON.stringify(entry)) {
      if (projectEscalated
        && quarantineReasonRequiresProjectBlock(entry.reasonCode)) {
        continue;
      }
      throw new Error('recovery attempted to replace an immutable quarantined result');
    }
    byClaim.set(entry.claimId, entry);
  }
  return validateQuarantinedResults([...byClaim.values()]);
};
const resolvedRecheckMatches = (claim, target) => {
  const disposition = claim?.integrityDispositions?.at(-1) ?? null;
  return [null, 'retry_wait', 'environment_blocked'].includes(claim?.state?.overlay)
    && disposition?.action === 'recheck_quarantined_result'
    && disposition.requeue === false
    && disposition.replacementFence === null
    && disposition.blockedDiagnostic?.reasonCode === target.reasonCode
    && disposition.blockedDiagnostic?.observedAt === target.createdAt
    && String(disposition.blockedDiagnostic?.message).slice(0, 500) === target.message;
};
const earliestRetry = (decisions) => decisions
  .map(({ nextRetryAt }) => nextRetryAt)
  .filter((value) => value !== null)
  .sort()[0] ?? null;
const highestState = (decisions) => decisions.reduce((selected, current) => (
  STATE_PRIORITY[current.state] > STATE_PRIORITY[selected]
    ? current.state
    : selected
), 'recovered');

export const createImagegenRecoveryPort = ({
  kernel,
  listRecoveryClaims,
  resolveRecoveryClaim,
  listQuarantinedResults,
  directedRetryPort,
  retentionPort,
  quarantineAuthorityPort,
  projectGatePort,
  now = () => new Date()
} = {}) => {
  if (!kernel || typeof kernel.recoverClaim !== 'function'
    || typeof kernel.recheckClaim !== 'function'
    || typeof listRecoveryClaims !== 'function'
    || typeof resolveRecoveryClaim !== 'function'
    || typeof listQuarantinedResults !== 'function'
    || !directedRetryPort || typeof directedRetryPort.authorizeReplacement !== 'function'
    || typeof directedRetryPort.activateReplacement !== 'function'
    || !retentionPort || typeof retentionPort.retainDiscarded !== 'function'
    || !quarantineAuthorityPort
    || typeof quarantineAuthorityPort.acknowledgeRecovered !== 'function'
    || typeof quarantineAuthorityPort.retire !== 'function'
    || !projectGatePort || typeof projectGatePort.readProjectGate !== 'function'
    || typeof projectGatePort.clearAfterVerifiedRecheck !== 'function'
    || typeof now !== 'function') {
    throw new TypeError('RecoveryPort dependencies are incomplete');
  }

  const readProjectGate = async (projectId) => {
    const blocked = await projectGatePort.readProjectGate({ projectId });
    if (typeof blocked !== 'boolean') {
      throw new TypeError('project integrity gate read returned an invalid result');
    }
    return blocked;
  };

  const recoverProject = async ({ projectId, attempt = 0 } = {}) => {
    const exactProjectId = safeProjectId(projectId);
    if (!Number.isSafeInteger(attempt) || attempt < 0) {
      throw new TypeError('attempt must be a non-negative safe integer');
    }
    let [contexts, existing, durableProjectGate] = await Promise.all([
      listRecoveryClaims({ projectId: exactProjectId }),
      listQuarantinedResults({ projectId: exactProjectId }),
      readProjectGate(exactProjectId)
    ]);
    if (!Array.isArray(contexts)) throw new TypeError('recovery claim list must be an array');
    let existingResults = validateQuarantinedResults(existing);
    const contextClaimIds = new Set();
    for (const context of contexts) {
      const fullFence = normalizeRecoveryFenceV1(context?.fullFence);
      if (fullFence.projectId !== exactProjectId) {
        throw new Error('RecoveryPort claim crossed its project scope');
      }
      const claimId = fullFence.claimId;
      if (contextClaimIds.has(claimId)) {
        throw new Error('RecoveryPort received duplicate recovery contexts for one claim');
      }
      contextClaimIds.add(claimId);
    }
    if (!durableProjectGate) {
      const resumed = await resumeDiscardedDirectedRetries({
        contexts,
        quarantinedResults: existingResults,
        retentionPort,
        directedRetryPort,
        quarantineAuthorityPort
      });
      contexts = resumed.contexts;
      existingResults = validateQuarantinedResults(resumed.quarantinedResults);
      contextClaimIds.clear();
      for (const context of contexts) contextClaimIds.add(context.fullFence.claimId);
    }
    if (durableProjectGate) {
      const detectedClaimIds = new Set(existingResults.map(({ claimId }) => claimId));
      for (const claimId of contextClaimIds) detectedClaimIds.add(claimId);
      return normalizeRecoveryPortDecision({
        state: 'project_integrity_blocked',
        detected: detectedClaimIds.size,
        recovered: 0,
        retryQueued: 0,
        blocked: existingResults.length,
        nextRetryAt: null,
        message: '项目完整性 gate 已阻断发布；保留待恢复 claim 与现有隔离证据，等待独立解决。',
        quarantinedResults: existingResults,
        blockedCount: existingResults.length,
        projectIntegrityBlocked: true
      });
    }
    let projectGateObserved = false;
    const decisions = [];
    for (const context of contexts) {
      if (await readProjectGate(exactProjectId)) {
        projectGateObserved = true;
        break;
      }
      const claimId = context.fullFence.claimId;
      const claimDecision = normalizeRecoveryPortDecision(
        await kernel.recoverClaim(context, { attempt })
      );
      if (claimDecision.detected !== 1 || claimDecision.recovered > 1
        || claimDecision.quarantinedResults.some((result) => result.claimId !== claimId)) {
        throw new Error('RecoveryPort kernel decision crossed its per-claim scope');
      }
      if (claimDecision.recovered === 1 && context.quarantinedResult !== null) {
        const acknowledgement = await quarantineAuthorityPort.acknowledgeRecovered({
          fullFence: context.fullFence,
          quarantinedResult: context.quarantinedResult
        });
        if (!acknowledgement || typeof acknowledgement !== 'object') {
          throw new TypeError('quarantine publication acknowledgement returned an invalid result');
        }
      }
      decisions.push(claimDecision);
      if (claimDecision.projectIntegrityBlocked) {
        projectGateObserved = true;
        break;
      }
    }
    if (!projectGateObserved) {
      projectGateObserved = await readProjectGate(exactProjectId);
    }
    const projectEscalated = durableProjectGate || projectGateObserved
      || decisions.some((entry) => entry.projectIntegrityBlocked);
    const quarantinedResults = mergeQuarantines(
      existingResults,
      decisions.flatMap((entry) => entry.quarantinedResults),
      { projectEscalated }
    );
    const projectIntegrityBlocked = durableProjectGate || projectGateObserved
      || projectBlockedBy(quarantinedResults)
      || decisions.some((entry) => entry.projectIntegrityBlocked);
    const baseState = decisions.length === 0 ? 'recovered' : highestState(decisions);
    const state = projectIntegrityBlocked
      ? 'project_integrity_blocked'
      : decisions.some((entry) => entry.state === 'retry_wait')
        ? 'retry_wait'
        : quarantinedResults.length > 0
          ? 'integrity_blocked'
          : baseState;
    const detectedClaimIds = new Set(existingResults.map(({ claimId }) => claimId));
    for (const context of contexts) detectedClaimIds.add(context.fullFence.claimId);
    for (const result of quarantinedResults) detectedClaimIds.add(result.claimId);
    const recovered = decisions.reduce((sum, entry) => sum + entry.recovered, 0);
    const recoveredClaimIds = new Set(decisions.flatMap((entry, index) => (
      entry.recovered === 1 ? [contexts[index].fullFence.claimId] : []
    )));
    if (quarantinedResults.some(({ claimId }) => recoveredClaimIds.has(claimId))) {
      throw new Error('RecoveryPort cannot report one claim as recovered and quarantined');
    }
    const detected = detectedClaimIds.size;
    const messages = [...new Set(decisions.map(({ message }) => message).filter(Boolean))];
    return normalizeRecoveryPortDecision({
      state,
      detected,
      recovered,
      retryQueued: 0,
      blocked: quarantinedResults.length,
      nextRetryAt: state === 'retry_wait' ? earliestRetry(decisions) : null,
      message: messages.join('；').slice(0, 500)
        || '没有需要恢复的 ImageGen claim。',
      quarantinedResults,
      blockedCount: quarantinedResults.length,
      projectIntegrityBlocked
    });
  };

  const actionContext = async (input) => {
    const projectId = safeProjectId(input?.projectId);
    const target = validateQuarantinedResult(input?.quarantinedResult);
    if (target.claimId !== input.claimId) {
      throw new TypeError('quarantine action claim identity is inconsistent');
    }
    const [context, currentResults] = await Promise.all([
      resolveRecoveryClaim({ projectId, claimId: target.claimId }),
      listQuarantinedResults({ projectId })
    ]);
    const quarantinedResults = validateQuarantinedResults(currentResults);
    const current = quarantinedResults.find(({ claimId }) => claimId === target.claimId);
    if (!current || JSON.stringify(current) !== JSON.stringify(target)) {
      throw new Error('quarantined result changed before the action transaction');
    }
    if (context?.fullFence?.projectId !== projectId
      || context?.fullFence?.claimId !== target.claimId
      || context?.fullFence?.executionId !== target.executionId
      || context?.fullFence?.lane !== target.lane
      || context?.assetKey !== target.assetKey) {
      throw new Error('quarantine action resolved a stale recovery claim');
    }
    const fullFence = normalizeRecoveryFenceV1(context.fullFence);
    return {
      context: {
        ...context,
        fullFence,
        claimFence: recoveryFenceV1ToClaimFenceV1(fullFence)
      },
      projectId,
      quarantinedResults,
      target
    };
  };

  const recheckQuarantinedResult = async (input = {}) => {
    const { context, projectId, quarantinedResults, target } = await actionContext(input);
    const durableProjectGateBeforeRecheck = await readProjectGate(projectId);
    if (durableProjectGateBeforeRecheck
      && !quarantineReasonRequiresProjectBlock(target.reasonCode)) {
      return Object.freeze({
        version: ACTION_VERSION,
        action: 'recheck_quarantined_result',
        claimId: target.claimId,
        outcome: 'retained',
        quarantinedResults,
        projectIntegrityBlocked: true,
        terminalPhase: TERMINAL.blocked,
        targetedRetryQueued: false
      });
    }
    let recovery;
    try {
      recovery = normalizeRecoveryPortDecision(
        await kernel.recheckClaim(context, target, { attempt: 0 })
      );
    } catch (error) {
      const claim = await context.journal.inspect(context.claimFence);
      if (!resolvedRecheckMatches(claim, target)) throw error;
      recovery = normalizeRecoveryPortDecision(
        await kernel.recoverClaim(context, {
          attempt: 0,
          quarantinedResult: target
        })
      );
    }
    const durableProjectGate = durableProjectGateBeforeRecheck
      || await readProjectGate(projectId);
    if (recovery.state !== 'recovered') {
      const projectIntegrityBlocked = durableProjectGate
        || recovery.projectIntegrityBlocked
        || projectBlockedBy(quarantinedResults);
      return Object.freeze({
        version: ACTION_VERSION,
        action: 'recheck_quarantined_result',
        claimId: target.claimId,
        outcome: 'retained',
        quarantinedResults,
        projectIntegrityBlocked,
        terminalPhase: TERMINAL.blocked,
        targetedRetryQueued: false
      });
    }
    const remaining = validateQuarantinedResults(quarantinedResults.filter(
      ({ claimId }) => claimId !== target.claimId
    ));
    let projectIntegrityBlocked = projectBlockedBy(remaining) || durableProjectGate;
    if (quarantineReasonRequiresProjectBlock(target.reasonCode)
      && !projectBlockedBy(remaining)) {
      const cleared = await projectGatePort.clearAfterVerifiedRecheck({
        projectId,
        fullFence: context.fullFence,
        quarantinedResult: target
      });
      if (cleared !== true && cleared !== false) {
        throw new TypeError('project gate clear returned an invalid result');
      }
      projectIntegrityBlocked = await readProjectGate(projectId);
    }
    const acknowledgement = await quarantineAuthorityPort.acknowledgeRecovered({
      fullFence: context.fullFence,
      quarantinedResult: target
    });
    if (!acknowledgement || typeof acknowledgement !== 'object') {
      throw new TypeError('quarantine publication acknowledgement returned an invalid result');
    }
    const blocked = remaining.length > 0 || projectIntegrityBlocked;
    return Object.freeze({
      version: ACTION_VERSION,
      action: 'recheck_quarantined_result',
      claimId: target.claimId,
      outcome: 'committed',
      quarantinedResults: remaining,
      projectIntegrityBlocked,
      terminalPhase: blocked ? TERMINAL.blocked : TERMINAL.recheckCommitted,
      targetedRetryQueued: false
    });
  };

  const discardQuarantinedResult = async (input = {}) => {
    if (input.confirmed !== true) {
      const error = new Error('discard requires an explicit upper-layer confirmation');
      error.code = 'QUARANTINE_DISCARD_CONFIRMATION_REQUIRED';
      throw error;
    }
    if (typeof input.requeue !== 'boolean') {
      throw new TypeError('discard requeue must be boolean');
    }
    const { context, projectId, quarantinedResults, target } = await actionContext(input);
    const claim = await context.journal.inspect(context.claimFence);
    const evidenceSummary = {
      quarantinedResultVersion: target.version,
      claimId: target.claimId,
      pngSha256: target.pngSha256,
      quarantinedResultSha256: quarantinedResultSha256(target),
      userConfirmed: true
    };
    let disposition;
    if (claim.state.overlay === 'retired') {
      const previous = claim.integrityDispositions?.at(-1) ?? null;
      if (previous?.action !== 'discard_quarantined_result'
        || previous.requeue !== input.requeue
        || JSON.stringify(previous.evidenceSummary) !== JSON.stringify(evidenceSummary)
        || previous.blockedDiagnostic?.reasonCode !== target.reasonCode
        || previous.blockedDiagnostic?.observedAt !== target.createdAt
        || String(previous.blockedDiagnostic?.message).slice(0, 500) !== target.message) {
        throw new Error('retired claim does not match the confirmed discard replay');
      }
      const replacementClaim = previous.replacementFence === null
        ? null
        : await context.journal.inspect(previous.replacementFence);
      if (input.requeue && replacementClaim === null) {
        throw new Error('retired directed retry is missing its durable replacement claim');
      }
      disposition = { retiredClaim: claim, replacementClaim };
    } else {
      if (claim.state.overlay !== 'integrity_blocked' || claim.integrityBlockId === null) {
        throw new Error('quarantined claim is no longer at the expected integrity block');
      }
      if (claim.overlayDiagnostic?.reasonCode !== target.reasonCode
        || claim.overlayDiagnostic?.observedAt !== target.createdAt
        || String(claim.overlayDiagnostic?.message).slice(0, 500) !== target.message) {
        throw new Error('quarantined result does not match the current integrity block');
      }
      const replacement = input.requeue
        ? await directedRetryPort.authorizeReplacement({
            fullFence: context.fullFence,
            assetKey: context.assetKey,
            claim,
            quarantinedResult: target
          })
        : null;
      disposition = await context.journal.discardIntegrityBlock(
        context.claimFence,
        {
        action: 'discard_quarantined_result',
        expectedBlockId: claim.integrityBlockId,
        requeue: input.requeue,
        retirementDiagnostic: {
          reasonCode: input.requeue
            ? 'USER_DISCARDED_AND_REQUEUED'
            : 'USER_DISCARDED_WITHOUT_REQUEUE',
          message: input.requeue
            ? '用户明确放弃隔离图片并授权一次定向重试资格'
            : '用户明确放弃隔离图片且关闭本批结果',
          observedAt: canonicalNow(now)
        },
        evidenceSummary,
        replacement
        }
      );
    }
    const durableProjectGateBeforeRetention = await readProjectGate(projectId);
    const remaining = validateQuarantinedResults(quarantinedResults.filter(
      ({ claimId }) => claimId !== target.claimId
    ));
    if (input.requeue) {
      await completeDiscardedDirectedRetry({
        context,
        target,
        retiredClaim: disposition.retiredClaim,
        replacementClaim: disposition.replacementClaim,
        retentionPort,
        directedRetryPort,
        quarantineAuthorityPort,
        projectIntegrityBlocked: quarantineReasonRequiresProjectBlock(target.reasonCode)
          || durableProjectGateBeforeRetention
      });
    } else {
      const retained = await retentionPort.retainDiscarded({
        quarantinedResult: target,
        retiredClaim: disposition.retiredClaim,
        retainForMilliseconds: 7 * 24 * 60 * 60 * 1_000,
        projectIntegrityBlocked: quarantineReasonRequiresProjectBlock(target.reasonCode)
          || durableProjectGateBeforeRetention
      });
      if (retained !== true) {
        throw new TypeError('diagnostic retention port did not prove durable retention');
      }
      const retiredAuthority = await quarantineAuthorityPort.retire({
        fullFence: context.fullFence,
        quarantinedResult: target
      });
      if (!retiredAuthority || typeof retiredAuthority !== 'object') {
        throw new TypeError('quarantine authority retirement returned an invalid result');
      }
    }
    const projectIntegrityBlocked = quarantineReasonRequiresProjectBlock(target.reasonCode)
      || projectBlockedBy(remaining)
      || await readProjectGate(projectId);
    const blocked = remaining.length > 0 || projectIntegrityBlocked;
    return Object.freeze({
      version: ACTION_VERSION,
      action: 'discard_quarantined_result',
      claimId: target.claimId,
      outcome: input.requeue ? 'discarded_requeued' : 'discarded_closed',
      quarantinedResults: remaining,
      projectIntegrityBlocked,
      terminalPhase: blocked ? TERMINAL.blocked : TERMINAL.discarded,
      targetedRetryQueued: input.requeue
    });
  };

  return Object.freeze({
    recoverProject,
    recheckQuarantinedResult,
    discardQuarantinedResult
  });
};
