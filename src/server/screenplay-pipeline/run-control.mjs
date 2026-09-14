import { randomUUID } from 'node:crypto';
import { fail } from './contracts.mjs';
import { jsonSha256 } from './episode-candidate-schema.mjs';
import { episodeOperationIdIsValid } from './episode-extraction-contracts.mjs';
import { sameJson } from './first-merge-contracts.mjs';
import {
  completionIsValid,
  initialState,
  interruptionIsValid,
  mergeCancelInterruptions,
  publicCallFrom,
  readState,
  withControlLock,
  writeState
} from './run-control-state.mjs';
import {
  assertActiveAdmission,
  publicScreenplayRun,
  releaseScreenplayCallLease
} from './run-control-admission.mjs';

export {
  admitScreenplayCall,
  assertScreenplayCallActive,
  publicScreenplayRun,
  recordScreenplayCallIdentity,
  settleScreenplayCallIdentity,
  recoverDeadScreenplayCalls,
  settleScreenplayCall,
  withScreenplayCallCommit,
  withScreenplayCallSettlement,
  withScreenplayNewWork
} from './run-control-admission.mjs';

const controlResultFrom = (state, operation) => Object.freeze({
  runId: state.runId,
  sourceFingerprint: state.sourceFingerprint,
  planFingerprint: state.planFingerprint,
  lifecycle: operation.result.lifecycle,
  completion: structuredClone(operation.result.completion ?? null),
  runFence: structuredClone(operation.result.runFence),
  revision: operation.revision,
  activeCalls: structuredClone(operation.result.activeCalls)
});

export const ensureScreenplayRun = async (projectRoot, document, blocks) => withControlLock(
  projectRoot,
  async () => {
    const existing = await readState(projectRoot, document, blocks);
    if (existing !== null) return existing;
    return writeState(projectRoot, initialState(document, blocks), document, blocks);
  }
);

export const readScreenplayRun = async (projectRoot, document, blocks) => {
  const state = await readState(projectRoot, document, blocks);
  if (state === null) fail('SCREENPLAY_RUN_STATE_INVALID', '冻结计划缺少持久 run authority');
  return state;
};

const applyControlTransition = (
  projectRoot, document, blocks, { operationId, action, transition }
) => withControlLock(projectRoot, async () => {
  if (!episodeOperationIdIsValid(operationId)) fail('INVALID_OPERATION_ID', 'operationId 格式无效');
  const state = await readState(projectRoot, document, blocks);
  if (state === null) fail('SCREENPLAY_RUN_STATE_INVALID', '冻结计划缺少持久 run authority');
  const replay = state.operations.find((operation) => operation.operationId === operationId);
  if (replay) {
    if (replay.action !== action) fail('SCREENPLAY_RUN_OPERATION_CONFLICT', 'operationId 已用于其他 run 命令');
    return controlResultFrom(state, replay);
  }
  if (state.completionIntent !== null) {
    fail('SCREENPLAY_RUN_COMPLETION_RECOVERY_REQUIRED', 'Excel 完成事务必须先恢复后才能执行其他 run 命令');
  }
  transition(state);
  state.revision += 1;
  const recorded = {
    action,
    operationId,
    revision: state.revision,
    result: {
      lifecycle: state.lifecycle,
      runFence: structuredClone(state.runFence),
      activeCalls: state.activeCalls.map(publicCallFrom)
    }
  };
  state.operations.push(recorded);
  await writeState(projectRoot, state, document, blocks);
  return controlResultFrom(state, recorded);
});

export const pauseScreenplayRun = async (
  projectRoot, document, blocks, operationId
) => applyControlTransition(projectRoot, document, blocks, {
  operationId,
  action: 'pause',
  transition: (state) => {
    if (state.lifecycle !== 'running') {
      fail('SCREENPLAY_RUN_OPERATION_CONFLICT', '当前 run 不能接受新的 pause operation');
    }
    state.lifecycle = state.activeCalls.length === 0 ? 'paused' : 'pausing';
  }
});

