import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  CLAIM_STABLE_STATE_RANK,
  CLAIM_STABLE_STATES
} from '../../../engine/scripts/lib/imagegen-claim-contract.mjs';
import {
  QUARANTINE_REASON_CODES,
  createQuarantinedResult,
  quarantinedResultSha256,
  quarantineReasonRequiresProjectBlock,
  validateQuarantinedResult
} from '../builtin-generation/quarantined-result-contract.mjs';
import {
  normalizeTurnWithoutImageEvidence,
} from '../imagegen-global-scheduler-contract.mjs';
import {
  normalizeRecoveryFenceV1,
  normalizeRecoveryPortDecision,
  recoveryFenceV1MismatchedFields,
  recoveryFenceV1ToClaimFenceV1
} from './contracts.mjs';
import { classifyRecoveryError } from './error-classification.mjs';

const RECEIPT_IDENTITY_FIELDS = Object.freeze([
  'projectId',
  'projectRootIdentity',
  'lane',
  'executionId',
  'slot',
  'claimId',
  'nonce',
  'fenceEpoch',
  'runtimeGeneration'
]);
const RECOVERABLE_OVERLAYS = new Set(['retry_wait', 'environment_blocked']);
const EVIDENCE_STATES = new Set([
  'active',
  'not_ready',
  'ready',
  'steered',
  'terminated_without_image',
  'uncertain'
]);
const CANDIDATE_FIELDS = Object.freeze([
  'threadId',
  'turnId',
  'itemId',
  'savedPath',
  'pngSha256',
  'promptSha256',
  'sourceImageFingerprint',
  'referenceFingerprints',
  'invocationEvidence'
]);
const EVIDENCE_FIELDS = Object.freeze([
  'state',
  'threadId',
  'turnId',
  'itemId',
  'turnWithoutImageEvidence',
  'candidates'
]);
const PNG_SHA256 = /^[a-f0-9]{64}$/u;
const REASON_CODES = new Set(QUARANTINE_REASON_CODES);
const RETRY_DELAYS_MS = Object.freeze([2, 5, 10, 20, 30, 60, 90, 90]
  .map((seconds) => seconds * 1_000));
const unarchiveOperations = new Map();

const isRecord = (value) => value !== null && typeof value === 'object'
  && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const exactKeys = (value, keys) => isRecord(value)
  && Reflect.ownKeys(value).every((key) => typeof key === 'string')
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
const safeId = (value, label, { nullable = false } = {}) => {
  if (nullable && value === null) return null;
  if (typeof value !== 'string' || value.length === 0 || value.length > 512
    || value.trim() !== value || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) {
    throw new TypeError(`${label} must be a bounded opaque identifier`);
  }
  return value;
};
const safePath = (value, label) => {
  if (typeof value !== 'string' || value.length === 0 || value.length > 32_767
    || value.includes('\0') || !isAbsolute(value)) {
    throw new TypeError(`${label} must be a bounded absolute path`);
  }
  return value;
};
const assertSha256 = (value, label) => {
  if (typeof value !== 'string' || !PNG_SHA256.test(value)) {
    throw new TypeError(`${label} must be a lowercase SHA-256 digest`);
  }
  return value;
};
const nowIso = (now) => {
  const value = now();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError('now must return a valid Date');
  }
  return value.toISOString();
};
const receiptIdentity = (receipt) => Object.fromEntries(
  RECEIPT_IDENTITY_FIELDS.map((field) => [field, receipt[field]])
);
const trustedImageObserved = (receipt) => receipt.savedPath !== null
  && receipt.pngSha256 !== null;
const retryAt = (now, attempt) => {
  const normalizedAttempt = Number.isSafeInteger(attempt) && attempt >= 0 ? attempt : 0;
  const index = Math.min(normalizedAttempt, RETRY_DELAYS_MS.length - 1);
  return new Date(now().getTime() + RETRY_DELAYS_MS[index]).toISOString();
};
const decision = ({
  state,
  detected = 1,
  recovered = 0,
  blocked = 0,
  nextRetryAt = null,
  message,
  quarantinedResults = [],
  projectIntegrityBlocked = false
}) => normalizeRecoveryPortDecision({
  state,
  detected,
  recovered,
  retryQueued: 0,
  blocked,
  nextRetryAt,
  message,
  quarantinedResults,
  blockedCount: quarantinedResults.length,
  projectIntegrityBlocked
});

const mismatchReason = (field) => ({
  accountIdentityHash: 'ACCOUNT_IDENTITY_HASH_MISMATCH',
  projectRootIdentity: 'PROJECT_ROOT_IDENTITY_CONFLICT',
  projectId: 'PROJECT_ID_MISMATCH',
  lane: 'LANE_MISMATCH',
  executionId: 'EXECUTION_ID_MISMATCH',
  slot: 'SLOT_MISMATCH',
  claimId: 'CLAIM_ID_MISMATCH',
  nonce: 'NONCE_MISMATCH',
  fenceEpoch: 'FENCE_EPOCH_MISMATCH',
  runtimeGeneration: 'RUNTIME_GENERATION_MISMATCH'
})[field] ?? 'INVOCATION_RECEIPT_CONFLICT';

const assertFullFence = (expected, observed) => {
  const mismatches = recoveryFenceV1MismatchedFields(expected, observed);
  if (mismatches.length > 0) {
    throw makeIntegrityError(
      mismatchReason(mismatches[0]),
      `recovery fence mismatch: ${mismatches.join(', ')}`
    );
  }
  return observed;
};

const makeIntegrityError = (reasonCode, message, options = {}) => {
  if (!REASON_CODES.has(reasonCode)) {
    throw new TypeError(`unsupported recovery integrity reason: ${reasonCode}`);
  }
  const error = new Error(message);
  error.code = options.code ?? 'IMAGEGEN_RECOVERY_INTEGRITY_CONFLICT';
  error.reasonCode = reasonCode;
  error.integrityConflict = true;
  if (options.candidate) error.candidate = options.candidate;
  return error;
};

