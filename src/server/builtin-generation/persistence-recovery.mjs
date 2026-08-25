import { safeSupervisorMessage, TERMINAL_PHASES } from './supervisor-policy.mjs';
import { updateBuiltinGenerationRun } from './supervisor-state.mjs';

const RETRY_DELAYS = Object.freeze([2_000, 5_000, 10_000, 20_000, 30_000, 60_000, 90_000, 90_000]);
const MAX_RECOVERY_MS = 5 * 60_000;
const MAX_ATTEMPTS = 8;

export const persistenceRecoveryDue = (run, now) => !run.persistenceRecovery.nextRetryAt
  || Date.parse(run.persistenceRecovery.nextRetryAt) <= now.getTime();

export function createPersistenceRecoveryController({
  readRun,
  writeRun,
  withProjectSerial,
  imagegenHandoffService,
  now
}) {
  const active = new Map();
  const delayFor = (attempt) => RETRY_DELAYS[Math.min(7, Math.max(0, attempt - 1))];

  const schedule = (projectId) => {
    if (active.has(projectId)) return;
    const operation = Promise.resolve().then(() => withProjectSerial(projectId, async () => {
      let run = await readRun(projectId);
      if (!run || TERMINAL_PHASES.has(run.phase) || run.desiredState === 'cancelled') return;
      const currentHandoff = await imagegenHandoffService.getStatus({ projectId });
      if (currentHandoff.reasonCode !== 'ACTIVE_STATE_UNOWNED') return;
      const startedAt = run.persistenceRecovery.startedAt ?? now().toISOString();
      const attempt = run.persistenceRecovery.attempt + 1;
      run = updateBuiltinGenerationRun(run, {
        phase: 'recovering-output',
        persistenceRecovery: {
          ...run.persistenceRecovery,
          state: 'recovering',
          attempt,
          startedAt,
          nextRetryAt: null,
          message: `正在自动恢复 ${Math.max(1, run.persistenceRecovery.detected)} 张已生成但未落库的图片，请勿取消或删除项目。`
        }
      }, now().toISOString());
      await writeRun(projectId, run);
      let result;
      try {
        const elapsed = now().getTime() - Date.parse(startedAt);
        result = await imagegenHandoffService.recoverCurrent({
          projectId,
          expireTransient: elapsed >= MAX_RECOVERY_MS || attempt >= MAX_ATTEMPTS
        });
      } catch (error) {
        const elapsed = now().getTime() - Date.parse(startedAt);
        if (elapsed < MAX_RECOVERY_MS && attempt < MAX_ATTEMPTS) {
          const nextRetryAt = new Date(now().getTime() + delayFor(attempt)).toISOString();
          run = updateBuiltinGenerationRun(run, {
            phase: 'recovering-output',
            persistenceRecovery: {
              ...run.persistenceRecovery,
              state: 'retry_wait',
              nextRetryAt,
              message: '图片落库证据仍在写入，系统会自动重试，无需手动继续任务。'
            }
          }, now().toISOString());
          await writeRun(projectId, run);
          return;
        }
        run = updateBuiltinGenerationRun(run, {
          phase: 'attention-required',
          lastError: safeSupervisorMessage(error, '未落库图片自动恢复被安全校验阻止'),
          persistenceRecovery: {
            ...run.persistenceRecovery,
            state: 'blocked',
            blocked: Math.max(1, run.persistenceRecovery.blocked),
            nextRetryAt: null,
            message: safeSupervisorMessage(error, '未落库图片与当前 claim 或正式输出冲突')
          }
        }, now().toISOString());
        await writeRun(projectId, run);
        return;
      }
      if (result.recoveryPending) {
        run = updateBuiltinGenerationRun(run, {
          persistenceRecovery: {
            ...run.persistenceRecovery,
            state: 'retry_wait',
            detected: result.detected ?? run.persistenceRecovery.detected,
            recovered: result.recovered ?? run.persistenceRecovery.recovered,
            nextRetryAt: new Date(now().getTime() + delayFor(attempt)).toISOString(),
            message: '图片已经生成，正在等待 Codex 会话证据写入后自动落库。'
          }
        }, now().toISOString());
      } else if (result.recoveryBlocked) {
        run = updateBuiltinGenerationRun(run, {
          phase: 'attention-required',
          lastError: result.message,
          persistenceRecovery: {
            ...run.persistenceRecovery,
            state: 'blocked',
            detected: result.detected,
            recovered: result.recovered,
            blocked: result.blocked,
            nextRetryAt: null,
            message: result.message
          }
        }, now().toISOString());
      } else {
        const recovered = result.completedDuringRecovery ?? 0;
        const retryQueued = result.retryQueuedDuringRecovery ?? 0;
        run = updateBuiltinGenerationRun(run, {
          phase: run.desiredState === 'running' ? 'recovering' : 'pausing',
          nextRetryAt: null,
          lastError: '',
          persistenceRecovery: {
            ...run.persistenceRecovery,
            state: retryQueued > 0 ? 'retry_queued' : 'recovered',
            detected: result.detectedDuringRecovery ?? recovered + retryQueued,
            recovered,
            retryQueued,
            blocked: 0,
            nextRetryAt: null,
            message: retryQueued > 0
              ? `已恢复 ${recovered} 张图片；另有 ${retryQueued} 张缺少可信证据，已自动放回队列重新生成。`
              : `已自动恢复 ${recovered} 张未落库图片，剩余队列正在继续。`
          }
        }, now().toISOString());
      }
      await writeRun(projectId, run);
    })).finally(() => {
      if (active.get(projectId) === operation) active.delete(projectId);
    });
    active.set(projectId, operation);
  };

  return Object.freeze({ schedule });
}