export const assertScreenplayRunWritable = async (projectRoot, document, blocks) => {
  const state = await readScreenplayRun(projectRoot, document, blocks);
  if (state.lifecycle === 'cancelled') fail('SCREENPLAY_RUN_CANCELLED', '剧本 run 已取消，禁止继续写入');
  if (state.lifecycle === 'completed') fail('SCREENPLAY_RUN_COMPLETED', '最终 Excel 已交付，禁止继续写入');
  if (state.completionIntent !== null) {
    fail('SCREENPLAY_RUN_COMPLETION_RECOVERY_REQUIRED', 'Excel 完成事务必须先恢复后才能继续写入');
  }
  if (state.lifecycle !== 'running') fail('SCREENPLAY_RUN_PAUSED', '暂停收尾期间禁止写命令');
  return state;
};

export const continueScreenplayRun = async (
  projectRoot, document, blocks, operationId
) => applyControlTransition(projectRoot, document, blocks, {
  operationId,
  action: 'continue',
  transition: (state) => {
    if (state.lifecycle !== 'paused') {
      fail('SCREENPLAY_RUN_NOT_PAUSED', '只有活动调用全部终态后的 paused run 才能 Continue');
    }
    state.lifecycle = 'running';
    state.runFence = {
      runId: state.runId,
      executionId: `execution-${randomUUID().replaceAll('-', '')}`,
      fenceEpoch: state.runFence.fenceEpoch + 1
    };
  }
});

// A cancelled run is a durable terminal decision for the current attempt. A
// restart deliberately creates a new fenced execution generation so results
// from the cancelled attempt cannot commit into the fresh run.
export const restartScreenplayRun = async (
  projectRoot, document, blocks, operationId
) => applyControlTransition(projectRoot, document, blocks, {
  operationId,
  action: 'restart',
  transition: (state) => {
    if (state.lifecycle !== 'cancelled') {
      fail('SCREENPLAY_RUN_NOT_CANCELLED', '只有已取消的剧本 run 才能从头开始');
    }
    if (state.activeCalls.length > 0) {
      fail('SCREENPLAY_RUN_CANCELLATION_PENDING', '取消仍在收尾，暂时不能从头开始');
    }
    state.lifecycle = 'running';
    state.completion = null;
    state.completionIntent = null;
    state.runFence = {
      runId: state.runId,
      executionId: `execution-${randomUUID().replaceAll('-', '')}`,
      fenceEpoch: state.runFence.fenceEpoch + 1
    };
  }
});

export const requestScreenplayCancel = async (
  projectRoot, document, blocks, operationId, { releaseRetiredLeases = true } = {}
) => {
  if (typeof releaseRetiredLeases !== 'boolean') {
    throw new TypeError('releaseRetiredLeases must be a boolean');
  }
  const cancellation = await withControlLock(projectRoot, async () => {
    if (!episodeOperationIdIsValid(operationId)) fail('INVALID_OPERATION_ID', 'operationId 格式无效');
    const state = await readState(projectRoot, document, blocks);
    if (state === null) fail('SCREENPLAY_RUN_STATE_INVALID', '冻结计划缺少持久 run authority');
    const replay = state.operations.find((operation) => operation.operationId === operationId);
    if (replay) {
      if (replay.action !== 'cancel') {
        fail('SCREENPLAY_RUN_OPERATION_CONFLICT', 'operationId 已用于其他 run 命令');
      }
      return {
        run: controlResultFrom(state, replay),
        retiredCalls: structuredClone(replay.result.retiredCalls),
        interruptions: structuredClone(replay.result.interruptions ?? [])
      };
    }
    if (state.lifecycle === 'cancelled') {
      fail('SCREENPLAY_RUN_OPERATION_CONFLICT', '当前 run 已由其他 cancel operation 取消');
    }
    if (state.lifecycle === 'completed') {
      fail('SCREENPLAY_RUN_COMPLETED', '最终 Excel 已交付，不能再取消剧本 run');
    }
    if (state.completionIntent !== null) {
      fail('SCREENPLAY_RUN_COMPLETION_RECOVERY_REQUIRED', 'Excel 完成事务必须先恢复后才能取消 run');
    }
    const retiredCalls = structuredClone(state.activeCalls);
    state.lifecycle = 'cancelled';
    state.runFence = {
      runId: state.runId,
      executionId: `execution-${randomUUID().replaceAll('-', '')}`,
      fenceEpoch: state.runFence.fenceEpoch + 1
    };
    state.activeCalls = [];
    state.revision += 1;
    const recorded = {
      action: 'cancel',
      operationId,
      revision: state.revision,
      result: {
        lifecycle: state.lifecycle,
        runFence: structuredClone(state.runFence),
        activeCalls: [],
        retiredCalls: retiredCalls.map(publicCallFrom),
        interruptions: []
      }
    };
    state.operations.push(recorded);
    await writeState(projectRoot, state, document, blocks);
    return { run: controlResultFrom(state, recorded), retiredCalls, interruptions: [] };
  });
  if (releaseRetiredLeases) {
    await Promise.all(cancellation.retiredCalls.filter(({ leaseToken }) => (
      leaseToken !== undefined
    )).map((call) => (
      releaseScreenplayCallLease(projectRoot, call)
    )));
  }
  return cancellation;
};

