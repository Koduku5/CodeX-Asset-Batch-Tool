import { randomUUID } from 'node:crypto';
import { cancellationIsPending, screenplayCancellation } from './cancellation-status.mjs';
import { join } from 'node:path';
import {
  acquirePipelineLock,
  classifyTransientPipelineLockOwner,
  readPipelineLock,
  releasePipelineLockIfPresent,
  releasePipelineLock
} from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import { fail, screenplayPipelinePaths } from './contracts.mjs';
import { episodeOperationIdIsValid } from './episode-extraction-contracts.mjs';
import { sameJson } from './first-merge-contracts.mjs';
import { runWithCleanupEvidence } from './run-control-lock.mjs';
import {
  ADMISSION_ID,
  CALL_KINDS,
  MAX_CONTROL_ATTEMPTS,
  MAX_TURNS_PER_CALL,
  publicCallFrom,
  readState,
  turnIdentityIsValid,
  waitForControlRetry,
  withControlLock,
  writeState
} from './run-control-state.mjs';

export const callLeasePath = (projectRoot, admissionId) => {
  if (!ADMISSION_ID.test(admissionId ?? '')) {
    fail('SCREENPLAY_RUN_ADMISSION_INVALID', '剧本 run admissionId 必须是规范 UUID');
  }
  return join(
    screenplayPipelinePaths(projectRoot).screenplayRunCallLocks,
    `${admissionId}.json`
  );
};

export const releaseScreenplayCallLease = async (projectRoot, call) => {
  const target = callLeasePath(projectRoot, call.admissionId);
  const lease = await readPipelineLock(target);
  if (lease === null) return;
  const expected = {
    kind: `screenplay_${call.kind}_admission`,
    key: call.key,
    operationId: call.operationId,
    executionId: call.runFence.executionId,
    fenceEpoch: call.runFence.fenceEpoch,
    runId: call.runFence.runId,
    leaseMode: 'transient'
  };
  const belongsToCall = Object.entries(expected).every(([key, value]) => lease[key] === value);
  if (!belongsToCall
    || (call.leaseToken !== undefined && call.leaseToken !== lease.token)) {
    fail('SCREENPLAY_RUN_LEASE_CONFLICT', 'run admission lock 已被其他 authority 替换，禁止删除');
  }
  await releasePipelineLockIfPresent(target, { token: lease.token });
};

export const admitScreenplayCall = async (
  projectRoot, document, blocks, { kind, key, operationId }
) => {
  if (!CALL_KINDS.has(kind) || typeof key !== 'string' || !key
    || !episodeOperationIdIsValid(operationId)) {
    fail('SCREENPLAY_RUN_ADMISSION_INVALID', '剧本 run admission 身份无效');
  }
  for (let attempt = 0; attempt < MAX_CONTROL_ATTEMPTS; attempt += 1) {
    const admitted = await withControlLock(projectRoot, async () => {
      const state = await readState(projectRoot, document, blocks);
      if (state === null) fail('SCREENPLAY_RUN_STATE_INVALID', '冻结计划缺少持久 run authority');
      if (state.lifecycle === 'cancelled') fail('SCREENPLAY_RUN_CANCELLED', '剧本 run 已取消，禁止接收新工作');
      if (state.lifecycle === 'completed') fail('SCREENPLAY_RUN_COMPLETED', '最终 Excel 已交付，禁止接收新工作');
      if (state.completionIntent !== null) {
        fail('SCREENPLAY_RUN_COMPLETION_RECOVERY_REQUIRED', 'Excel 完成事务必须先恢复后才能接收新工作');
      }
      if (state.lifecycle !== 'running') fail('SCREENPLAY_RUN_PAUSED', '剧本 run 已停止接收新工作');
      const conflict = state.activeCalls.find((call) => call.kind === kind
        && (call.key === key || kind === 'episode' && (call.key === 'category-pipelines' || key === 'category-pipelines')));
      if (conflict) {
        if (kind === 'episode') {
          fail('EPISODE_EXTRACTION_OPERATION_CONFLICT', '该剧集正在执行不同 operation 的候选提取');
        }
        return null;
      }
      const admission = {
        admissionId: randomUUID(),
        kind,
        key,
        operationId,
        runFence: structuredClone(state.runFence),
        leaseToken: null,
        turns: []
      };
      const lease = await acquirePipelineLock(callLeasePath(projectRoot, admission.admissionId), {
        kind: `screenplay_${kind}_admission`,
        key,
        operationId,
        executionId: state.runFence.executionId,
        fenceEpoch: state.runFence.fenceEpoch,
        runId: state.runId,
        leaseMode: 'transient'
      }, { checkTransaction: false, recoverStale: false });
      admission.leaseToken = lease.token;
      state.revision += 1;
      state.activeCalls.push(admission);
      try {
        await writeState(projectRoot, state, document, blocks);
      } catch (error) {
        return runWithCleanupEvidence(
          async () => { throw error; },
          () => releasePipelineLock(callLeasePath(projectRoot, admission.admissionId), {
            token: lease.token
          })
        );
      }
      return structuredClone(admission);
    });
    if (admitted !== null) return admitted;
    await waitForControlRetry();
  }
  fail('MERGE_BUSY', '项目已有活动 merge owner');
};

