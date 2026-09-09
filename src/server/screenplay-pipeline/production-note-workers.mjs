import { ScreenplayPipelineError } from './contracts.mjs';
import { createMatchingFailureGate } from './matching-retries.mjs';

export const productionNoteOutcomeUnknown = (uncertainDispatch, cause = null) => {
  const error = new ScreenplayPipelineError(
    'PRODUCTION_NOTE_INVOCATION_OUTCOME_UNKNOWN',
    '制作说明 turn 的终态无法证明，已持久化阻塞，禁止重复派发',
    cause
  );
  error.outcomeUnknown = true;
  if (typeof uncertainDispatch?.threadId === 'string') {
    error.threadId = uncertainDispatch.threadId;
  }
  if (typeof uncertainDispatch?.turnId === 'string') {
    error.turnId = uncertainDispatch.turnId;
  }
  return error;
};

export const runProductionNoteWorkers = async ({ workerCount, workUnits, runUnit }) => {
  const gate = createMatchingFailureGate();
  for (const unit of workUnits) if (unit.retrying) gate.failed(unit.assetId);
  let cursor = 0;
  let fenceError = null;
  const failures = [];
  const workers = Array.from({ length: Math.min(workerCount, workUnits.length) }, async () => {
    while (fenceError === null) {
      const index = cursor;
      cursor += 1;
      if (index >= workUnits.length) return;
      let blockedByPeer = false;
      const enter = async key => {
        try { await gate.enter(key); }
        catch (error) {
          blockedByPeer = true;
          throw new ScreenplayPipelineError('PRODUCTION_NOTE_PEER_BLOCKED',
            '其他制作说明任务尚未解决，当前项保持排队', error);
        }
      };
      try {
        const key = workUnits[index].assetId;
        await enter(key);
        await runUnit(workUnits[index], index, { failed: () => gate.failed(key), assertCanStart: () => enter(key) });
        gate.recovered(key);
      } catch (error) {
        if (blockedByPeer) return;
        gate.stop(error);
        if (['SCREENPLAY_RUN_CANCELLED', 'SCREENPLAY_RUN_PAUSED', 'SCREENPLAY_RUN_FENCE_RETIRED']
          .includes(error?.code)) {
          fenceError = error;
          return;
        }
        failures.push({ assetId: workUnits[index].assetId, error });
        return;
      }
    }
  });
  await Promise.all(workers);
  if (fenceError !== null) throw fenceError;
  if (failures.length > 0) {
    const error = new ScreenplayPipelineError(
      'PRODUCTION_NOTES_PARTIALLY_FAILED',
      `${failures.length} 个资产的制作说明生成失败`
    );
    error.errors = failures.map(({ error: cause }) => cause);
    error.failures = failures.map(({ assetId, error: cause }) => ({
      assetId,
      code: cause?.code ?? null,
      message: cause?.message ?? String(cause)
    }));
    throw error;
  }
};
