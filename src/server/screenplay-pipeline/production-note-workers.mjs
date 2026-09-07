import { ScreenplayPipelineError } from './contracts.mjs';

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
  let cursor = 0;
  let fenceError = null;
  const failures = [];
  const workers = Array.from({ length: Math.min(workerCount, workUnits.length) }, async () => {
    while (fenceError === null) {
      const index = cursor;
      cursor += 1;
      if (index >= workUnits.length) return;
      try {
        await runUnit(workUnits[index], index);
      } catch (error) {
        if (['SCREENPLAY_RUN_CANCELLED', 'SCREENPLAY_RUN_PAUSED', 'SCREENPLAY_RUN_FENCE_RETIRED']
          .includes(error?.code)) {
          fenceError = error;
          return;
        }
        failures.push({ assetId: workUnits[index].assetId, error });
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
