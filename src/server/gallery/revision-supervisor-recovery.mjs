import { normalizeClaimFenceV1 } from '../../../engine/scripts/lib/imagegen-claim-contract.mjs';
import {
  GALLERY_LANES,
  GALLERY_RECOVERY_OUTCOMES
} from '../../shared/gallery-batch-contract.mjs';

const BATCH_ID = /^rev-batch-[a-f0-9]{32}$/u;
const IMAGE_ID = /^img-[a-f0-9]{64}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const RECOVERY_OUTCOME_SET = new Set(GALLERY_RECOVERY_OUTCOMES);
const GALLERY_LANE_SET = new Set(GALLERY_LANES);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const safeText = (value, label, maximum = 500) => {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum
    || value.includes('\0')) throw new TypeError(`${label} is invalid`);
  return value.trim();
};
const optionalMessage = (value) => value === undefined || value === null || value === ''
  ? ''
  : safeText(value, 'Gallery recovery message');
const sha256 = (value, label) => {
  if (typeof value !== 'string' || !SHA256.test(value)) {
    throw new TypeError(`${label} is invalid`);
  }
  return value;
};
const positiveSize = (value, label) => {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${label} is invalid`);
  return value;
};
const nullableTimestamp = (value, label) => {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw new TypeError(`${label} is invalid`);
  }
  return value;
};

const normalizeFingerprint = (value, label) => {
  if (!isObject(value)) throw new TypeError(`${label} is invalid`);
  return Object.freeze({
    sha256: sha256(value.sha256, `${label}.sha256`),
    size: positiveSize(value.size, `${label}.size`)
  });
};

const normalizeRecoveredOutput = (value) => {
  if (!isObject(value)) throw new TypeError('recovered Gallery output is required');
  const referenceFingerprints = value.referenceFingerprints ?? [];
  if (!Array.isArray(referenceFingerprints) || referenceFingerprints.length > 16) {
    throw new TypeError('recovered Gallery reference fingerprints are invalid');
  }
  if (!isObject(value.promptEvidence)) {
    throw new TypeError('recovered Gallery Prompt evidence is required');
  }
  const expectedPromptSha256 = sha256(
    value.promptEvidence.expectedPromptSha256,
    'promptEvidence.expectedPromptSha256'
  );
  const observedPromptSha256 = sha256(
    value.promptEvidence.observedPromptSha256,
    'promptEvidence.observedPromptSha256'
  );
  if (expectedPromptSha256 !== observedPromptSha256) {
    throw new TypeError('recovered Gallery Prompt evidence does not match the claim');
  }
  return Object.freeze({
    savedPath: safeText(value.savedPath, 'recovered Gallery savedPath', 32_767),
    output: normalizeFingerprint(value.output, 'recovered Gallery output fingerprint'),
    source: normalizeFingerprint(value.source, 'recovered Gallery source fingerprint'),
    referenceFingerprints: Object.freeze(referenceFingerprints.map((entry, index) => (
      normalizeFingerprint(entry, `referenceFingerprints[${index}]`)
    ))),
    promptEvidence: Object.freeze({
      expectedPromptSha256,
      observedPromptSha256,
      evidenceSha256: sha256(value.promptEvidence.evidenceSha256, 'promptEvidence.evidenceSha256')
    })
  });
};

export const normalizeGalleryRecoveryOutcome = (value) => {
  if (!isObject(value) || !RECOVERY_OUTCOME_SET.has(value.outcome)) {
    throw new TypeError('Gallery RecoveryPort outcome is invalid');
  }
  const claimFence = normalizeClaimFenceV1(value.claimFence);
  if (!GALLERY_LANE_SET.has(claimFence.lane)) {
    throw new TypeError('Gallery RecoveryPort outcome crossed the Gallery lane scope');
  }
  const projectRootIdentity = safeText(
    value.projectRootIdentity,
    'Gallery recovery projectRootIdentity',
    512
  );
  if (value.projectId !== claimFence.projectId
    || value.lane !== claimFence.lane
    || value.executionId !== claimFence.executionId
    || value.slot !== claimFence.slot
    || value.claimId !== claimFence.claimId
    || value.nonce !== claimFence.nonce
    || value.fenceEpoch !== claimFence.fenceEpoch
    || value.runtimeGeneration !== claimFence.runtimeGeneration) {
    throw new TypeError('Gallery RecoveryPort outcome does not match its exact claim fence');
  }
  if (typeof value.batchId !== 'string' || !BATCH_ID.test(value.batchId)
    || typeof value.imageId !== 'string' || !IMAGE_ID.test(value.imageId)) {
    throw new TypeError('Gallery RecoveryPort batch/image identity is invalid');
  }
  const nextRetryAt = nullableTimestamp(value.nextRetryAt, 'Gallery recovery nextRetryAt');
  if ((value.outcome === 'retry_wait') !== (nextRetryAt !== null)) {
    throw new TypeError('retry_wait must be the only Gallery recovery outcome with nextRetryAt');
  }
  const recoveredOutput = value.outcome === 'recovered'
    ? normalizeRecoveredOutput(value.recoveredOutput)
    : null;
  if (value.outcome !== 'recovered' && value.recoveredOutput !== undefined
    && value.recoveredOutput !== null) {
    throw new TypeError('blocked Gallery recovery outcomes cannot carry a formal output');
  }
  return Object.freeze({
    outcome: value.outcome,
    projectRootIdentity,
    projectId: claimFence.projectId,
    lane: claimFence.lane,
    executionId: claimFence.executionId,
    slot: claimFence.slot,
    claimId: claimFence.claimId,
    nonce: claimFence.nonce,
    fenceEpoch: claimFence.fenceEpoch,
    runtimeGeneration: claimFence.runtimeGeneration,
    claimFence,
    batchId: value.batchId,
    imageId: value.imageId,
    nextRetryAt,
    message: optionalMessage(value.message),
    recoveredOutput
  });
};

export const createGalleryRecoveryPortAdapter = ({
  submitRecoveredOutput,
  recordRecoveryOutcome = async () => undefined
} = {}) => {
  if (typeof submitRecoveredOutput !== 'function'
    || typeof recordRecoveryOutcome !== 'function') {
    throw new TypeError('Gallery RecoveryPort adapter dependencies must be functions');
  }

  const consume = async (rawOutcome) => {
    const outcome = normalizeGalleryRecoveryOutcome(rawOutcome);
    let submission = null;
    if (outcome.outcome === 'recovered') {
      // The injected Gallery submitter is the only owner of the atomic
      // blob + immutable receipt + version chain + current pointer commit.
      // It must re-read and compare the exact fence and project-root identity
      // inside that same transaction. This adapter never re-runs ImageGen.
      submission = await submitRecoveredOutput(outcome);
      if (!isObject(submission)
        || submission.imageId !== outcome.imageId
        || typeof submission.committed !== 'boolean') {
        throw new TypeError('Gallery recovered-output submitter returned an invalid receipt');
      }
    }
    await recordRecoveryOutcome(Object.freeze({ outcome, submission }));
    return Object.freeze({ outcome, submission });
  };

  return Object.freeze({ consume });
};

const recoveryStateForOutcome = (outcome) => outcome === 'no_trusted_image'
  ? 'no_trusted_image'
  : outcome;

export const createRevisionSupervisorRecovery = ({
  runSnapshot,
  recoveryPort = null,
  recoveryAdapter = null
} = {}) => {
  if (typeof runSnapshot !== 'function') {
    throw new TypeError('runSnapshot must be a function');
  }
  if ((recoveryPort === null) !== (recoveryAdapter === null)) {
    throw new TypeError('RecoveryPort and Gallery recovery adapter must be installed together');
  }
  if (recoveryPort !== null
    && (typeof recoveryPort.reconcileGallerySnapshot !== 'function'
      || typeof recoveryAdapter.consume !== 'function')) {
    throw new TypeError('RecoveryPort Gallery reconciliation contract is invalid');
  }

  const active = new Map();
  const recordOutcome = async (rawOutcome) => {
    const outcome = normalizeGalleryRecoveryOutcome(rawOutcome);
    return runSnapshot(outcome.projectId, ({ store }) => {
      const record = store.batches[outcome.batchId];
      if (!record) return;
      const recovered = outcome.outcome === 'recovered'
        ? record.recovery.recovered + 1
        : record.recovery.recovered;
      const blocked = ['integrity_blocked', 'project_integrity_blocked', 'no_trusted_image']
        .includes(outcome.outcome)
        ? record.recovery.blocked + 1
        : record.recovery.blocked;
      record.recovery = {
        ...record.recovery,
        state: recoveryStateForOutcome(outcome.outcome),
        detected: Math.max(record.recovery.detected, recovered + blocked),
        recovered,
        blocked,
        nextRetryAt: outcome.nextRetryAt,
        message: outcome.message
      };
    });
  };

  const triggerRecoveries = (snapshot) => {
    if (recoveryPort === null) return;
    const projectId = snapshot?.projectId;
    if (typeof projectId !== 'string' || active.has(projectId)) return;
    const operation = Promise.resolve(recoveryPort.reconcileGallerySnapshot({
      projectId,
      batches: snapshot.statuses,
      consume: async (outcome) => {
        const consumed = await recoveryAdapter.consume(outcome);
        await recordOutcome(consumed.outcome);
        return consumed;
      }
    })).finally(() => {
      if (active.get(projectId) === operation) active.delete(projectId);
    });
    active.set(projectId, operation);
    void operation.catch(() => undefined);
  };

  return Object.freeze({ triggerRecoveries, recordOutcome });
};