const sameAdmissionAuthority = (left, right) => sameJson(
  { ...left, turns: [] },
  { ...right, turns: [] }
);

export const assertActiveAdmission = (state, admission) => {
  const active = state?.activeCalls.find(({ admissionId }) => admissionId === admission.admissionId);
  if (!active || !sameAdmissionAuthority(active, admission)) {
    fail('SCREENPLAY_RUN_FENCE_RETIRED', '调用不再持有精确 run admission');
  }
  return active;
};

export const recordScreenplayCallIdentity = async (
  projectRoot, document, blocks, admission, identity
) => withControlLock(projectRoot, async () => {
  if (!turnIdentityIsValid(identity)) {
    fail('SCREENPLAY_RUN_TURN_IDENTITY_INVALID', '活动调用缺少 exact thread/turn identity');
  }
  const state = await readState(projectRoot, document, blocks);
  const active = assertActiveAdmission(state, admission);
  if (active.turns.some((turn) => sameJson(turn, identity))) return structuredClone(active);
  if (active.turns.length >= MAX_TURNS_PER_CALL) {
    fail('SCREENPLAY_RUN_TURN_IDENTITY_INVALID', '活动调用 exact turn 数量超过上限');
  }
  active.turns.push(structuredClone(identity));
  state.revision += 1;
  await writeState(projectRoot, state, document, blocks);
  return structuredClone(active);
});

// Only callers holding a durable terminal receipt may retire this exact identity.
// Historical results stay in their request ledger; this list is for live cancellation.
export const settleScreenplayCallIdentity = async (
  projectRoot, document, blocks, admission, identity
) => withControlLock(projectRoot, async () => {
  if (!turnIdentityIsValid(identity)) fail('SCREENPLAY_RUN_TURN_IDENTITY_INVALID', '结算调用缺少 exact thread/turn identity');
  const state = await readState(projectRoot, document, blocks);
  const active = assertActiveAdmission(state, admission);
  const index = active.turns.findIndex(turn => sameJson(turn, identity));
  if (index < 0) return;
  active.turns.splice(index, 1);
  state.revision += 1;
  await writeState(projectRoot, state, document, blocks);
});

export const assertScreenplayCallActive = async (
  projectRoot, document, blocks, admission, { newWork = false } = {}
) => withControlLock(projectRoot, async () => {
  const state = await readState(projectRoot, document, blocks);
  assertActiveAdmission(state, admission);
  if (newWork && state.lifecycle === 'cancelled') {
    fail('SCREENPLAY_RUN_CANCELLED', '剧本 run 已取消，禁止创建新 attempt');
  }
  if (newWork && state.lifecycle !== 'running') {
    fail('SCREENPLAY_RUN_PAUSED', 'Pause 后禁止创建新 attempt');
  }
  return state;
});

