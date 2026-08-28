import {
  imagegenRecoveryExpired,
  nextImagegenRecoveryDelay
} from '../../../engine/scripts/lib/imagegen-persistence-recovery.mjs';
import {
  recoverPooledImageRevisionBatch
} from '../../../engine/scripts/lib/image-revision/pooled-recovery.mjs';

export const createRevisionSupervisorRecovery = ({
  runSnapshot,
  resolveRoot,
  now,
  iso,
  productionCoordinatorEnabled
}) => {
  const recoveryActive = new Map();
  const scheduleRecovery = (projectId, batchId) => {
    const key = `${projectId}\0${batchId}`;
    if (recoveryActive.has(key)) return;
    const operation = Promise.resolve().then(async () => {
      let attempt = 0;
      let startedAt = null;
      await runSnapshot(projectId, ({ store }) => {
        const record = store.batches[batchId];
        if (!record || record.recovery.state === 'blocked') return;
        startedAt = record.recovery.startedAt ?? iso(now());
        attempt = record.recovery.attempt + 1;
        record.recovery = {
          ...record.recovery,
          state: 'recovering',
          attempt,
          startedAt,
          nextRetryAt: null,
          message: '正在自动恢复已生成但未落库的图库图片。'
        };
      });
      if (!startedAt || attempt < 1) return;
      const projectRoot = await resolveRoot(projectId);
      const expired = imagegenRecoveryExpired({ startedAt, attempt, now: now() });
      let result;
      try {
        result = await recoverPooledImageRevisionBatch({
          root: projectRoot,
          batchId,
          expireTransient: expired
        });
      } catch (error) {
        await runSnapshot(projectId, ({ store }) => {
          const record = store.batches[batchId];
          if (!record) return;
          record.recovery = {
            ...record.recovery,
            state: 'blocked',
            blocked: Math.max(1, record.recovery.blocked),
            nextRetryAt: null,
            message: String(error?.message || error).replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(0, 500)
          };
        });
        return;
      }
      let nextDelay = null;
      await runSnapshot(projectId, ({ store }) => {
        const record = store.batches[batchId];
        if (!record) return;
        const detected = Math.max(record.recovery.detected, result.detected ?? 0);
        const recovered = record.recovery.recovered + (result.completed?.length ?? 0);
        const retryQueued = record.recovery.retryQueued + (result.revoked?.length ?? 0);
        if (result.pending?.length) {
          nextDelay = nextImagegenRecoveryDelay(attempt);
          record.recovery = {
            ...record.recovery,
            state: 'retry_wait',
            detected,
            recovered,
            retryQueued,
            nextRetryAt: new Date(now().getTime() + nextDelay).toISOString(),
            message: '图库图片已经生成，正在等待 Codex Prompt 证据刷盘后自动落库。'
          };
        } else {
          record.recovery = {
            ...record.recovery,
            state: retryQueued > 0 ? 'retry_queued' : 'recovered',
            detected,
            recovered,
            retryQueued,
            nextRetryAt: null,
            message: retryQueued > 0
              ? `已恢复 ${recovered} 张；${retryQueued} 张缺少可信证据，已重新入队。`
              : `已自动恢复 ${recovered} 张图库图片。`
          };
        }
      });
      if (nextDelay !== null) {
        const timer = setTimeout(() => scheduleRecovery(projectId, batchId), nextDelay);
        timer.unref?.();
      }
    }).finally(() => {
      if (recoveryActive.get(key) === operation) recoveryActive.delete(key);
    });
    recoveryActive.set(key, operation);
  };
  const triggerRecoveries = (snapshot) => {
    // In production sidecar mode every recovery decision must be fenced by the
    // shared RecoveryPort.  The legacy batch recovery below proves only the
    // historical nonce and therefore must never race or bypass ClaimFenceV1.
    if (productionCoordinatorEnabled) return;
    const nowMs = now().getTime();
    for (const status of snapshot.statuses) {
      if (status.reason !== 'worker_recovery_required'
        || status.recovery.state === 'blocked'
        || (status.recovery.nextRetryAt && Date.parse(status.recovery.nextRetryAt) > nowMs)) continue;
      scheduleRecovery(snapshot.projectId, status.batchId);
    }
  };

  return Object.freeze({ triggerRecoveries });
};
