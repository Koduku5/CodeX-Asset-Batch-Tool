import {
  nextBuiltinGenerationControlRevision,
  updateBuiltinGenerationRun
} from './supervisor-state.mjs';
import {
  normalizeRecoveryPortDecision,
  RECOVERY_PORT_VERDICTS
} from '../imagegen-recovery/contracts.mjs';

export const GENERATION_CANCELLATION_TIMEOUT_MS = 60_000;
export const GENERATION_RECOVERY_STATES = RECOVERY_PORT_VERDICTS;
const SCOPE_KEYS = Object.freeze([
  'projectRootIdentity',
  'projectId',
  'lane',
  'executionId'
]);
const EXECUTION_ID_PATTERN = /^execution-[a-f0-9]{32}$/u;
const RUN_ID_PATTERN = /^builtin-run-[a-f0-9]{32}$/u;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;

const isRecord = (value) => value !== null && typeof value === 'object'
  && !Array.isArray(value);
const exactKeys = (value, keys) => isRecord(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
const isCanonicalTime = (value) => typeof value === 'string'
  && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString() === value;
const safeText = (value, maximumLength = 500) => typeof value === 'string'
  && value.length <= maximumLength
  && !CONTROL_CHARACTERS.test(value);
const nonEmptyText = (value, maximumLength) => safeText(value, maximumLength)
  && value.length > 0 && value.trim() === value;

export class GenerationControlPortError extends Error {
  constructor(code, message, { cause = null } = {}) {
    super(message, cause === null ? undefined : { cause });
    this.name = 'GenerationControlPortError';
    this.code = code;
  }
}

const fail = (code, message, options) => {
  throw new GenerationControlPortError(code, message, options);
};

export const validateGenerationRecoverySummary = (value) => {
  try {
    return normalizeRecoveryPortDecision(value);
  } catch (cause) {
    fail(
      'GENERATION_CONTROL_RESULT_INVALID',
      'generation control 只能消费完整、统一的 RecoveryPort verdict',
      { cause }
    );
  }
};

export const generationControlFenceForRun = (run) => {
  if (!isRecord(run)
    || !RUN_ID_PATTERN.test(run.runId)
    || !Number.isSafeInteger(run.controlRevision)
    || run.controlRevision < 0
    || !['running', 'paused', 'cancelled'].includes(run.desiredState)) {
    fail(
      'GENERATION_CONTROL_FENCE_INVALID',
      'generation control 缺少当前 run 的持久控制修订号'
    );
  }
  return Object.freeze({
    runId: run.runId,
    revision: run.controlRevision,
    desiredState: run.desiredState
  });
};

const validateControlScope = (scope, { projectId, expectedExecutionId }) => {
  if (!exactKeys(scope, SCOPE_KEYS)
    || !nonEmptyText(scope.projectRootIdentity, 1024)
    || !nonEmptyText(scope.projectId, 256)
    || scope.projectId !== projectId
    || scope.lane !== 'generation'
    || !(scope.executionId === null || EXECUTION_ID_PATTERN.test(scope.executionId))) {
    fail(
      'GENERATION_CONTROL_SCOPE_INVALID',
      'generation control 未绑定到当前项目的精确 generation execution'
    );
  }
  if (expectedExecutionId !== null && scope.executionId !== expectedExecutionId) {
    fail(
      'GENERATION_CONTROL_EXECUTION_CHANGED',
      'generation control 返回了不同的旧 execution，已拒绝继续控制'
    );
  }
  return Object.freeze({ ...scope });
};

export const bindGenerationControl = async ({
  resolveGenerationControl,
  projectId,
  run
}) => {
  if (typeof resolveGenerationControl !== 'function') {
    fail(
      'GENERATION_CONTROL_UNAVAILABLE',
      '普通出图生产控制端口尚未完成绑定，已安全阻止宽松控制'
    );
  }
  const adapter = await resolveGenerationControl({
    projectId,
    runId: run.runId,
    expectedExecutionId: run.sessionTermination.executionId,
    generationControlFence: generationControlFenceForRun(run)
  });
  if (!isRecord(adapter) || typeof adapter.reconcile !== 'function'
    || typeof adapter.resumeGeneration !== 'function') {
    fail(
      'GENERATION_CONTROL_UNAVAILABLE',
      '普通出图生产控制适配器不完整'
    );
  }
  const scope = validateControlScope(adapter.scope, {
    projectId,
    expectedExecutionId: run.sessionTermination.executionId
  });
  return Object.freeze({
    scope,
    reconcile: adapter.reconcile.bind(adapter),
    resumeGeneration: adapter.resumeGeneration.bind(adapter),
    stopNewClaims: typeof adapter.stopNewClaims === 'function'
      ? adapter.stopNewClaims.bind(adapter)
      : null
  });
};

export const stopBoundGenerationClaims = async ({ control, operationId }) => {
  if (!control || typeof control.stopNewClaims !== 'function') {
    fail(
      'GENERATION_CONTROL_ADMISSION_UNAVAILABLE',
      '普通出图 production control 无法在 rebuild 快照准备前停止新 claim'
    );
  }
  if (!nonEmptyText(operationId, 1024)) {
    fail('GENERATION_CONTROL_INPUT_INVALID', 'rebuild admission operationId 无效');
  }
  const result = await control.stopNewClaims(Object.freeze({ operationId }));
  if (!isRecord(result) || result.closed !== true) {
    fail(
      'GENERATION_CONTROL_ADMISSION_UNPROVEN',
      '普通出图 production control 未证明 rebuild admission 已关闭'
    );
  }
  return Object.freeze({ closed: true });
};

const reconcileInput = ({ mode, startedAt, deadlineAt, observedAt }) => {
  if (!['pause', 'cancel'].includes(mode) || !isCanonicalTime(observedAt)) {
    fail('GENERATION_CONTROL_INPUT_INVALID', 'generation control 模式或观察时间无效');
  }
  if (mode === 'pause') {
    if (startedAt !== null || deadlineAt !== null) {
      fail('GENERATION_CONTROL_INPUT_INVALID', '暂停不得携带或推导取消 deadline');
    }
  } else if (!isCanonicalTime(startedAt) || !isCanonicalTime(deadlineAt)
    || Date.parse(deadlineAt) - Date.parse(startedAt) !== GENERATION_CANCELLATION_TIMEOUT_MS) {
    fail('GENERATION_CONTROL_INPUT_INVALID', '取消必须使用已持久化的固定 60 秒 deadline');
  }
  return Object.freeze({ mode, startedAt, deadlineAt, observedAt });
};

export const runBoundGenerationControl = async ({
  control,
  mode,
  startedAt = null,
  deadlineAt = null,
  observedAt
}) => {
  if (!control || typeof control.reconcile !== 'function') {
    fail('GENERATION_CONTROL_UNAVAILABLE', '普通出图生产控制端口不可用');
  }
  const input = reconcileInput({ mode, startedAt, deadlineAt, observedAt });
  const summary = validateGenerationRecoverySummary(await control.reconcile(input));
  if (mode === 'cancel' && summary.retryQueued !== 0) {
    fail(
      'GENERATION_CONTROL_REQUEUE_FORBIDDEN',
      '取消收尾不得把旧 execution 的 claim 重新加入普通出图队列'
    );
  }
  if (mode === 'cancel' && Date.parse(observedAt) >= Date.parse(deadlineAt)
    && summary.state === 'retry_wait') {
    fail(
      'GENERATION_CONTROL_DEADLINE_UNRESOLVED',
      '固定 60 秒已到期，但 RecoveryPort 尚未证明局部隔离或正式状态阻断'
    );
  }
  return summary;
};

// A bound adapter owns the authoritative execution/claim inventory.  A
// terminal summary therefore means that adapter (and the RecoveryPort behind
// it) has reconciled the whole bound execution, not merely one claim.  This
// module deliberately never derives active-claim identity or count from the
// aggregate summary.

const recoveryState = (summary) => {
  if (summary.state === 'retry_wait') return 'retry_wait';
  if (summary.state === 'integrity_blocked'
    || summary.state === 'project_integrity_blocked') return 'blocked';
  return 'recovered';
};

const recoverySnapshot = (run, summary, startedAt) => ({
  ...run.persistenceRecovery,
  state: recoveryState(summary),
  detected: summary.detected,
  recovered: summary.recovered,
  retryQueued: summary.retryQueued,
  blocked: summary.blocked,
  startedAt: run.persistenceRecovery.startedAt ?? startedAt,
  nextRetryAt: summary.nextRetryAt,
  message: summary.message.slice(0, 500)
});
const unsettledCount = (summary) => (summary.state === 'retry_wait'
  || summary.state === 'project_integrity_blocked')
  ? summary.detected - summary.recovered - summary.retryQueued - summary.blocked : 0;

export const applyGenerationPauseSummary = ({
  run,
  summary: rawSummary,
  executionId,
  observedAt
}) => {
  const summary = validateGenerationRecoverySummary(rawSummary);
  if (!isCanonicalTime(observedAt)) {
    fail('GENERATION_CONTROL_INPUT_INVALID', '暂停状态观察时间无效');
  }
  if (summary.state === 'project_integrity_blocked') {
    return updateBuiltinGenerationRun(run, {
      phase: 'attention-required',
      projectIntegrityBlocked: true,
      quarantinedResults: summary.quarantinedResults,
      blockedCount: summary.blockedCount,
      nextRetryAt: null,
      lastError: summary.message,
      persistenceRecovery: recoverySnapshot(run, summary, observedAt),
      sessionTermination: {
        ...run.sessionTermination,
        state: 'blocked',
        executionId,
        activeClaims: unsettledCount(summary),
        message: summary.message.slice(0, 500)
      }
    }, observedAt);
  }
  if (summary.state === 'integrity_blocked') {
    return updateBuiltinGenerationRun(run, {
      phase: 'completed_with_blocked',
      projectIntegrityBlocked: false,
      quarantinedResults: summary.quarantinedResults,
      blockedCount: summary.blockedCount,
      nextRetryAt: null,
      lastError: summary.message,
      persistenceRecovery: recoverySnapshot(run, summary, observedAt),
      sessionTermination: {
        ...run.sessionTermination,
        state: 'isolated',
        executionId,
        activeClaims: 0,
        message: summary.message.slice(0, 500)
      }
    }, observedAt);
  }
  const waiting = summary.state === 'retry_wait';
  return updateBuiltinGenerationRun(run, {
    phase: waiting ? 'pausing' : 'paused',
    quarantinedResults: summary.quarantinedResults,
    blockedCount: summary.blockedCount,
    projectIntegrityBlocked: summary.projectIntegrityBlocked,
    nextRetryAt: summary.nextRetryAt,
    lastError: '',
    persistenceRecovery: recoverySnapshot(run, summary, observedAt),
    sessionTermination: {
      ...run.sessionTermination,
      executionId,
      activeClaims: unsettledCount(summary),
      message: summary.message.slice(0, 500)
    }
  }, observedAt);
};

export const applyGenerationCancellationSummary = ({
  run,
  summary: rawSummary,
  executionId,
  observedAt
}) => {
  const summary = validateGenerationRecoverySummary(rawSummary);
  if (!isCanonicalTime(observedAt) || !isCanonicalTime(run.cancellation.startedAt)) {
    fail('GENERATION_CONTROL_INPUT_INVALID', '取消状态缺少已持久化的观察时间');
  }
  const cancellingPhase = run.postCancelIntent === 'rebuild'
    ? 'cancelling_rebuild'
    : 'cancelling';
  const active = unsettledCount(summary);
  const common = {
    nextRetryAt: summary.nextRetryAt,
    quarantinedResults: summary.quarantinedResults,
    blockedCount: summary.blockedCount,
    projectIntegrityBlocked: summary.projectIntegrityBlocked,
    persistenceRecovery: recoverySnapshot(
      run,
      summary,
      run.cancellation.startedAt
    ),
    cancellation: {
      ...run.cancellation,
      state: summary.state === 'retry_wait' ? 'draining' : 'completed',
      completedAt: summary.state === 'retry_wait' ? null : observedAt,
      active,
      recovered: summary.recovered,
      retryQueued: summary.retryQueued,
      blocked: summary.blocked,
      message: summary.message.slice(0, 500)
    }
  };
  if (summary.state === 'project_integrity_blocked') {
    return updateBuiltinGenerationRun(run, {
      ...common,
      phase: 'attention-required',
      projectIntegrityBlocked: true,
      nextRetryAt: null,
      lastError: summary.message,
      cancellation: { ...common.cancellation, state: 'blocked', completedAt: null },
      sessionTermination: {
        ...run.sessionTermination,
        state: 'blocked',
        executionId,
        activeClaims: active,
        message: summary.message.slice(0, 500)
      }
    }, observedAt);
  }
  if (summary.state === 'retry_wait') {
    return updateBuiltinGenerationRun(run, {
      ...common,
      phase: cancellingPhase,
      lastError: '',
      sessionTermination: {
        ...run.sessionTermination,
        state: 'draining',
        executionId,
        activeClaims: active,
        message: summary.message.slice(0, 500)
      }
    }, observedAt);
  }
  const acknowledged = summary.state === 'recovered';
  return updateBuiltinGenerationRun(run, {
    ...common,
    phase: run.postCancelIntent === 'rebuild' ? 'cancelling_rebuild' : 'cancelled',
    nextRetryAt: null,
    lastError: '',
    sessionTermination: {
      ...run.sessionTermination,
      state: acknowledged ? 'acknowledged' : 'isolated',
      executionId,
      acknowledgedAt: acknowledged ? observedAt : null,
      activeClaims: 0,
      message: summary.message.slice(0, 500)
    }
  }, observedAt);
};

export const beginGenerationCancellation = ({
  run,
  postCancelIntent = 'none',
  pendingRebuildConfig = null,
  observedAt
}) => {
  if (!['none', 'rebuild'].includes(postCancelIntent) || !isCanonicalTime(observedAt)
    || (postCancelIntent === 'rebuild') !== (pendingRebuildConfig !== null)) {
    fail('GENERATION_CONTROL_INPUT_INVALID', '取消或 rebuild 登记参数无效');
  }
  const startedAt = run.cancellation.startedAt ?? observedAt;
  const deadlineAt = run.cancellation.deadlineAt
    ?? new Date(Date.parse(startedAt) + GENERATION_CANCELLATION_TIMEOUT_MS).toISOString();
  return updateBuiltinGenerationRun(run, {
    controlRevision: nextBuiltinGenerationControlRevision(run),
    desiredState: 'cancelled',
    phase: postCancelIntent === 'rebuild' ? 'cancelling_rebuild' : 'cancelling',
    postCancelIntent,
    pendingRebuildConfig,
    nextRetryAt: null,
    cancellation: {
      ...run.cancellation,
      state: 'requested',
      startedAt,
      deadlineAt,
      completedAt: null,
      message: postCancelIntent === 'rebuild'
        ? '已停止领取新项目；最多用 1 分钟保存已生成图片，完成后自动从头重建。'
        : '已停止领取新项目；最多用 1 分钟保存已生成但未落库的图片。'
    },
    sessionTermination: {
      ...run.sessionTermination,
      state: 'stop_requested',
      requestedAt: run.sessionTermination.requestedAt ?? startedAt,
      deadlineAt,
      acknowledgedAt: null,
      message: '已请求旧 generation execution 停止领取并安全退出。'
    }
  }, observedAt);
};