const finalizeScreenplayCompletion = (state, intent) => {
  const unrelatedCalls = state.activeCalls.filter(({ admissionId }) => (
    admissionId !== intent.admission.admissionId
  ));
  if (unrelatedCalls.length > 0) {
    fail('SCREENPLAY_RUN_COMPLETION_BUSY', 'Excel 完成恢复期间出现其他活动调用');
  }
  state.activeCalls = [];
  state.lifecycle = 'completed';
  state.completion = structuredClone(intent.completion);
  state.completionIntent = null;
  state.runFence = {
    runId: state.runId,
    executionId: `execution-${randomUUID().replaceAll('-', '')}`,
    fenceEpoch: state.runFence.fenceEpoch + 1
  };
  state.revision += 1;
  const recorded = {
    action: 'complete',
    operationId: intent.operationId,
    revision: state.revision,
    result: {
      lifecycle: state.lifecycle,
      completion: structuredClone(state.completion),
      runFence: structuredClone(state.runFence),
      activeCalls: []
    }
  };
  state.operations.push(recorded);
  return recorded;
};

export const completeScreenplayCall = async (
  projectRoot, document, blocks, admission, operationId, completion, commitOperation = null
) => withControlLock(projectRoot, async () => {
  if (!episodeOperationIdIsValid(operationId) || !completionIsValid(completion)) {
    fail('SCREENPLAY_RUN_COMPLETION_INVALID', '剧本 run 完成操作或 Excel 交付凭证无效');
  }
  if (commitOperation !== null && typeof commitOperation !== 'function') {
    throw new TypeError('completion commit operation must be a function');
  }
  const state = await readState(projectRoot, document, blocks);
  if (state === null) fail('SCREENPLAY_RUN_STATE_INVALID', '冻结计划缺少持久 run authority');
  const replay = state.operations.find((operation) => operation.operationId === operationId);
  if (replay) {
    if (replay.action !== 'complete' || !sameJson(replay.result.completion, completion)) {
      fail('SCREENPLAY_RUN_OPERATION_CONFLICT', 'operationId 已绑定其他 run 操作或交付凭证');
    }
    return controlResultFrom(state, replay);
  }
  let intent = state.completionIntent;
  if (intent === null) {
    assertActiveAdmission(state, admission);
    if (state.lifecycle !== 'running' || state.activeCalls.length !== 1) {
      fail('SCREENPLAY_RUN_COMPLETION_BUSY', 'Excel 必须是唯一活动调用才能完成剧本 run');
    }
    intent = {
      admission: structuredClone(admission),
      completion: structuredClone(completion),
      operationId
    };
    state.completionIntent = intent;
    state.revision += 1;
    await writeState(projectRoot, state, document, blocks);
  } else if (!sameJson(intent, { admission, completion, operationId })) {
    fail('SCREENPLAY_RUN_OPERATION_CONFLICT', '已有其他 Excel 完成事务等待恢复');
  }
  if (commitOperation !== null) await commitOperation();
  const recorded = finalizeScreenplayCompletion(state, intent);
  await writeState(projectRoot, state, document, blocks);
  await releaseScreenplayCallLease(projectRoot, admission);
  return controlResultFrom(state, recorded);
});

