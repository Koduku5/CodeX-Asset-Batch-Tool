import { safeSupervisorMessage, TERMINAL_PHASES } from './supervisor-policy.mjs';
import { updateBuiltinGenerationRun } from './supervisor-state.mjs';
import {
  IMAGEGEN_RECOVERY_RETRY_DELAYS_MS
} from '../imagegen-recovery/persistence-recovery-kernel.mjs';
import { normalizeRecoveryPortDecision } from '../imagegen-recovery/contracts.mjs';
import { classifyRecoveryError } from '../imagegen-recovery/error-classification.mjs';

export const persistenceRecoveryDue = (run, now) => !run.persistenceRecovery.nextRetryAt
  || Date.parse(run.persistenceRecovery.nextRetryAt) <= now.getTime();

const delayFor = (attempt) => IMAGEGEN_RECOVERY_RETRY_DELAYS_MS[
  Math.min(
    Number.isSafeInteger(attempt) && attempt > 0 ? attempt - 1 : 0,
    IMAGEGEN_RECOVERY_RETRY_DELAYS_MS.length - 1
  )
];

/**
 * Compatibility only for the pre-RecoveryPort supervisor composition.
 * It deliberately disables the legacy expiry/requeue path. New production
 * composition must inject the shared RecoveryPort directly.
 */
export const createLegacyHandoffRecoveryPort = ({ imagegenHandoffService, now }) => {
  if (!imagegenHandoffService
    || typeof imagegenHandoffService.getStatus !== 'function'
    || typeof imagegenHandoffService.recoverCurrent !== 'function'
    || typeof now !== 'function') {
    throw new TypeError('legacy handoff recovery dependencies are incomplete');
  }
  return Object.freeze({
    async recoverProject({ projectId, attempt }) {
      const status = await imagegenHandoffService.getStatus({ projectId });
      if (status.reasonCode !== 'ACTIVE_STATE_UNOWNED') {
        return normalizeRecoveryPortDecision({
          state: 'recovered',
          detected: 0,
          recovered: 0,
          retryQueued: 0,
          blocked: 0,
          nextRetryAt: null,
          message: '当前项目没有需要恢复的未托管 ImageGen claim。',
          quarantinedResults: [],
          blockedCount: 0,
          projectIntegrityBlocked: false
        });
      }
      const result = await imagegenHandoffService.recoverCurrent({
        projectId,
        // The old service requeues when this is true. RecoveryPort never does.
        expireTransient: false
      });
      if ((result.retryQueuedDuringRecovery ?? 0) !== 0) {
        const error = new Error('legacy recovery attempted to requeue without a confirmed discard');
        error.code = 'RECOVERY_AUTO_REQUEUE_FORBIDDEN';
        throw error;
      }
      if (result.recoveryPending || result.recoveryBlocked) {
        return normalizeRecoveryPortDecision({
          state: 'retry_wait',
          detected: result.detected ?? 1,
          recovered: result.recovered ?? 0,
          retryQueued: 0,
          blocked: 0,
          nextRetryAt: new Date(now().getTime() + delayFor(attempt)).toISOString(),
          message: result.message
            ?? '旧恢复入口尚未提供固定 quarantine 证据；保留原 claim 并等待共享 RecoveryPort 接管。',
          quarantinedResults: [],
          blockedCount: 0,
          projectIntegrityBlocked: false
        });
      }
      const recovered = result.completedDuringRecovery ?? 0;
      return normalizeRecoveryPortDecision({
        state: 'recovered',
        detected: result.detectedDuringRecovery ?? recovered,
        recovered,
        retryQueued: 0,
        blocked: 0,
        nextRetryAt: null,
        message: `已幂等恢复 ${recovered} 张原图片；未创建新 ImageGen 调用。`,
        quarantinedResults: [],
        blockedCount: 0,
        projectIntegrityBlocked: false
      });
    }
  });
};

