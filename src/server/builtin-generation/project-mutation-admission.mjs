import { CANCELLING_PHASES, TERMINAL_PHASES } from './supervisor-policy.mjs';

export const createProjectMutationAdmission = ({ withProjectSerial, projectIntegrityGate, readRun, reconcileLocked, fail }) => {
  const withDestructiveProjectAdmission = (projectId, operation, {
    activeCode,
    activeMessage,
    integrityMessage,
    quarantineMessage
  }) => {
    if (typeof operation !== 'function') throw new TypeError('Project mutation operation is required');
    return withProjectSerial(projectId, async () => {
      if (projectIntegrityGate !== null
        && await projectIntegrityGate.readProjectGate({ projectId })) {
        fail('PROJECT_INTEGRITY_BLOCKED', integrityMessage);
      }
      let run = await readRun(projectId);
      if (run?.projectIntegrityBlocked) {
        fail('PROJECT_INTEGRITY_BLOCKED', integrityMessage);
      }
      if (Number(run?.blockedCount ?? 0) > 0
        || (Array.isArray(run?.quarantinedResults) && run.quarantinedResults.length > 0)) {
        fail('QUARANTINED_RESULTS_UNRESOLVED', quarantineMessage);
      }
      // A deletion request must never race a cancelling run, but it also must
      // not be permanently blocked by a stale "cancelling" snapshot.  The
      // cancellation controller owns the exact claim inventory, so reconcile
      // it once while holding the same project serial lock before deciding
      // whether there is still anything to protect.
      if (run && !TERMINAL_PHASES.has(run.phase)
        && (run.desiredState === 'cancelled' || CANCELLING_PHASES.has(run.phase))) {
        await reconcileLocked(projectId, run);
        run = await readRun(projectId);
      }
      if (run?.projectIntegrityBlocked) {
        fail('PROJECT_INTEGRITY_BLOCKED', integrityMessage);
      }
      if (Number(run?.blockedCount ?? 0) > 0
        || (Array.isArray(run?.quarantinedResults) && run.quarantinedResults.length > 0)) {
        fail('QUARANTINED_RESULTS_UNRESOLVED', quarantineMessage);
      }
      if (run && !TERMINAL_PHASES.has(run.phase)) {
        fail(activeCode, activeMessage);
      }
      return operation();
    });
  };

  return { withDestructiveProjectAdmission };
};