export const withScreenplayCallCommit = (
  projectRoot, document, blocks, admission, operation
) => {
  if (typeof operation !== 'function') throw new TypeError('commit operation must be a function');
  return withControlLock(projectRoot, async () => {
    const state = await readState(projectRoot, document, blocks);
    assertActiveAdmission(state, admission);
    return operation();
  });
};

export const withScreenplayNewWork = (
  projectRoot, document, blocks, admission, operation
) => withControlLock(projectRoot, async () => {
  const state = await readState(projectRoot, document, blocks);
  assertActiveAdmission(state, admission);
  if (state.lifecycle === 'cancelled') {
    fail('SCREENPLAY_RUN_CANCELLED', '剧本 run 已取消，禁止创建新 attempt');
  }
  if (state.lifecycle !== 'running') {
    fail('SCREENPLAY_RUN_PAUSED', 'Pause 后禁止创建新 attempt');
  }
  return operation();
});

export const settleScreenplayCall = async (
  projectRoot, document, blocks, admission
) => withControlLock(projectRoot, async () => {
  const state = await readState(projectRoot, document, blocks);
  const index = state?.activeCalls.findIndex(({ admissionId }) => admissionId === admission.admissionId) ?? -1;
  if (index < 0 || !sameAdmissionAuthority(state.activeCalls[index], admission)) {
    if (['cancelled', 'completed'].includes(state?.lifecycle)) {
      await releaseScreenplayCallLease(projectRoot, admission);
      return state;
    }
    fail('SCREENPLAY_RUN_FENCE_RETIRED', '不能结算不再活动的 run admission');
  }
  state.activeCalls.splice(index, 1);
  state.revision += 1;
  if (state.lifecycle === 'pausing' && state.activeCalls.length === 0) state.lifecycle = 'paused';
  const written = await writeState(projectRoot, state, document, blocks);
  await releaseScreenplayCallLease(projectRoot, admission);
  return written;
});

export const withScreenplayCallSettlement = (
  projectRoot, document, blocks, admission, operation
) => runWithCleanupEvidence(
  operation,
  () => settleScreenplayCall(projectRoot, document, blocks, admission)
);

export const recoverDeadScreenplayCalls = async (
  projectRoot, document, blocks
) => withControlLock(projectRoot, async () => {
  const state = await readState(projectRoot, document, blocks);
  if (state === null) fail('SCREENPLAY_RUN_STATE_INVALID', '冻结计划缺少持久 run authority');
  const retained = [];
  for (const call of state.activeCalls) {
    const leasePath = callLeasePath(projectRoot, call.admissionId);
    const lease = await readPipelineLock(leasePath);
    const owner = lease === null ? 'missing' : await classifyTransientPipelineLockOwner(lease);
    if (['alive', 'unknown'].includes(owner)) {
      retained.push(call);
      continue;
    }
    if (lease !== null) {
      await releaseScreenplayCallLease(projectRoot, call);
    }
  }
  if (retained.length === state.activeCalls.length) return state;
  state.activeCalls = retained;
  state.revision += 1;
  if (state.lifecycle === 'pausing' && retained.length === 0) state.lifecycle = 'paused';
  return writeState(projectRoot, state, document, blocks);
});

export const publicScreenplayRun = (state) => Object.freeze({
  runId: state.runId,
  sourceFingerprint: state.sourceFingerprint,
  planFingerprint: state.planFingerprint,
  lifecycle: state.lifecycle,
  ...(state.lifecycle === 'cancelled' ? { cancellationPending: cancellationIsPending(screenplayCancellation(state)?.result) } : {}),
  completion: structuredClone(state.completion),
  runFence: structuredClone(state.runFence),
  revision: state.revision,
  activeCalls: state.activeCalls.map(publicCallFrom)
});