const assertReceiptRecoveryEvidence = (expected, observed) => {
  for (const field of ['threadId', 'turnId', 'itemId']) {
    if (expected[field] !== observed[field]) {
      throw makeIntegrityError(
        `${field.replace(/Id$/u, '').toUpperCase()}_ID_MISMATCH`,
        `invocation receipt ${field} changed inside the final transaction`
      );
    }
  }
  if (expected.promptSha256 !== observed.promptSha256) {
    throw makeIntegrityError(
      'PROMPT_EVIDENCE_MISMATCH',
      'invocation receipt Prompt SHA changed inside the final transaction'
    );
  }
  if (expected.revisedPrompt !== observed.revisedPrompt) {
    throw makeIntegrityError(
      'PROMPT_EVIDENCE_MISMATCH',
      'invocation receipt revised Prompt changed inside the final transaction'
    );
  }
  if (!isDeepStrictEqual(
    expected.sourceImageFingerprint,
    observed.sourceImageFingerprint
  )) {
    throw makeIntegrityError(
      'SOURCE_FINGERPRINT_CHANGED',
      'invocation receipt source fingerprint changed inside the final transaction'
    );
  }
  if (!isDeepStrictEqual(expected.referenceFingerprints, observed.referenceFingerprints)) {
    throw makeIntegrityError(
      'REFERENCE_FINGERPRINT_CHANGED',
      'invocation receipt reference fingerprints changed inside the final transaction'
    );
  }
  if (expected.savedPath !== observed.savedPath
    || expected.pngSha256 !== observed.pngSha256) {
    throw makeIntegrityError(
      'PNG_SHA256_MISMATCH',
      'invocation receipt PNG evidence changed inside the final transaction'
    );
  }
  if (expected.imageCompletedAt !== observed.imageCompletedAt) {
    throw makeIntegrityError(
      'INVOCATION_RECEIPT_CONFLICT',
      'invocation receipt image completion time changed inside the final transaction'
    );
  }
  if (observed.stableState !== 'image_recorded') {
    throw makeIntegrityError(
      'INVOCATION_RECEIPT_CONFLICT',
      'final transaction observed a non-image_recorded invocation receipt'
    );
  }
};

const phaseEvidenceSummary = (claim, stableState) => {
  const rank = CLAIM_STABLE_STATE_RANK[stableState];
  const entry = Number.isInteger(rank) && rank > 0
    ? claim?.phaseEvidence?.[rank - 1]
    : null;
  if (!isRecord(entry) || entry.stableState !== stableState
    || !isRecord(entry.evidenceSummary)) {
    throw makeIntegrityError(
      'INVOCATION_RECEIPT_CONFLICT',
      `claim lacks immutable ${stableState} phase evidence`
    );
  }
  return entry.evidenceSummary;
};

const assertJournalImageRecordedEvidence = (claim, receipt) => {
  if (CLAIM_STABLE_STATE_RANK[claim.state.stableState]
    < CLAIM_STABLE_STATE_RANK.image_recorded) return;
  const summary = phaseEvidenceSummary(claim, 'image_recorded');
  for (const field of ['threadId', 'turnId', 'itemId']) {
    if (summary[field] !== receipt[field]) {
      throw makeIntegrityError(
        `${field.replace(/Id$/u, '').toUpperCase()}_ID_MISMATCH`,
        `immutable image_recorded journal evidence disagrees with receipt ${field}`
      );
    }
  }
  if (summary.savedPath !== receipt.savedPath
    || summary.pngSha256 !== receipt.pngSha256) {
    throw makeIntegrityError(
      'PNG_SHA256_MISMATCH',
      'immutable image_recorded journal evidence disagrees with receipt PNG'
    );
  }
};

const normalizeStagedSummary = (value, expectedPngSha256) => {
  if (!exactKeys(value, ['stagedPath', 'pngSha256'])) {
    throw makeIntegrityError(
      'INVOCATION_RECEIPT_CONFLICT',
      'immutable staged phase evidence has an invalid shape'
    );
  }
  const stagedPath = safePath(value.stagedPath, 'staged evidence path');
  const pngSha256 = assertSha256(value.pngSha256, 'staged evidence PNG SHA');
  if (pngSha256 !== expectedPngSha256) {
    throw makeIntegrityError(
      'PNG_SHA256_MISMATCH',
      'immutable staged phase evidence differs from the invocation receipt'
    );
  }
  return Object.freeze({ stagedPath, pngSha256 });
};

const normalizeCandidate = (value) => {
  if (!exactKeys(value, CANDIDATE_FIELDS)) {
    throw makeIntegrityError(
      'INVOCATION_RECEIPT_CONFLICT',
      'exact evidence candidate fields are invalid'
    );
  }
  const savedPath = safePath(value.savedPath, 'candidate.savedPath');
  if (!Array.isArray(value.referenceFingerprints) || value.invocationEvidence === null
    || typeof value.invocationEvidence !== 'object') {
    throw makeIntegrityError(
      'INVOCATION_RECEIPT_CONFLICT',
      'candidate fingerprints or invocation evidence are invalid'
    );
  }
  return Object.freeze({
    threadId: safeId(value.threadId, 'candidate.threadId'),
    turnId: safeId(value.turnId, 'candidate.turnId'),
    itemId: safeId(value.itemId, 'candidate.itemId'),
    savedPath,
    pngSha256: assertSha256(value.pngSha256, 'candidate.pngSha256'),
    promptSha256: assertSha256(value.promptSha256, 'candidate.promptSha256'),
    sourceImageFingerprint: structuredClone(value.sourceImageFingerprint),
    referenceFingerprints: structuredClone(value.referenceFingerprints),
    invocationEvidence: value.invocationEvidence
  });
};

const normalizeEvidence = (value) => {
  if (!exactKeys(value, EVIDENCE_FIELDS) || !EVIDENCE_STATES.has(value.state)
    || !Array.isArray(value.candidates)) {
    throw makeIntegrityError(
      'INVOCATION_RECEIPT_CONFLICT',
      'exact evidence resolver returned an invalid result'
    );
  }
  return Object.freeze({
    state: value.state,
    threadId: safeId(value.threadId, 'evidence.threadId', { nullable: true }),
    turnId: safeId(value.turnId, 'evidence.turnId', { nullable: true }),
    itemId: safeId(value.itemId, 'evidence.itemId', { nullable: true }),
    turnWithoutImageEvidence: value.turnWithoutImageEvidence === null
      ? null
      : normalizeTurnWithoutImageEvidence(value.turnWithoutImageEvidence),
    candidates: Object.freeze(value.candidates.map(normalizeCandidate))
  });
};

const evidenceFingerprint = (value) => createHash('sha256')
  .update(JSON.stringify(value))
  .digest('hex');

const withUnarchiveSingleFlight = (threadId, operation) => {
  const existing = unarchiveOperations.get(threadId);
  if (existing) return existing;
  const pending = Promise.resolve().then(operation).finally(() => {
    if (unarchiveOperations.get(threadId) === pending) unarchiveOperations.delete(threadId);
  });
  unarchiveOperations.set(threadId, pending);
  return pending;
};

