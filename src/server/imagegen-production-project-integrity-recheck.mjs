import { recoveryFenceV1Equals } from './imagegen-recovery/contracts.mjs';

const matchesProjectBlock = (entry, normalized) => entry !== null
  && recoveryFenceV1Equals(entry.fullFence, normalized.fence)
  && entry.reasonCode === normalized.fixedReason
  && entry.quarantinedResultSha256 === normalized.fingerprint;

export const createProjectIntegrityRecheck = ({
  normalizeProjectBlock,
  normalizeProjectId,
  exclusively,
  readStore,
  assertNoUpgradePendingWhileLocked,
  localFailStops
}) => ({
  projectId: inputProjectId,
  fullFence: rawFence,
  quarantinedResult
} = {}, operation) => {
  const normalized = normalizeProjectBlock({
    fullFence: rawFence,
    reasonCode: quarantinedResult?.reasonCode,
    quarantinedResult
  });
  const id = normalizeProjectId(inputProjectId);
  if (normalized.id !== id || typeof operation !== 'function') {
    throw new TypeError('project integrity recheck dependencies crossed project scope');
  }
  return exclusively(async () => {
    await assertNoUpgradePendingWhileLocked(id);
    const store = await readStore();
    const blocked = store.projects[id] ?? null;
    if (!matchesProjectBlock(blocked, normalized)) {
      const error = new Error(
        'project integrity recheck does not match the exact durable blocker'
      );
      error.code = 'PROJECT_INTEGRITY_GATE_RECHECK_MISMATCH';
      throw error;
    }
    // Keep both the durable blocker and local fail-stop active for the whole
    // special publication. Only a verified clear may reopen admission.
    localFailStops.add(id);
    return operation(blocked);
  });
};

/**
 * Build the exact recheck decision transaction. The supplied `exclusively`
 * operation owns the cross-process project-gate lock for read, replacement,
 * scheduler settlement, and admission closure.
 */
export const createProjectIntegrityRecheckDecision = ({
  normalizeProjectBlock,
  normalizeProjectId,
  exclusively,
  readStore,
  writeStore,
  storeVersion,
  blockedAt,
  closeProjectAdmissionWhileLocked,
  localFailStops,
  readUpgradeStore,
  beginUpgradeWhileLocked,
  completeUpgradeWhileLocked
}) => ({
  projectId: inputProjectId,
  fullFence: rawFence,
  quarantinedResult,
  decideBlock,
  afterBlock = async () => undefined
} = {}, operation) => {
  const previous = normalizeProjectBlock({
    fullFence: rawFence,
    reasonCode: quarantinedResult?.reasonCode,
    quarantinedResult
  });
  const id = normalizeProjectId(inputProjectId);
  if (previous.id !== id || typeof operation !== 'function'
    || typeof decideBlock !== 'function' || typeof afterBlock !== 'function') {
    throw new TypeError('project integrity recheck decision dependencies crossed project scope');
  }
  return exclusively(async () => {
    const pendingUpgrades = await readUpgradeStore();
    if (pendingUpgrades.projects[id] !== undefined) {
      const error = new Error('project integrity blocker upgrade requires reconciliation');
      error.code = 'PROJECT_INTEGRITY_GATE_UPGRADE_PENDING';
      throw error;
    }
    const store = await readStore();
    const durablePrevious = store.projects[id] ?? null;
    if (!matchesProjectBlock(durablePrevious, previous)) {
      const error = new Error(
        'project integrity recheck decision does not match the exact durable blocker'
      );
      error.code = 'PROJECT_INTEGRITY_GATE_RECHECK_MISMATCH';
      throw error;
    }
    localFailStops.add(id);
    try {
      return await operation(durablePrevious);
    } catch (publicationError) {
      const blocker = await decideBlock(publicationError);
      if (blocker === null) throw publicationError;
      const replacement = normalizeProjectBlock(blocker);
      if (replacement.id !== id) {
        throw new TypeError('project integrity recheck decision crossed project scope');
      }
      try {
        await beginUpgradeWhileLocked({ previous, replacement });
        const latest = await readStore();
        if (!matchesProjectBlock(latest.projects[id] ?? null, previous)) {
          const error = new Error('project integrity blocker changed during exact recheck');
          error.code = 'PROJECT_INTEGRITY_GATE_RECHECK_MISMATCH';
          throw error;
        }
        await writeStore({
          version: storeVersion,
          projects: {
            ...latest.projects,
            [id]: {
              fullFence: replacement.fence,
              reasonCode: replacement.fixedReason,
              quarantinedResultSha256: replacement.fingerprint,
              blockedAt: blockedAt()
            }
          }
        });
      } catch (persistenceError) {
        const error = new Error(
          'replacement project integrity blocker could not be durably persisted',
          { cause: persistenceError }
        );
        error.code = 'PROJECT_INTEGRITY_GATE_PERSISTENCE_FAILED';
        error.reasonCode = replacement.fixedReason;
        error.publicationError = publicationError;
        error.blocker = blocker;
        throw error;
      }
      let admissionError = null;
      try {
        await closeProjectAdmissionWhileLocked(replacement);
      } catch (error) {
        admissionError = error;
      }
      let settlementError = null;
      try {
        await afterBlock({
          publicationError,
          blocker,
          previousBlocker: durablePrevious
        });
      } catch (error) {
        settlementError = error;
      }
      if (settlementError === null && admissionError === null) {
        await completeUpgradeWhileLocked({ previous, replacement });
      }
      if (publicationError && typeof publicationError === 'object') {
        publicationError.projectIntegrityBlockPersisted = true;
        publicationError.projectIntegrityBlocker = blocker;
      }
      if (settlementError !== null) {
        settlementError.projectIntegrityBlockPersisted = true;
        settlementError.projectIntegrityBlocker = blocker;
        settlementError.publicationError = publicationError;
        throw settlementError;
      }
      if (admissionError !== null) {
        admissionError.projectIntegrityBlocker = blocker;
        admissionError.publicationError = publicationError;
        throw admissionError;
      }
      throw publicationError;
    }
  });
};