export const reconcileScreenplayCompletion = async (
  projectRoot, document, blocks, reconcileCompletion
) => {
  if (typeof reconcileCompletion !== 'function') {
    throw new TypeError('completion reconciliation must be a function');
  }
  return withControlLock(projectRoot, async () => {
    const state = await readState(projectRoot, document, blocks);
    if (state === null) fail('SCREENPLAY_RUN_STATE_INVALID', '冻结计划缺少持久 run authority');
    if (state.lifecycle === 'completed') {
      return Object.freeze({ outcome: 'committed', run: publicScreenplayRun(state) });
    }
    const intent = state.completionIntent;
    if (intent === null) {
      return Object.freeze({ outcome: 'none', run: publicScreenplayRun(state) });
    }
    const outcome = await reconcileCompletion(structuredClone(intent.completion));
    if (!['committed', 'aborted'].includes(outcome)) {
      fail('SCREENPLAY_RUN_COMPLETION_RECOVERY_INVALID', 'Excel 完成事务恢复结果无效');
    }
    if (outcome === 'committed') {
      finalizeScreenplayCompletion(state, intent);
    } else {
      const unrelatedCalls = state.activeCalls.filter(({ admissionId }) => (
        admissionId !== intent.admission.admissionId
      ));
      if (unrelatedCalls.length > 0) {
        fail('SCREENPLAY_RUN_COMPLETION_BUSY', 'Excel 完成回滚期间出现其他活动调用');
      }
      state.activeCalls = [];
      state.completionIntent = null;
      state.revision += 1;
    }
    const written = await writeState(projectRoot, state, document, blocks);
    await releaseScreenplayCallLease(projectRoot, intent.admission);
    return Object.freeze({ outcome, run: publicScreenplayRun(written) });
  });
};

export const reconcileCompletedScreenplayCompletionRepair = async (
  projectRoot, document, blocks, reconcileCompletion
) => {
  if (typeof reconcileCompletion !== 'function') {
    throw new TypeError('completed workbook repair reconciliation must be a function');
  }
  return withControlLock(projectRoot, async () => {
    const state = await readState(projectRoot, document, blocks);
    if (state === null) fail('SCREENPLAY_RUN_STATE_INVALID', '冻结计划缺少持久 run authority');
    if (state.lifecycle !== 'completed') {
      return Object.freeze({ outcome: 'none', run: publicScreenplayRun(state) });
    }
    const prepared = state.operations.find(({ action, result }) => (
      action === 'repair' && result.status === 'prepared'
    ));
    if (!prepared) {
      return Object.freeze({ outcome: 'none', run: publicScreenplayRun(state) });
    }
    const outcome = await reconcileCompletion(structuredClone(prepared.result.completion));
    if (!['committed', 'aborted'].includes(outcome)) {
      fail('SCREENPLAY_RUN_COMPLETION_RECOVERY_INVALID', 'Excel 终态修复恢复结果无效');
    }
    state.revision += 1;
    if (outcome === 'committed') {
      state.completion = structuredClone(prepared.result.completion);
      prepared.result.status = 'committed';
    } else {
      state.operations.splice(state.operations.indexOf(prepared), 1);
    }
    const written = await writeState(projectRoot, state, document, blocks);
    return Object.freeze({ outcome, run: publicScreenplayRun(written) });
  });
};

