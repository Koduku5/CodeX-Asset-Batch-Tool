import { recoveryFenceV1Equals } from './imagegen-recovery/contracts.mjs';

/** Resume the durable gate -> scheduler -> lane upgrade outbox under one gate lock. */
export const createPendingRecheckUpgradeReconciler = ({
  normalizeProjectId,
  exclusively,
  upgradeStore,
  localFailStops,
  readStore,
  writeStore,
  storeVersion,
  blockedAt,
  closeProjectAdmissionWhileLocked
}) => ({ projectId: inputProjectId } = {}, operation) => {
  const id = normalizeProjectId(inputProjectId);
  if (typeof operation !== 'function') {
    throw new TypeError('project integrity upgrade reconciliation requires an operation');
  }
  return exclusively(async () => {
    const upgrades = await upgradeStore.read();
    const pending = upgrades.projects[id] ?? null;
    if (pending === null) return null;
    localFailStops.add(id);
    const store = await readStore();
    const durable = store.projects[id] ?? null;
    const replacementMatches = durable !== null
      && recoveryFenceV1Equals(durable.fullFence, pending.replacement.fence)
      && durable.reasonCode === pending.replacement.fixedReason
      && durable.quarantinedResultSha256 === pending.replacement.fingerprint;
    const previousMatches = durable !== null
      && recoveryFenceV1Equals(durable.fullFence, pending.previous.fence)
      && durable.reasonCode === pending.previous.fixedReason
      && durable.quarantinedResultSha256 === pending.previous.fingerprint;
    if (!replacementMatches) {
      if (!previousMatches) {
        const error = new Error('project integrity upgrade durable gate conflicts with its saga');
        error.code = 'PROJECT_INTEGRITY_GATE_UPGRADE_CONFLICT';
        throw error;
      }
      await writeStore({
        version: storeVersion,
        projects: {
          ...store.projects,
          [id]: {
            fullFence: pending.replacement.fence,
            reasonCode: pending.replacement.fixedReason,
            quarantinedResultSha256: pending.replacement.fingerprint,
            blockedAt: blockedAt()
          }
        }
      });
    }
    await closeProjectAdmissionWhileLocked(pending.replacement);
    const result = await operation(Object.freeze({
      previousBlocker: Object.freeze({
        fullFence: pending.previous.fence,
        reasonCode: pending.previous.fixedReason,
        quarantinedResult: pending.previous.quarantinedResult
      }),
      replacementBlocker: Object.freeze({
        fullFence: pending.replacement.fence,
        reasonCode: pending.replacement.fixedReason,
        quarantinedResult: pending.replacement.quarantinedResult
      })
    }));
    await upgradeStore.completeWhileLocked(pending);
    return result;
  });
};