export function createPersistenceRecoveryController({
  readRun,
  commitObservedRun,
  withProjectSerial,
  recoveryPort = null,
  imagegenHandoffService = null,
  now
}) {
  if (typeof readRun !== 'function' || typeof commitObservedRun !== 'function'
    || typeof withProjectSerial !== 'function' || typeof now !== 'function') {
    throw new TypeError('persistence recovery controller dependencies are incomplete');
  }
  const port = recoveryPort ?? createLegacyHandoffRecoveryPort({
    imagegenHandoffService,
    now
  });
  if (typeof port.recoverProject !== 'function') {
    throw new TypeError('recoveryPort must expose recoverProject');
  }
  const active = new Map();
  const publicRecoveryPhase = (run) => run.desiredState === 'paused'
    ? 'pausing'
    : 'recovering-output';
  const commitRecoveryRun = async (projectId, observedRun, mutate) => {
    const result = await commitObservedRun(projectId, observedRun, mutate);
    return result.committed ? result.run : null;
  };

  const schedule = (projectId) => {
    if (active.has(projectId)) return;
    const operation = Promise.resolve().then(() => withProjectSerial(projectId, async () => {
      let run = await readRun(projectId);
      if (!run || TERMINAL_PHASES.has(run.phase) || run.desiredState === 'cancelled'
        || run.persistenceRecovery.state === 'blocked') return;
      const startedAt = run.persistenceRecovery.startedAt ?? now().toISOString();
      const attempt = run.persistenceRecovery.attempt + 1;
      const observedRun = run;
      const recoveringRun = updateBuiltinGenerationRun(run, {
        phase: publicRecoveryPhase(run),
        persistenceRecovery: {
          ...run.persistenceRecovery,
          state: 'recovering',
          attempt,
          startedAt,
          nextRetryAt: null,
          message: `正在通过共享 RecoveryPort 复检 ${Math.max(
            1,
            run.persistenceRecovery.detected
          )} 张原图片。`
        }
      }, now().toISOString());
      run = await commitRecoveryRun(projectId, observedRun, () => recoveringRun);
      if (run === null) return;
      let result;
      try {
        result = normalizeRecoveryPortDecision(await port.recoverProject({
          projectId,
          attempt
        }));
      } catch (error) {
        const classification = classifyRecoveryError(error);
        const retryable = classification.category === 'local_environment_or_persistence'
          || classification.category === 'turn_start_uncertain';
        const nextRetryAt = retryable
          ? new Date(now().getTime() + delayFor(attempt)).toISOString()
          : null;
        const failedRun = updateBuiltinGenerationRun(run, {
          phase: retryable ? publicRecoveryPhase(run) : 'attention-required',
          ...(retryable ? {} : {
            lastError: safeSupervisorMessage(
              error,
              '共享 RecoveryPort 返回无法安全重试的错误，原 claim 已保留并等待处理。'
            )
          }),
          persistenceRecovery: {
            ...run.persistenceRecovery,
            state: retryable ? 'retry_wait' : 'blocked',
            nextRetryAt,
            message: safeSupervisorMessage(
              error,
              retryable
                ? '共享 RecoveryPort 的本地环境暂时不可用；原图片与 claim 保持不变。'
                : '共享 RecoveryPort 返回无法安全重试的错误，原 claim 已保留并等待处理。'
            )
          }
        }, now().toISOString());
        await commitRecoveryRun(projectId, run, () => failedRun);
        return;
      }

      const recoveredRun = run;
      if (result.state === 'retry_wait') {
        run = updateBuiltinGenerationRun(run, {
          phase: publicRecoveryPhase(run),
          quarantinedResults: result.quarantinedResults,
          blockedCount: result.blockedCount,
          projectIntegrityBlocked: result.projectIntegrityBlocked,
          persistenceRecovery: {
            ...run.persistenceRecovery,
            state: 'retry_wait',
            detected: result.detected,
            recovered: result.recovered,
            retryQueued: 0,
            blocked: result.blocked,
            nextRetryAt: result.nextRetryAt
              ?? new Date(now().getTime() + delayFor(attempt)).toISOString(),
            message: result.message
          }
        }, now().toISOString());
      } else if (result.state === 'integrity_blocked'
        || result.state === 'project_integrity_blocked') {
        run = updateBuiltinGenerationRun(run, {
          phase: 'completed_with_blocked',
          lastError: result.message,
          quarantinedResults: result.quarantinedResults,
          blockedCount: result.blockedCount,
          projectIntegrityBlocked: result.projectIntegrityBlocked,
          persistenceRecovery: {
            ...run.persistenceRecovery,
            state: 'blocked',
            detected: result.detected,
            recovered: result.recovered,
            retryQueued: 0,
            blocked: result.blocked,
            nextRetryAt: null,
            message: result.message
          }
        }, now().toISOString());
      } else if (result.state === 'no_trusted_image') {
        run = updateBuiltinGenerationRun(run, {
          phase: 'attention-required',
          lastError: result.message,
          persistenceRecovery: {
            ...run.persistenceRecovery,
            state: 'blocked',
            detected: result.detected,
            recovered: result.recovered,
            retryQueued: 0,
            blocked: result.blocked,
            nextRetryAt: null,
            message: result.message
          }
        }, now().toISOString());
      } else {
        run = updateBuiltinGenerationRun(run, {
          phase: run.desiredState === 'running' ? 'recovering' : 'pausing',
          nextRetryAt: null,
          lastError: '',
          quarantinedResults: result.quarantinedResults,
          blockedCount: result.blockedCount,
          projectIntegrityBlocked: result.projectIntegrityBlocked,
          persistenceRecovery: {
            ...run.persistenceRecovery,
            state: 'recovered',
            detected: result.detected,
            recovered: result.recovered,
            retryQueued: 0,
            blocked: 0,
            nextRetryAt: null,
            message: result.message
          }
        }, now().toISOString());
      }
      await commitRecoveryRun(projectId, recoveredRun, () => run);
    })).finally(() => {
      if (active.get(projectId) === operation) active.delete(projectId);
    });
    active.set(projectId, operation);
  };

  return Object.freeze({ schedule });
}