export const repairCompletedScreenplayCompletion = async (
  projectRoot,
  document,
  blocks,
  {
    requestOperationId,
    expectedCompletion,
    completion,
    commitOperation
  }
) => {
  if (!episodeOperationIdIsValid(requestOperationId)
    || !completionIsValid(expectedCompletion)
    || !completionIsValid(completion)
    || typeof commitOperation !== 'function') {
    fail('SCREENPLAY_RUN_COMPLETION_INVALID', 'Excel 终态修复提交参数无效');
  }
  return withControlLock(projectRoot, async () => {
    const state = await readState(projectRoot, document, blocks);
    if (state === null) fail('SCREENPLAY_RUN_STATE_INVALID', '冻结计划缺少持久 run authority');
    if (state.lifecycle !== 'completed' || state.completionIntent !== null) {
      fail('SCREENPLAY_RUN_NOT_COMPLETED', '只有已完成剧本 run 可以修复最终 Excel');
    }
    if (state.operations.some(({ action, result }) => (
      action === 'repair' && result.status === 'prepared'
    ))) {
      fail('SCREENPLAY_RUN_COMPLETION_RECOVERY_REQUIRED', 'Excel 终态修复事务必须先恢复');
    }
    if (!sameJson(state.completion, expectedCompletion)) {
      fail('SCREENPLAY_RUN_OPERATION_CONFLICT', 'Excel 终态修复不属于当前交付凭证');
    }
    const operationId = `excel-repair-${jsonSha256({
      requestOperationId,
      expectedCompletion,
      revision: state.revision
    })}`;
    if (state.operations.some((operation) => operation.operationId === operationId)) {
      fail('SCREENPLAY_RUN_OPERATION_CONFLICT', 'Excel 终态修复 operation 已存在');
    }
    state.revision += 1;
    const recorded = {
      action: 'repair',
      operationId,
      revision: state.revision,
      result: {
        status: 'prepared',
        lifecycle: 'completed',
        previousCompletion: structuredClone(expectedCompletion),
        completion: structuredClone(completion),
        runFence: structuredClone(state.runFence),
        activeCalls: []
      }
    };
    state.operations.push(recorded);
    await writeState(projectRoot, state, document, blocks);
    await commitOperation();
    state.completion = structuredClone(completion);
    recorded.result.status = 'committed';
    state.revision += 1;
    const written = await writeState(projectRoot, state, document, blocks);
    return publicScreenplayRun(written);
  });
};

export const recordScreenplayCancelInterruptions = async (
  projectRoot, document, blocks, {
    operationId, observedOperationRevision, interruptions
  } = {}
) => withControlLock(projectRoot, async () => {
  if (!episodeOperationIdIsValid(operationId)
    || !Number.isSafeInteger(observedOperationRevision)
    || observedOperationRevision < 1
    || !Array.isArray(interruptions)
    || interruptions.some((result) => !interruptionIsValid(result))) {
    fail('SCREENPLAY_RUN_INTERRUPTION_INVALID', 'Cancel 精确中断结果无效');
  }
  const state = await readState(projectRoot, document, blocks);
  const recorded = state?.operations.find((operation) => operation.operationId === operationId);
  if (!recorded || recorded.action !== 'cancel') {
    fail('SCREENPLAY_RUN_OPERATION_CONFLICT', 'Cancel operation 不属于当前 run');
  }
  if (recorded.revision !== observedOperationRevision) {
    fail('SCREENPLAY_RUN_OPERATION_CONFLICT', 'Cancel interruption 不属于观察到的 operation revision');
  }
  const mergedInterruptions = mergeCancelInterruptions(
    recorded.result.interruptions ?? [],
    interruptions
  );
  if (sameJson(recorded.result.interruptions ?? [], mergedInterruptions)) {
    return Object.freeze({
      run: controlResultFrom(state, recorded),
      interruptions: structuredClone(mergedInterruptions)
    });
  }
  state.revision += 1;
  recorded.result.interruptions = structuredClone(mergedInterruptions);
  await writeState(projectRoot, state, document, blocks);
  return Object.freeze({
    run: controlResultFrom(state, recorded),
    interruptions: structuredClone(mergedInterruptions)
  });
});
