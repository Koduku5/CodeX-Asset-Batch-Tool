import {
  ImagegenProductionCoordinatorError,
  normalizeExecution
} from './imagegen-production-coordinator-contracts.mjs';

export const createImagegenProductionExecutionController = ({
  executionRenewIntervalMs,
  onExecutionRenewed
}) => {
  if (!Number.isSafeInteger(executionRenewIntervalMs) || executionRenewIntervalMs < 1) {
    throw new TypeError('executionRenewIntervalMs must be a positive integer');
  }
  if (typeof onExecutionRenewed !== 'function') {
    throw new TypeError('onExecutionRenewed must be a function');
  }

  const executions = new Map();

  const withExecutionLeaseOperation = async (executionState, operation) => {
    const predecessor = executionState.leaseOperation;
    const flight = (async () => {
      await predecessor?.catch(() => {});
      return operation();
    })();
    executionState.leaseOperation = flight;
    try {
      return await flight;
    } finally {
      if (executionState.leaseOperation === flight) executionState.leaseOperation = null;
    }
  };

  const attemptPendingExecutionFinish = async (executionKey) => {
    const executionState = executions.get(executionKey);
    if (!executionState?.pendingFinish) return null;
    if (executionState.finishFlight) return executionState.finishFlight;
    const pending = executionState.pendingFinish;
    const flight = withExecutionLeaseOperation(executionState, async () => {
      if (typeof pending.port.finishExecution === 'function') {
        await pending.port.finishExecution({
          execution: executionState.execution,
          slot: pending.slot,
          result: pending.result
        });
      }
      executionState.activeSlots.delete(pending.slot);
      executionState.pendingFinish = null;
      if (executions.get(executionKey) === executionState) executions.delete(executionKey);
      return Object.freeze({ finished: true });
    });
    executionState.finishFlight = flight;
    try {
      return await flight;
    } catch (error) {
      error.protectedRecovery = true;
      error.executionId = executionState.execution.executionId;
      error.releasePhase = 'finalizing';
      throw error;
    } finally {
      if (executions.get(executionKey) === executionState
        && executionState.finishFlight === flight) {
        executionState.finishFlight = null;
      }
    }
  };

  const finishExecutionSlot = async ({ port, executionKey, slot, result }) => {
    const executionState = executions.get(executionKey);
    if (!executionState || !executionState.activeSlots.has(slot)) return null;
    if (executionState.activeSlots.size > 1) {
      executionState.activeSlots.delete(slot);
      return Object.freeze({ finished: false });
    }
    executionState.pendingFinish ??= Object.freeze({ port, slot, result });
    // Retain the final active slot until exact project lease release succeeds.
    // A transient failure remains visible and retryable on the next poll.
    return attemptPendingExecutionFinish(executionKey);
  };

  const renewExecutionLeaseIfDue = async (executionKey, executionState, nowMs) => {
    if (typeof executionState.port.renewExecution !== 'function'
      || executionState.nextLeaseRenewalAt === null
      || nowMs < executionState.nextLeaseRenewalAt
      || executionState.pendingFinish !== null) {
      return null;
    }
    try {
      return await withExecutionLeaseOperation(executionState, async () => {
        if (executions.get(executionKey) !== executionState
          || executionState.pendingFinish !== null) return null;
        const previous = executionState.execution;
        const renewed = normalizeExecution(
          await executionState.port.renewExecution({ execution: previous }),
          previous.lane
        );
        for (const field of [
          'lane', 'projectId', 'projectRoot', 'projectRootIdentity',
          'projectStateRoot', 'executionId', 'workerCount'
        ]) {
          if (renewed[field] !== previous[field]) {
            throw new ImagegenProductionCoordinatorError(
              'IMAGEGEN_EXECUTION_RENEWAL_IDENTITY_CONFLICT',
              `项目执行租约续租改变了不可变 execution 字段：${field}`
            );
          }
        }
        executionState.execution = renewed;
        executionState.nextLeaseRenewalAt = nowMs + executionRenewIntervalMs;
        onExecutionRenewed(executionKey, renewed);
        return Object.freeze({ renewed: true, executionId: renewed.executionId });
      });
    } catch (error) {
      error.protectedRecovery = true;
      error.executionId = executionState.execution.executionId;
      throw error;
    }
  };

  const register = ({ executionKey, port, execution, nowMs }) => {
    if (executions.has(executionKey)) return false;
    executions.set(executionKey, {
      port,
      execution,
      activeSlots: new Set(Array.from({ length: execution.workerCount }, (_, index) => index + 1)),
      pendingFinish: null,
      finishFlight: null,
      leaseOperation: null,
      nextLeaseRenewalAt: typeof port.renewExecution === 'function'
        ? nowMs + executionRenewIntervalMs
        : null
    });
    return true;
  };

  const reconcileFailedClaiming = ({ executionKey, ownedSlots, hasOwnedClaims }) => {
    const executionState = executions.get(executionKey);
    if (!executionState) return null;
    for (const activeSlot of [...executionState.activeSlots]) {
      if (!ownedSlots.has(activeSlot)) executionState.activeSlots.delete(activeSlot);
    }
    if (hasOwnedClaims) return null;
    const releaseSlot = executionState.activeSlots.values().next().value ?? 1;
    executionState.activeSlots.clear();
    executionState.activeSlots.add(releaseSlot);
    return releaseSlot;
  };

  const maintain = async (nowMs) => {
    for (const [executionKey, executionState] of executions) {
      if (executionState.pendingFinish !== null) {
        await attemptPendingExecutionFinish(executionKey);
      }
      const currentExecutionState = executions.get(executionKey);
      if (currentExecutionState) {
        await renewExecutionLeaseIfDue(executionKey, currentExecutionState, nowMs);
      }
    }
  };

  const snapshot = () => Object.freeze({
    executions: executions.size,
    pendingExecutionFinishes: [...executions.values()]
      .filter((executionState) => executionState.pendingFinish !== null).length
  });

  return Object.freeze({
    finishExecutionSlot,
    has: (executionKey) => executions.has(executionKey),
    hasActivity: () => executions.size > 0,
    maintain,
    reconcileFailedClaiming,
    register,
    snapshot
  });
};