export const createImagegenPersistenceRecoveryKernel = ({
  accountContextPort,
  evidencePort,
  stagingPort,
  capacityPort,
  projectGatePort,
  threadLifecyclePort = null,
  now = () => new Date()
} = {}) => {
  if (!accountContextPort || typeof accountContextPort.readCurrent !== 'function'
    || !evidencePort || typeof evidencePort.readExact !== 'function'
    || !stagingPort || typeof stagingPort.stageExactPng !== 'function'
    || typeof stagingPort.verifyExactStagedPng !== 'function'
    || !capacityPort || typeof capacityPort.releaseClaim !== 'function'
    || !projectGatePort || typeof projectGatePort.blockProject !== 'function'
    || !(threadLifecyclePort === null
      || (typeof threadLifecyclePort.inspectExact === 'function'
        && typeof threadLifecyclePort.unarchiveExact === 'function'))
    || typeof now !== 'function') {
    throw new TypeError('persistence recovery kernel ports are incomplete');
  }

  const requireContext = (context) => {
    const fullFence = normalizeRecoveryFenceV1(context?.fullFence);
    const quarantinedResult = context?.quarantinedResult === null
      || context?.quarantinedResult === undefined
      ? null
      : validateQuarantinedResult(context.quarantinedResult);
    if (!context?.journal || typeof context.journal.inspect !== 'function'
      || typeof context.journal.advanceStable !== 'function'
      || typeof context.journal.applyOverlay !== 'function'
      || typeof context.journal.clearRecoverableOverlay !== 'function'
      || typeof context.journal.resolveIntegrityBlock !== 'function'
      || !context?.receipt || typeof context.receipt.readSnapshot !== 'function'
      || typeof context.receipt.bindTurn !== 'function'
      || typeof context.receipt.bindImageStarted !== 'function'
      || typeof context.receipt.recordImageCompleted !== 'function'
      || !context?.submitter || typeof context.submitter.commitRecovered !== 'function'
      || typeof context.submitter.inspectPublication !== 'function') {
      throw new TypeError('recovery claim context is incomplete');
    }
    if (quarantinedResult !== null
      && (quarantinedResult.claimId !== fullFence.claimId
        || quarantinedResult.executionId !== fullFence.executionId
        || quarantinedResult.lane !== fullFence.lane
        || quarantinedResult.assetKey !== context.assetKey)) {
      throw new TypeError('quarantined recovery context crossed its exact claim identity');
    }
    return {
      ...context,
      assetKey: safeId(context.assetKey, 'assetKey'),
      fullFence,
      claimFence: recoveryFenceV1ToClaimFenceV1(fullFence),
      quarantinedResult
    };
  };

  const readCurrentFence = async (context, receipt, publicationAuthority = null) => {
    const rawAccount = publicationAuthority ?? await accountContextPort.readCurrent({
        projectId: context.fullFence.projectId,
        lane: context.fullFence.lane,
        claimId: context.fullFence.claimId
      });
    if (publicationAuthority === null
      ? !exactKeys(rawAccount, ['accountIdentityHash', 'runtimeGeneration'])
      : !isRecord(rawAccount)
        || typeof rawAccount.accountIdentityHash !== 'string'
        || typeof rawAccount.runtimeGeneration !== 'string') {
      throw new TypeError('account context port returned an invalid identity');
    }
    const account = publicationAuthority === null
      ? rawAccount
      : Object.freeze({
          accountIdentityHash: rawAccount.accountIdentityHash,
          runtimeGeneration: rawAccount.runtimeGeneration
        });
    return {
      account,
      receiptFence: normalizeRecoveryFenceV1({
        accountIdentityHash: account.accountIdentityHash,
        projectRootIdentity: receipt.projectRootIdentity,
        projectId: receipt.projectId,
        lane: receipt.lane,
        executionId: receipt.executionId,
        slot: receipt.slot,
        claimId: receipt.claimId,
        nonce: receipt.nonce,
        fenceEpoch: receipt.fenceEpoch,
        runtimeGeneration: receipt.runtimeGeneration
      })
    };
  };

  const assertAuthorities = async (context) => {
    if (context.journal.projectId !== context.fullFence.projectId) {
      throw makeIntegrityError('PROJECT_ID_MISMATCH', 'claim journal project scope changed');
    }
    if (context.journal.lane !== context.fullFence.lane) {
      throw makeIntegrityError('LANE_MISMATCH', 'claim journal lane scope changed');
    }
    if (context.journal.projectRootIdentity !== context.fullFence.projectRootIdentity) {
      throw makeIntegrityError(
        'PROJECT_ROOT_IDENTITY_CONFLICT',
        'claim journal project-root scope changed'
      );
    }
    const [claim, receipt] = await Promise.all([
      context.journal.inspect(context.claimFence),
      context.receipt.readSnapshot()
    ]);
    const { account, receiptFence } = await readCurrentFence(context, receipt);
    assertFullFence(context.fullFence, receiptFence);
    if (account.accountIdentityHash !== context.fullFence.accountIdentityHash) {
      throw makeIntegrityError(
        'ACCOUNT_IDENTITY_HASH_MISMATCH',
        'scheduler account identity changed during recovery'
      );
    }
    if (account.runtimeGeneration !== context.fullFence.runtimeGeneration
      && claim.state.stableState !== 'completed'
      && context.quarantinedResult === null) {
      throw makeIntegrityError(
        'RUNTIME_GENERATION_MISMATCH',
        'scheduler runtime generation changed during recovery'
      );
    }
    if (claim.promptSha256 !== receipt.promptSha256) {
      throw makeIntegrityError('PROMPT_EVIDENCE_MISMATCH', 'claim and receipt Prompt SHA differ');
    }
    if (!isDeepStrictEqual(claim.sourceImageFingerprint, receipt.sourceImageFingerprint)) {
      throw makeIntegrityError(
        'SOURCE_FINGERPRINT_CHANGED',
        'claim and receipt source fingerprints differ'
      );
    }
    if (!isDeepStrictEqual(claim.referenceFingerprints, receipt.referenceFingerprints)) {
      throw makeIntegrityError(
        'REFERENCE_FINGERPRINT_CHANGED',
        'claim and receipt reference fingerprints differ'
      );
    }
    assertJournalImageRecordedEvidence(claim, receipt);
    return { claim, receipt };
  };

  const releaseCapacity = async (
    context,
    state,
    quarantinedResult = null,
    turnWithoutImageEvidence = null
  ) => {
    const released = await capacityPort.releaseClaim({
      fullFence: context.fullFence,
      state,
      ...(quarantinedResult === null ? {} : { quarantinedResult }),
      ...(turnWithoutImageEvidence === null ? {} : { turnWithoutImageEvidence })
    });
    if (released !== true && released !== false) {
      throw new TypeError('capacity release port returned an invalid result');
    }
  };

  const protectRetry = async (context, claim, error, attempt, overlay) => {
    const classification = classifyRecoveryError(error);
    const reasonCode = String(error?.code ?? classification.category ?? 'RECOVERY_NOT_READY')
      .toUpperCase().replace(/[^A-Z0-9_]/gu, '_').slice(0, 256);
    try {
      const current = await context.journal.inspect(context.claimFence);
      if (current.state.overlay === null) {
        await context.journal.applyOverlay(context.claimFence, overlay, {
          reasonCode: reasonCode || 'RECOVERY_NOT_READY',
          message: String(error?.message ?? 'recovery evidence is not ready').slice(0, 4096),
          observedAt: nowIso(now)
        });
      } else if (current.state.overlay !== overlay
        && !RECOVERABLE_OVERLAYS.has(current.state.overlay)) {
        throw error;
      }
    } catch (overlayError) {
      if (overlayError === error || classifyRecoveryError(overlayError).category
        !== 'local_environment_or_persistence') throw overlayError;
    }
    return decision({
      state: 'retry_wait',
      nextRetryAt: retryAt(now, attempt),
      message: classification.category === 'local_environment_or_persistence'
        ? '本地环境或持久化暂时不可用；原图与 claim 已保留，恢复不会重新调用 ImageGen。'
        : 'exact 图片或 Prompt 证据尚未就绪；原 claim 将按有界退避复检。'
    });
  };

  const quarantine = async (context, claim, receipt, error, candidate = null) => {
    const reasonCode = error.reasonCode;
    if (!REASON_CODES.has(reasonCode)) throw error;
    let blockedClaim = claim;
    if (claim.state.overlay === null) {
      blockedClaim = await context.journal.applyOverlay(
        context.claimFence,
        'integrity_blocked',
        {
          reasonCode,
          message: String(error.message).slice(0, 4096),
          observedAt: nowIso(now)
        }
      );
    } else if (claim.state.overlay !== 'integrity_blocked') {
      throw error;
    }
    const diagnostic = blockedClaim.overlayDiagnostic;
    const imagePath = receipt.savedPath ?? candidate?.savedPath ?? null;
    const imageSha = receipt.pngSha256 ?? candidate?.pngSha256 ?? null;
    const result = createQuarantinedResult({
      claimId: context.fullFence.claimId,
      executionId: context.fullFence.executionId,
      lane: context.fullFence.lane,
      assetKey: context.assetKey,
      reasonCode: diagnostic.reasonCode,
      message: diagnostic.message.slice(0, 500),
      generatedImagePath: imagePath,
      pngSha256: imageSha,
      threadId: receipt.threadId,
      turnId: receipt.turnId,
      itemId: receipt.itemId,
      createdAt: diagnostic.observedAt,
      availableActions: ['recheck_quarantined_result', 'discard_quarantined_result']
    });
    const projectBlocked = quarantineReasonRequiresProjectBlock(result.reasonCode);
    if (projectBlocked) {
      const gated = await projectGatePort.blockProject({
        fullFence: context.fullFence,
        reasonCode: result.reasonCode,
        quarantinedResult: result
      });
      if (gated !== true && gated !== false) {
        throw new TypeError('project integrity gate port returned an invalid result');
      }
    }
    await releaseCapacity(
      context,
      projectBlocked ? 'project_integrity_blocked' : 'integrity_blocked',
      result
    );
    return decision({
      state: projectBlocked ? 'project_integrity_blocked' : 'integrity_blocked',
      blocked: 1,
      message: result.message,
      quarantinedResults: [result],
      projectIntegrityBlocked: projectBlocked
    });
  };

  const reconcileManagedThread = async (context, receipt, attempt) => {
    if (threadLifecyclePort === null || receipt.threadId === null) return null;
    const lifecycle = await threadLifecyclePort.inspectExact({
      fullFence: context.fullFence,
      threadId: receipt.threadId,
      turnId: receipt.turnId,
      itemId: receipt.itemId
    });
    const state = lifecycle?.state;
    if (state === 'steered') {
      throw makeIntegrityError(
        'MANAGED_THREAD_STEERED',
        'managed ImageGen thread received external user input'
      );
    }
    if (state !== 'archived') return null;
    try {
      await withUnarchiveSingleFlight(receipt.threadId, () => (
        threadLifecyclePort.unarchiveExact({
          fullFence: context.fullFence,
          threadId: receipt.threadId
        })
      ));
      return null;
    } catch (error) {
      if (trustedImageObserved(receipt)) return null;
      error.code ??= 'MANAGED_THREAD_UNARCHIVE_FAILED';
      return protectRetry(context, null, error, attempt, 'environment_blocked');
    }
  };

  const syncReceipt = async (context, receipt, candidate) => {
    let current = receipt;
    const identity = receiptIdentity(current);
    if (current.stableState === 'invocation_registered') {
      if (current.turnDispatchId === null) {
        throw makeIntegrityError(
          'INVOCATION_RECEIPT_CONFLICT',
          'turn identity cannot recover without the persisted dispatch gate'
        );
      }
      await context.receipt.bindTurn({
        identity,
        threadId: candidate.threadId,
        turnId: candidate.turnId,
        dispatchId: current.turnDispatchId
      });
      current = await context.receipt.readSnapshot();
    }
    if (current.stableState === 'turn_started') {
      await context.receipt.bindImageStarted({
        identity: receiptIdentity(current),
        threadId: candidate.threadId,
        turnId: candidate.turnId,
        itemId: candidate.itemId
      });
      current = await context.receipt.readSnapshot();
    }
    if (current.stableState === 'image_started') {
      await context.receipt.recordImageCompleted({
        identity: receiptIdentity(current),
        evidence: candidate.invocationEvidence
      });
      current = await context.receipt.readSnapshot();
    }
    if (current.stableState !== 'image_recorded') {
      throw makeIntegrityError(
        'INVOCATION_RECEIPT_CONFLICT',
        `receipt cannot recover an image from ${current.stableState}`
      );
    }
    return current;
  };

  const syncJournalFromReceipt = async (context, claim, receipt) => {
    let current = claim;
    if (RECOVERABLE_OVERLAYS.has(current.state.overlay)) {
      current = await context.journal.clearRecoverableOverlay(context.claimFence);
    }
    const receiptRank = CLAIM_STABLE_STATE_RANK[receipt.stableState];
    const claimRank = CLAIM_STABLE_STATE_RANK[current.state.stableState];
    if (!Number.isInteger(receiptRank) || receiptRank > CLAIM_STABLE_STATE_RANK.image_recorded
      || claimRank > receiptRank && claimRank <= CLAIM_STABLE_STATE_RANK.image_recorded) {
      throw makeIntegrityError(
        'INVOCATION_RECEIPT_CONFLICT',
        'claim journal and invocation receipt phases conflict'
      );
    }
    for (const stableState of CLAIM_STABLE_STATES.slice(claimRank + 1, receiptRank + 1)) {
      current = await context.journal.advanceStable(context.claimFence, stableState, {
        receiptState: stableState,
        threadId: receipt.threadId,
        turnId: receipt.turnId,
        itemId: receipt.itemId,
        savedPath: stableState === 'image_recorded' ? receipt.savedPath : null,
        pngSha256: stableState === 'image_recorded' ? receipt.pngSha256 : null
      });
    }
    return current;
  };

  const verifyCandidate = (receipt, evidence, candidate) => {
    for (const field of ['threadId', 'turnId', 'itemId']) {
      if (receipt[field] !== null && evidence[field] !== null
        && receipt[field] !== evidence[field]) {
        throw makeIntegrityError(
          `${field.replace(/Id$/u, '').toUpperCase()}_ID_MISMATCH`,
          `evidence ${field} conflicts with the invocation receipt`,
          { candidate }
        );
      }
    }
    const locator = [
      ['threadId', receipt.threadId ?? evidence.threadId],
      ['turnId', receipt.turnId ?? evidence.turnId],
      ['itemId', receipt.itemId ?? evidence.itemId]
    ];
    for (const [field, expected] of locator) {
      if (expected !== null && candidate[field] !== expected) {
        throw makeIntegrityError(
          `${field.replace(/Id$/u, '').toUpperCase()}_ID_MISMATCH`,
          `candidate ${field} conflicts with the exact managed locator`,
          { candidate }
        );
      }
    }
    if (candidate.promptSha256 !== receipt.promptSha256) {
      throw makeIntegrityError(
        'PROMPT_EVIDENCE_MISMATCH',
        'candidate Prompt evidence differs from the invocation receipt',
        { candidate }
      );
    }
    if (!isDeepStrictEqual(candidate.sourceImageFingerprint, receipt.sourceImageFingerprint)) {
      throw makeIntegrityError(
        'SOURCE_FINGERPRINT_CHANGED',
        'candidate source fingerprint changed after claim',
        { candidate }
      );
    }
    if (!isDeepStrictEqual(candidate.referenceFingerprints, receipt.referenceFingerprints)) {
      throw makeIntegrityError(
        'REFERENCE_FINGERPRINT_CHANGED',
        'candidate reference fingerprints changed after claim',
        { candidate }
      );
    }
    if (receipt.savedPath !== null && receipt.savedPath !== candidate.savedPath) {
      throw makeIntegrityError(
        'INVOCATION_RECEIPT_CONFLICT',
        'candidate savedPath differs from the immutable receipt',
        { candidate }
      );
    }
    if (receipt.pngSha256 !== null && receipt.pngSha256 !== candidate.pngSha256) {
      throw makeIntegrityError(
        'PNG_SHA256_MISMATCH',
        'candidate PNG SHA differs from the immutable receipt',
        { candidate }
      );
    }
  };

  const persistedEvidenceCandidate = (claim, receipt) => {
    const summary = phaseEvidenceSummary(claim, 'evidence_verified');
    if (!exactKeys(summary, [
      'threadId',
      'turnId',
      'itemId',
      'promptSha256',
      'sourceImageFingerprint',
      'referenceFingerprints',
      'stagedPath',
      'pngSha256'
    ])) {
      throw makeIntegrityError(
        'INVOCATION_RECEIPT_CONFLICT',
        'immutable verified evidence has an invalid shape'
      );
    }
    const candidate = normalizeCandidate({
      threadId: summary.threadId,
      turnId: summary.turnId,
      itemId: summary.itemId,
      savedPath: receipt.savedPath,
      pngSha256: summary.pngSha256,
      promptSha256: summary.promptSha256,
      sourceImageFingerprint: summary.sourceImageFingerprint,
      referenceFingerprints: summary.referenceFingerprints,
      invocationEvidence: {}
    });
    verifyCandidate(receipt, {
      threadId: candidate.threadId,
      turnId: candidate.turnId,
      itemId: candidate.itemId
    }, candidate);
    return Object.freeze({
      candidate,
      stagedPath: safePath(summary.stagedPath, 'verified evidence staged path'),
      pngSha256: assertSha256(summary.pngSha256, 'verified evidence PNG SHA')
    });
  };

  const advanceBusinessPhases = async (context, claim, receipt, candidate) => {
    const claimRank = CLAIM_STABLE_STATE_RANK[claim.state.stableState];
    let staged;
    if (claimRank >= CLAIM_STABLE_STATE_RANK.staged) {
      const persisted = normalizeStagedSummary(
        phaseEvidenceSummary(claim, 'staged'),
        receipt.pngSha256
      );
      staged = await stagingPort.verifyExactStagedPng({
        fullFence: context.fullFence,
        assetKey: context.assetKey,
        stagedPath: persisted.stagedPath,
        expectedPngSha256: persisted.pngSha256
      });
      if (isRecord(staged) && staged.stagedPath !== persisted.stagedPath) {
        throw makeIntegrityError(
          'INVOCATION_RECEIPT_CONFLICT',
          'staging verifier changed the immutable staged path'
        );
      }
    } else {
      staged = await stagingPort.stageExactPng({
        fullFence: context.fullFence,
        assetKey: context.assetKey,
        savedPath: receipt.savedPath,
        expectedPngSha256: receipt.pngSha256
      });
    }
    if (!exactKeys(staged, ['stagedPath', 'pngSha256'])
      || !isAbsolute(staged.stagedPath)
      || !PNG_SHA256.test(staged.pngSha256)
      || staged.pngSha256 !== receipt.pngSha256) {
      throw makeIntegrityError(
        'PNG_SHA256_MISMATCH',
        'staged PNG does not preserve the exact recorded digest',
        { candidate }
      );
    }
    let current = claim;
    const summaries = {
      staged: {
        stagedPath: staged.stagedPath,
        pngSha256: staged.pngSha256
      },
      evidence_verified: {
        threadId: candidate.threadId,
        turnId: candidate.turnId,
        itemId: candidate.itemId,
        promptSha256: candidate.promptSha256,
        sourceImageFingerprint: candidate.sourceImageFingerprint,
        referenceFingerprints: candidate.referenceFingerprints,
        stagedPath: staged.stagedPath,
        pngSha256: staged.pngSha256
      },
      publishing: {
        assetKey: context.assetKey,
        stagedPath: staged.stagedPath,
        pngSha256: staged.pngSha256
      }
    };
    for (const stableState of ['staged', 'evidence_verified', 'publishing']) {
      if (CLAIM_STABLE_STATE_RANK[current.state.stableState]
        < CLAIM_STABLE_STATE_RANK[stableState]) {
        current = await context.journal.advanceStable(
          context.claimFence,
          stableState,
          summaries[stableState]
        );
      }
    }
    return { claim: current, staged, evidenceSummary: summaries.evidence_verified };
  };

  const commit = async (context, claim, receipt, staged, evidenceSummary) => {
    const transactionToken = Object.freeze({});
    const verifyFenceInTransaction = async (observedFence, publicationAuthority = null) => {
      const observed = normalizeRecoveryFenceV1(observedFence);
      assertFullFence(context.fullFence, observed);
      const currentReceipt = await context.receipt.readSnapshot();
      const { account, receiptFence } = await readCurrentFence(
        context,
        currentReceipt,
        publicationAuthority
      );
      assertFullFence(context.fullFence, receiptFence);
      assertReceiptRecoveryEvidence(receipt, currentReceipt);
      const quarantineAuthoritySha256 = context.quarantinedResult === null
        ? null
        : quarantinedResultSha256(context.quarantinedResult);
      const exactQuarantineAuthority = quarantineAuthoritySha256 !== null
        && publicationAuthority?.publicationPermit?.quarantineAuthoritySha256
          === quarantineAuthoritySha256
        && publicationAuthority?.quarantineAuthoritySha256
          === quarantineAuthoritySha256;
      if (account.runtimeGeneration !== context.fullFence.runtimeGeneration
        && !exactQuarantineAuthority) {
        throw makeIntegrityError(
          'RUNTIME_GENERATION_MISMATCH',
          'runtime generation changed inside the final publication transaction'
        );
      }
      const currentClaim = await context.journal.inspect(context.claimFence);
      if (currentClaim.state.stableState !== 'publishing'
        || currentClaim.state.overlay !== null) {
        throw makeIntegrityError(
          'INVOCATION_RECEIPT_CONFLICT',
          'final transaction observed a non-publishing or blocked claim'
        );
      }
      return transactionToken;
    };
    const result = await context.submitter.commitRecovered({
      fullFence: context.fullFence,
      assetKey: context.assetKey,
      claim,
      receipt,
      staged,
      evidenceSummary,
      quarantinedResult: context.quarantinedResult,
      verifyFenceInTransaction
    });
    if (!isRecord(result) || result.transactionFenceToken !== transactionToken
      || !PNG_SHA256.test(result.pngSha256)
      || result.pngSha256 !== staged.pngSha256) {
      throw makeIntegrityError(
        'FORMAL_OUTPUT_HASH_CONFLICT',
        'business submitter did not prove the complete fence inside its final transaction'
      );
    }
    await context.journal.advanceStable(context.claimFence, 'completed', {
      assetKey: context.assetKey,
      pngSha256: result.pngSha256,
      publicationEvidence: result.publicationEvidence ?? null
    });
    if (result.capacityReleased !== true) {
      await releaseCapacity(context, 'completed');
    }
    return decision({
      state: 'recovered',
      recovered: 1,
      message: '原 ImageGen 结果已通过完整 fence 与 exact 证据幂等提交。'
    });
  };

  const completedReplay = async (context, claim, receipt) => {
    const publication = await context.submitter.inspectPublication({
      fullFence: context.fullFence,
      assetKey: context.assetKey,
      claim,
      receipt
    });
    if (!isRecord(publication) || publication.state !== 'completed'
      || publication.pngSha256 !== receipt.pngSha256) {
      const reasonCode = REASON_CODES.has(publication?.reasonCode)
        ? publication.reasonCode
        : 'FORMAL_OUTPUT_HASH_CONFLICT';
      throw makeIntegrityError(
        reasonCode,
        publication?.message ?? 'completed claim lacks exact formal publication evidence'
      );
    }
    assertFullFence(
      context.fullFence,
      normalizeRecoveryFenceV1(publication.fullFence)
    );
    if (typeof context.submitter.finalizeCompletedPublication === 'function') {
      const finalized = await context.submitter.finalizeCompletedPublication({
        fullFence: context.fullFence,
        assetKey: context.assetKey,
        claim,
        receipt,
        publication,
        quarantinedResult: context.quarantinedResult
      });
      if (finalized?.capacityReleased !== true) {
        throw makeIntegrityError(
          'FORMAL_OUTPUT_HASH_CONFLICT',
          'completed publication replay did not finalize its durable scheduler permit'
        );
      }
    } else {
      await releaseCapacity(context, 'completed');
    }
    return decision({
      state: 'recovered',
      recovered: 1,
      message: '正式输出、不可变 receipt 与 completed claim 已幂等确认。'
    });
  };

  const recoverClaim = async (rawContext, {
    attempt = 0,
    quarantinedResult: rawQuarantinedResult = null
  } = {}) => {
    let context;
    let authorities;
    let candidate = null;
    try {
      context = requireContext({
        ...rawContext,
        quarantinedResult: rawQuarantinedResult ?? rawContext?.quarantinedResult ?? null
      });
      authorities = await assertAuthorities(context);
      const { claim, receipt } = authorities;
      if (claim.state.overlay === 'integrity_blocked') {
        const existing = makeIntegrityError(
          claim.overlayDiagnostic.reasonCode,
          claim.overlayDiagnostic.message
        );
        return quarantine(context, claim, receipt, existing);
      }
      if (claim.state.overlay === 'retired') {
        return decision({
          state: 'no_trusted_image',
          message: '旧 claim 已退休；恢复端不会创建新 claim 或重新调用 ImageGen。'
        });
      }
      if (claim.state.stableState === 'completed') {
        return await completedReplay(context, claim, receipt);
      }
      const threadDecision = await reconcileManagedThread(context, receipt, attempt);
      if (threadDecision !== null) return threadDecision;
      if (CLAIM_STABLE_STATE_RANK[claim.state.stableState]
        >= CLAIM_STABLE_STATE_RANK.evidence_verified) {
        const synchronizedClaim = await syncJournalFromReceipt(
          context,
          claim,
          receipt
        );
        const persisted = persistedEvidenceCandidate(synchronizedClaim, receipt);
        candidate = persisted.candidate;
        const business = await advanceBusinessPhases(
          context,
          synchronizedClaim,
          receipt,
          candidate
        );
        if (business.staged.stagedPath !== persisted.stagedPath
          || business.staged.pngSha256 !== persisted.pngSha256) {
          throw makeIntegrityError(
            'PNG_SHA256_MISMATCH',
            'verified Prompt evidence and staged PNG evidence diverged after restart'
          );
        }
        return await commit(
          context,
          business.claim,
          receipt,
          business.staged,
          business.evidenceSummary
        );
      }
      const evidence = normalizeEvidence(await evidencePort.readExact({
        fullFence: context.fullFence,
        threadId: receipt.threadId,
        turnId: receipt.turnId,
        itemId: receipt.itemId,
        promptSha256: receipt.promptSha256,
        savedPath: receipt.savedPath,
        sourceImageFingerprint: receipt.sourceImageFingerprint,
        referenceFingerprints: receipt.referenceFingerprints,
        receiptState: receipt.stableState,
        turnStartedAt: receipt.turnStartedAt,
        imageStartedAt: receipt.imageStartedAt
      }));
      if (evidence.state === 'steered') {
        throw makeIntegrityError(
          'MANAGED_THREAD_STEERED',
          'managed ImageGen thread was externally steered'
        );
      }
      if (evidence.state === 'terminated_without_image' && !trustedImageObserved(receipt)) {
        const diagnostic = {
          reasonCode: 'TURN_TERMINATED_WITHOUT_IMAGE',
          message: 'Exact App Server turn terminated without an ImageGen item; claim retired before requeue.',
          observedAt: nowIso(now)
        };
        await context.journal.retire(context.claimFence, diagnostic);
        await context.receipt.retire({
          identity: context.fullFence,
          reasonCode: diagnostic.reasonCode,
          message: diagnostic.message
        });
        await releaseCapacity(
          context,
          'no_trusted_image',
          null,
          evidence.turnWithoutImageEvidence
        );
        return decision({
          state: 'no_trusted_image',
          message: '旧 turn 已精确证明终止且没有可信图片；仅上层可决定是否创建后续资格。'
        });
      }
      if (evidence.state !== 'ready') {
        const error = new Error('exact managed ImageGen evidence is not ready');
        error.code = evidence.state === 'uncertain'
          ? 'TURN_START_UNCERTAIN'
          : 'RECOVERY_EVIDENCE_NOT_READY';
        return await protectRetry(
          context,
          claim,
          error,
          attempt,
          evidence.state === 'uncertain' ? 'environment_blocked' : 'retry_wait'
        );
      }
      if (evidence.candidates.length === 0) {
        const error = new Error('exact evidence resolver has not produced an image candidate');
        error.code = 'RECOVERY_EVIDENCE_NOT_READY';
        return await protectRetry(context, claim, error, attempt, 'retry_wait');
      }
      if (evidence.candidates.length > 1) {
        throw makeIntegrityError(
          'MULTIPLE_IMAGE_CANDIDATES',
          'exact resolver did not produce one unique ImageGen candidate'
        );
      }
      [candidate] = evidence.candidates;
      verifyCandidate(receipt, evidence, candidate);
      const recordedReceipt = await syncReceipt(context, receipt, candidate);
      const synchronizedClaim = await syncJournalFromReceipt(context, claim, recordedReceipt);
      const business = await advanceBusinessPhases(
        context,
        synchronizedClaim,
        recordedReceipt,
        candidate
      );
      return await commit(
        context,
        business.claim,
        recordedReceipt,
        business.staged,
        business.evidenceSummary
      );
    } catch (error) {
      if (!context) throw error;
      let refreshed = authorities;
      try {
        refreshed = await assertAuthorities(context);
      } catch {
        // Keep the original classified failure; a second read must not turn a
        // stale authority into a permissive retry.
      }
      const supportedReasonCode = REASON_CODES.has(error?.reasonCode)
        ? error.reasonCode
        : REASON_CODES.has(error?.code)
          ? error.code
          : null;
      if (supportedReasonCode !== null) {
        const integrityError = error.reasonCode === supportedReasonCode
          ? error
          : makeIntegrityError(
              supportedReasonCode,
              String(error?.message ?? supportedReasonCode),
              { code: error?.code, candidate: error?.candidate ?? candidate }
            );
        return quarantine(
          context,
          refreshed?.claim ?? await context.journal.inspect(context.claimFence),
          refreshed?.receipt ?? await context.receipt.readSnapshot(),
          integrityError,
          integrityError.candidate ?? candidate
        );
      }
      if (error?.integrityConflict === true) throw error;
      const classification = classifyRecoveryError(error);
      if (classification.category === 'user_intervention') {
        const intervention = makeIntegrityError(
          'MANAGED_THREAD_STEERED',
          String(error?.message ?? 'managed ImageGen thread was externally steered'),
          { candidate: error?.candidate ?? candidate }
        );
        return quarantine(
          context,
          refreshed?.claim ?? await context.journal.inspect(context.claimFence),
          refreshed?.receipt ?? await context.receipt.readSnapshot(),
          intervention,
          intervention.candidate ?? candidate
        );
      }
      if (classification.category === 'local_environment_or_persistence'
        || classification.category === 'turn_start_uncertain') {
        return protectRetry(
          context,
          refreshed?.claim ?? null,
          error,
          attempt,
          'environment_blocked'
        );
      }
      if (classification.category === 'authority_not_ready') {
        return protectRetry(
          context,
          refreshed?.claim ?? null,
          error,
          attempt,
          'retry_wait'
        );
      }
      throw error;
    }
  };

  const retainedDecision = (quarantinedResult, message = null) => {
    const projectBlocked = quarantineReasonRequiresProjectBlock(
      quarantinedResult.reasonCode
    );
    return decision({
      state: projectBlocked ? 'project_integrity_blocked' : 'integrity_blocked',
      blocked: 1,
      message: message ?? quarantinedResult.message,
      quarantinedResults: [quarantinedResult],
      projectIntegrityBlocked: projectBlocked
    });
  };

  const projectEscalationDecision = async (context, quarantinedResult, {
    reasonCode,
    message,
    createdAt
  }) => {
    const projectEvidence = createQuarantinedResult({
      ...quarantinedResult,
      reasonCode,
      message: String(message).slice(0, 500),
      createdAt
    });
    const gated = await projectGatePort.blockProject({
      fullFence: context.fullFence,
      reasonCode: projectEvidence.reasonCode,
      quarantinedResult: projectEvidence
    });
    if (gated !== true && gated !== false) {
      throw new TypeError('project integrity gate port returned an invalid result');
    }
    return decision({
      state: 'project_integrity_blocked',
      blocked: 1,
      message: projectEvidence.message,
      quarantinedResults: [projectEvidence],
      projectIntegrityBlocked: true
    });
  };

  const recheckClaim = async (rawContext, quarantinedValue, { attempt = 0 } = {}) => {
    const quarantinedResult = validateQuarantinedResult(quarantinedValue);
    const context = requireContext({ ...rawContext, quarantinedResult });
    if (quarantinedResult.claimId !== context.fullFence.claimId
      || quarantinedResult.executionId !== context.fullFence.executionId
      || quarantinedResult.lane !== context.fullFence.lane
      || quarantinedResult.assetKey !== context.assetKey) {
      throw new TypeError('quarantined result does not belong to the exact recovery claim');
    }
    try {
      const { claim, receipt } = await assertAuthorities(context);
      if (claim.state.overlay !== 'integrity_blocked'
        || claim.integrityBlockId === null) {
        throw new TypeError('quarantined claim is no longer at its exact integrity block');
      }
      const currentDiagnostic = claim.overlayDiagnostic;
      const targetMatchesCurrentBlock = currentDiagnostic?.reasonCode
          === quarantinedResult.reasonCode
        && currentDiagnostic.observedAt === quarantinedResult.createdAt
        && String(currentDiagnostic.message).slice(0, 500) === quarantinedResult.message;
      if (!targetMatchesCurrentBlock) {
        if (REASON_CODES.has(currentDiagnostic?.reasonCode)
          && quarantineReasonRequiresProjectBlock(currentDiagnostic.reasonCode)) {
          return await projectEscalationDecision(context, quarantinedResult, {
            reasonCode: currentDiagnostic.reasonCode,
            message: currentDiagnostic.message,
            createdAt: currentDiagnostic.observedAt
          });
        }
        return retainedDecision(
          quarantinedResult,
          '权威 integrity block 已变化；旧隔离身份不得解除当前 claim。'
        );
      }
      const threadDecision = await reconcileManagedThread(context, receipt, attempt);
      if (threadDecision !== null) return retainedDecision(quarantinedResult);
      const evidence = normalizeEvidence(await evidencePort.readExact({
        fullFence: context.fullFence,
        threadId: receipt.threadId,
        turnId: receipt.turnId,
        itemId: receipt.itemId,
        promptSha256: receipt.promptSha256,
        savedPath: receipt.savedPath,
        sourceImageFingerprint: receipt.sourceImageFingerprint,
        referenceFingerprints: receipt.referenceFingerprints,
        receiptState: receipt.stableState,
        turnStartedAt: receipt.turnStartedAt,
        imageStartedAt: receipt.imageStartedAt,
        recheck: true
      }));
      if (evidence.state !== 'ready' || evidence.candidates.length !== 1) {
        return retainedDecision(
          quarantinedResult,
          '复检未取得唯一可信图片证据；原隔离结果保持不变。'
        );
      }
      const candidate = evidence.candidates[0];
      verifyCandidate(receipt, evidence, candidate);
      const recordedReceipt = await syncReceipt(context, receipt, candidate);
      const staged = await stagingPort.stageExactPng({
        fullFence: context.fullFence,
        assetKey: context.assetKey,
        savedPath: recordedReceipt.savedPath,
        expectedPngSha256: recordedReceipt.pngSha256,
        recheck: true
      });
      if (!exactKeys(staged, ['stagedPath', 'pngSha256'])
        || !isAbsolute(staged.stagedPath)
        || !PNG_SHA256.test(staged.pngSha256)
        || staged.pngSha256 !== recordedReceipt.pngSha256) {
        return retainedDecision(
          quarantinedResult,
          '复检后的 PNG 不能唯一证明原隔离图片；原隔离结果保持不变。'
        );
      }
      let businessEvidence = null;
      if (quarantineReasonRequiresProjectBlock(quarantinedResult.reasonCode)) {
        if (typeof context.submitter.recheckQuarantined !== 'function') {
          throw new TypeError('project integrity recheck requires the business submitter');
        }
        businessEvidence = await context.submitter.recheckQuarantined({
          fullFence: context.fullFence,
          assetKey: context.assetKey,
          claim,
          receipt: recordedReceipt,
          staged,
          quarantinedResult
        });
        if (!isRecord(businessEvidence) || businessEvidence.resolved !== true) {
          return retainedDecision(
            quarantinedResult,
            '项目正式状态冲突仍未被唯一证明解决。'
          );
        }
        assertFullFence(
          context.fullFence,
          normalizeRecoveryFenceV1(businessEvidence.fullFence)
        );
      }
      if (!context.integrityVerdictPort
        || typeof context.integrityVerdictPort.issue !== 'function') {
        throw new TypeError('trusted integrity verdict authority is unavailable');
      }
      const summary = {
        threadId: candidate.threadId,
        turnId: candidate.turnId,
        itemId: candidate.itemId,
        promptSha256: candidate.promptSha256,
        pngSha256: staged.pngSha256,
        sourceImageFingerprint: candidate.sourceImageFingerprint,
        referenceFingerprints: candidate.referenceFingerprints,
        businessEvidence: businessEvidence?.evidenceSummary ?? null,
        unique: true
      };
      const verdict = context.integrityVerdictPort.issue({
        action: 'recheck_quarantined_result',
        expectedBlockId: claim.integrityBlockId,
        evidenceFingerprint: evidenceFingerprint(summary),
        evidenceSummary: summary
      });
      await context.journal.resolveIntegrityBlock(context.claimFence, verdict);
      return recoverClaim(context, { attempt, quarantinedResult });
    } catch (error) {
      if (error?.integrityConflict === true) {
        if (REASON_CODES.has(error.reasonCode)
          && quarantineReasonRequiresProjectBlock(error.reasonCode)) {
          return projectEscalationDecision(context, quarantinedResult, {
            reasonCode: error.reasonCode,
            message: String(error.message).slice(0, 500),
            createdAt: nowIso(now)
          });
        }
        return retainedDecision(quarantinedResult);
      }
      if (classifyRecoveryError(error).category === 'local_environment_or_persistence') {
        return retainedDecision(quarantinedResult);
      }
      throw error;
    }
  };

  return Object.freeze({ recoverClaim, recheckClaim });
};

export const IMAGEGEN_RECOVERY_RETRY_DELAYS_MS = RETRY_DELAYS_MS;
