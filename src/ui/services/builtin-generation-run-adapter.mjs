const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const RUN_ID = /^builtin-run-[a-f0-9]{32}$/u;
const PHASES = new Set([
  'idle', 'waiting-safe-stop', 'preparing', 'classifying', 'queue-ready',
  'dispatching', 'generating', 'recovering', 'pausing', 'paused',
  'recovering-output', 'cancelling', 'cancelling_rebuild',
  'attention-required', 'completed', 'completed_with_failures',
  'completed_with_blocked', 'cancelled'
]);
const MODES = new Set([null, 'reuse-or-build', 'reclassify-selected']);
const DESIRED_STATES = new Set([null, 'running', 'paused', 'cancelled']);
const INTENTS = new Set([null, 'incremental', 'rebuild']);
const POST_CANCEL_INTENTS = new Set(['none', 'rebuild']);
const COUNT_KEYS = Object.freeze([
  'total', 'selected', 'unselected', 'pending', 'completed', 'failed', 'active'
]);
const RECOVERY_STATES = new Set([
  'idle', 'pending', 'recovering', 'retry_wait', 'recovered', 'retry_queued', 'blocked'
]);
const RECOVERY_KEYS = Object.freeze([
  'state', 'detected', 'recovered', 'retryQueued', 'blocked', 'nextRetryAt', 'message'
]);
const CANCELLATION_STATES = new Set(['idle', 'requested', 'draining', 'completed', 'blocked']);
const CANCELLATION_KEYS = Object.freeze([
  'state', 'startedAt', 'deadlineAt', 'completedAt', 'active', 'recovered',
  'retryQueued', 'blocked', 'message'
]);
const SESSION_TERMINATION_STATES = new Set([
  'idle', 'stop_requested', 'draining', 'acknowledged', 'isolated', 'blocked'
]);
const SESSION_TERMINATION_KEYS = Object.freeze([
  'state', 'executionId', 'requestedAt', 'deadlineAt', 'acknowledgedAt',
  'activeClaims', 'message'
]);
const EXECUTION_ID = /^execution-[a-f0-9]{32}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const QUARANTINE_ACTIONS = new Set([
  'recheck_quarantined_result', 'discard_quarantined_result'
]);
const PENDING_REBUILD_KEYS = Object.freeze([
  'version', 'pendingRunId', 'confirmedAt', 'completionPolicy', 'promptPresetId',
  'basePromptFingerprint', 'styleFingerprint', 'referenceFingerprint', 'enabledSheets',
  'generationLimit', 'batchFingerprint', 'candidateFingerprint', 'createdAt'
]);
const QUARANTINED_RESULT_KEYS = Object.freeze([
  'version', 'claimId', 'executionId', 'lane', 'assetKey', 'reasonCode', 'message',
  'generatedImagePath', 'pngSha256', 'threadId', 'turnId', 'itemId', 'createdAt',
  'availableActions'
]);

export class BuiltinGenerationRunAdapterError extends Error {
  constructor(code, message, cause = null) {
    super(message);
    this.name = 'BuiltinGenerationRunAdapterError';
    this.code = code;
    this.cause = cause;
  }
}

const fail = (code, message, cause) => { throw new BuiltinGenerationRunAdapterError(code, message, cause); };
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
const requiredWithOptionalKeys = (value, required, optional) => value
  && typeof value === 'object'
  && !Array.isArray(value)
  && required.every((key) => Object.hasOwn(value, key))
  && Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
const projectId = (value) => {
  if (typeof value !== 'string' || !PROJECT_ID.test(value)) fail('INVALID_PROJECT_ID', '项目编号无效');
  return value;
};
const quarantineClaimId = (value) => {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9-]{0,127}$/u.test(value)) {
    fail('INVALID_QUARANTINE_ACTION', '隔离结果 claimId 无效');
  }
  return value;
};
const timeOrNull = (value) => value === null
  || (typeof value === 'string' && Number.isFinite(Date.parse(value)));
const boundedText = (value, label, { empty = false, max = 500 } = {}) => {
  if (typeof value !== 'string' || (!empty && !value) || value.length > max || value.includes('\0')) {
    fail('INVALID_RESPONSE', `${label}无效`);
  }
  return value;
};
const count = (value) => Number.isSafeInteger(value) && value >= 0
  ? value
  : fail('INVALID_RESPONSE', '任务数量无效');

const optionalOpaqueId = (value, label) => value === null
  ? null
  : boundedText(value, label, { max: 512 });

const quarantinedResults = (value) => {
  if (!Array.isArray(value) || value.length > 50_000) {
    fail('INVALID_RESPONSE', '隔离结果列表无效');
  }
  const claims = new Set();
  return Object.freeze(value.map((entry) => {
    if (!exactKeys(entry, QUARANTINED_RESULT_KEYS)
      || entry.version !== 1
      || !Array.isArray(entry.availableActions)
      || entry.availableActions.length > QUARANTINE_ACTIONS.size
      || !timeOrNull(entry.createdAt) || entry.createdAt === null
      || !(entry.generatedImagePath === null || typeof entry.generatedImagePath === 'string')
      || !(entry.pngSha256 === null || SHA256.test(entry.pngSha256))
      || (entry.generatedImagePath === null) !== (entry.pngSha256 === null)) {
      fail('INVALID_RESPONSE', '隔离结果结构无效');
    }
    const claimId = boundedText(entry.claimId, '隔离 claimId', { max: 512 });
    if (claims.has(claimId)) fail('INVALID_RESPONSE', '隔离 claimId 重复');
    claims.add(claimId);
    const availableActions = entry.availableActions.filter((action) => (
      QUARANTINE_ACTIONS.has(action)
    ));
    return Object.freeze({
      ...entry,
      claimId,
      executionId: boundedText(entry.executionId, '隔离 executionId', { max: 512 }),
      lane: boundedText(entry.lane, '隔离 lane', { max: 80 }),
      assetKey: boundedText(entry.assetKey, '隔离 assetKey', { max: 1024 }),
      reasonCode: boundedText(entry.reasonCode, '隔离 reasonCode', { max: 120 }),
      message: boundedText(entry.message, '隔离消息'),
      threadId: optionalOpaqueId(entry.threadId, '隔离 threadId'),
      turnId: optionalOpaqueId(entry.turnId, '隔离 turnId'),
      itemId: optionalOpaqueId(entry.itemId, '隔离 itemId'),
      availableActions: Object.freeze(availableActions)
    });
  }));
};

const pendingRebuildConfig = (value) => {
  if (value === null) return null;
  if (!exactKeys(value, PENDING_REBUILD_KEYS)
    || value.version !== 1
    || !RUN_ID.test(value.pendingRunId)
    || value.completionPolicy !== 'rebuild'
    || !timeOrNull(value.confirmedAt) || value.confirmedAt === null
    || !timeOrNull(value.createdAt) || value.createdAt === null
    || !['basePromptFingerprint', 'styleFingerprint', 'referenceFingerprint',
      'batchFingerprint', 'candidateFingerprint'].every((key) => SHA256.test(value[key]))
    || typeof value.promptPresetId !== 'string' || !value.promptPresetId
    || !Array.isArray(value.enabledSheets) || value.enabledSheets.length < 1
    || new Set(value.enabledSheets).size !== value.enabledSheets.length
    || value.enabledSheets.some((sheet) => typeof sheet !== 'string' || !sheet)
    || !Number.isSafeInteger(value.generationLimit) || value.generationLimit < 0) {
    fail('INVALID_RESPONSE', '自动重建冻结配置无效');
  }
  return Object.freeze({ ...value, enabledSheets: Object.freeze([...value.enabledSheets]) });
};

export const builtinGenerationRunDto = (value) => {
  const v1Keys = [
    'version', 'projectId', 'runId', 'desiredState', 'mode', 'phase', 'reasonCode',
    'message', 'counts', 'retry', 'presetConfirmedAt', 'updatedAt', 'canStart',
    'canPause', 'canContinue', 'canReclassify', 'canCancel'
  ];
  const v2 = exactKeys(value, v1Keys) && value.version === 1
    ? {
        ...value,
        version: 2,
        recovery: {
          state: 'idle', detected: 0, recovered: 0, retryQueued: 0,
          blocked: 0, nextRetryAt: null, message: ''
        }
      }
    : value;
  const v2Keys = [...v1Keys, 'recovery'];
  const v3 = exactKeys(v2, v2Keys) && v2.version === 2
    ? {
        ...v2,
        version: 3,
        intent: v2.mode === 'reclassify-selected' ? 'rebuild'
          : v2.mode === 'reuse-or-build' ? 'incremental' : null,
        postCancelIntent: 'none',
        cancellation: {
          state: 'idle', startedAt: null, deadlineAt: null, completedAt: null,
          active: 0, recovered: 0, retryQueued: 0, blocked: 0, message: ''
        },
        sessionTermination: {
          state: 'idle', executionId: null, requestedAt: null, deadlineAt: null,
          acknowledgedAt: null, activeClaims: 0, message: ''
        }
      }
    : v2;
  const v3Keys = [
    ...v2Keys, 'intent', 'postCancelIntent', 'cancellation', 'sessionTermination'
  ];
  const v4OptionalKeys = [
    'quarantinedResults', 'blockedCount', 'projectIntegrityBlocked',
    'pendingRebuildConfig', 'canCancelPendingRebuild'
  ];
  const upgraded = requiredWithOptionalKeys(v3, v3Keys, v4OptionalKeys)
    && [3, 4].includes(v3.version)
    ? {
        ...v3,
        version: 4,
        postCancelIntent: !Object.hasOwn(v3, 'pendingRebuildConfig')
          && v3.postCancelIntent === 'rebuild'
          ? 'none'
          : v3.postCancelIntent,
        quarantinedResults: v3.quarantinedResults ?? [],
        blockedCount: v3.blockedCount ?? 0,
        projectIntegrityBlocked: v3.projectIntegrityBlocked ?? false,
        pendingRebuildConfig: v3.pendingRebuildConfig ?? null,
        canCancelPendingRebuild: v3.canCancelPendingRebuild ?? false
      }
    : v3;
  const unknownPhase = !PHASES.has(upgraded?.phase);
  const normalized = unknownPhase
    ? {
        ...upgraded,
        phase: 'attention-required',
        reasonCode: 'UNKNOWN_INTEGRITY_BLOCK',
        message: '检测到无法识别的安全阻断状态；已停止新的写入操作，请检查诊断记录。',
        canStart: false,
        canPause: false,
        canContinue: false,
        canReclassify: false,
        canCancel: false,
        canCancelPendingRebuild: false
      }
    : upgraded;
  if (!exactKeys(normalized, [...v3Keys, ...v4OptionalKeys]) || normalized.version !== 4
    || !PHASES.has(normalized.phase)
    || !MODES.has(normalized.mode) || !DESIRED_STATES.has(normalized.desiredState)
    || !INTENTS.has(normalized.intent) || !POST_CANCEL_INTENTS.has(normalized.postCancelIntent)
    || !(normalized.runId === null || RUN_ID.test(normalized.runId))
    || !timeOrNull(normalized.presetConfirmedAt) || !timeOrNull(normalized.updatedAt)
    || !exactKeys(normalized.counts, COUNT_KEYS)
    || !exactKeys(normalized.retry, ['attempt', 'nextRetryAt', 'lastError'])
    || !Number.isSafeInteger(normalized.retry.attempt) || normalized.retry.attempt < 0
    || !timeOrNull(normalized.retry.nextRetryAt)
    || !exactKeys(normalized.recovery, RECOVERY_KEYS)
    || !RECOVERY_STATES.has(normalized.recovery.state)
    || !['detected', 'recovered', 'retryQueued', 'blocked'].every((key) => (
      Number.isSafeInteger(normalized.recovery[key]) && normalized.recovery[key] >= 0
    ))
    || !timeOrNull(normalized.recovery.nextRetryAt)
    || !exactKeys(normalized.cancellation, CANCELLATION_KEYS)
    || !CANCELLATION_STATES.has(normalized.cancellation.state)
    || !timeOrNull(normalized.cancellation.startedAt)
    || !timeOrNull(normalized.cancellation.deadlineAt)
    || !timeOrNull(normalized.cancellation.completedAt)
    || !['active', 'recovered', 'retryQueued', 'blocked'].every((key) => (
      Number.isSafeInteger(normalized.cancellation[key]) && normalized.cancellation[key] >= 0
    ))
    || !exactKeys(normalized.sessionTermination, SESSION_TERMINATION_KEYS)
    || !SESSION_TERMINATION_STATES.has(normalized.sessionTermination.state)
    || !(normalized.sessionTermination.executionId === null
      || EXECUTION_ID.test(normalized.sessionTermination.executionId))
    || !timeOrNull(normalized.sessionTermination.requestedAt)
    || !timeOrNull(normalized.sessionTermination.deadlineAt)
    || !timeOrNull(normalized.sessionTermination.acknowledgedAt)
    || !Number.isSafeInteger(normalized.sessionTermination.activeClaims)
    || normalized.sessionTermination.activeClaims < 0
    || !Array.isArray(normalized.quarantinedResults)
    || !Number.isSafeInteger(normalized.blockedCount) || normalized.blockedCount < 0
    || typeof normalized.projectIntegrityBlocked !== 'boolean'
    || typeof normalized.canCancelPendingRebuild !== 'boolean'
    || !['canStart', 'canPause', 'canContinue', 'canReclassify', 'canCancel']
      .every((key) => typeof normalized[key] === 'boolean')) {
    fail('INVALID_RESPONSE', '内置出图任务状态无效');
  }
  const normalizedQuarantinedResults = quarantinedResults(normalized.quarantinedResults);
  if (Object.hasOwn(v3, 'blockedCount')
    && Object.hasOwn(v3, 'quarantinedResults')
    && normalized.blockedCount !== normalizedQuarantinedResults.length) {
    fail('INVALID_RESPONSE', '隔离结果数量与阻断数量不一致');
  }
  const normalizedPendingRebuildConfig = pendingRebuildConfig(normalized.pendingRebuildConfig);
  if ((normalized.postCancelIntent === 'rebuild') !== (normalizedPendingRebuildConfig !== null)) {
    fail('INVALID_RESPONSE', '自动重建意图与冻结配置不一致');
  }
  return Object.freeze({
    ...normalized,
    projectId: projectId(normalized.projectId),
    reasonCode: boundedText(normalized.reasonCode, 'reasonCode', { max: 80 }),
    message: boundedText(normalized.message, '任务消息'),
    counts: Object.freeze(Object.fromEntries(COUNT_KEYS.map((key) => [key, count(normalized.counts[key])]))),
    retry: Object.freeze({
      attempt: normalized.retry.attempt,
      nextRetryAt: normalized.retry.nextRetryAt,
      lastError: boundedText(normalized.retry.lastError, '恢复错误', { empty: true })
    }),
    recovery: Object.freeze({
      ...normalized.recovery,
      message: boundedText(normalized.recovery.message, '落库恢复消息', { empty: true })
    }),
    cancellation: Object.freeze({
      ...normalized.cancellation,
      message: boundedText(normalized.cancellation.message, '取消收尾消息', { empty: true })
    }),
    sessionTermination: Object.freeze({
      ...normalized.sessionTermination,
      message: boundedText(normalized.sessionTermination.message, '会话终止消息', { empty: true })
    }),
    quarantinedResults: normalizedQuarantinedResults,
    pendingRebuildConfig: normalizedPendingRebuildConfig
  });
};

const parseResponse = async (response, label) => {
  let payload;
  try { payload = await response.json(); } catch (error) {
    fail('INVALID_RESPONSE', `${label}不是有效 JSON`, error);
  }
  if (!response.ok || payload?.ok !== true) {
    fail(payload?.error?.code || 'REQUEST_FAILED', payload?.error?.message || `${label}失败`);
  }
  if (!exactKeys(payload, ['ok', 'data'])) fail('INVALID_RESPONSE', `${label}响应字段无效`);
  return builtinGenerationRunDto(payload.data);
};

export class BuiltinGenerationRunAdapter {
  constructor({ fetchImpl = globalThis.fetch?.bind(globalThis), baseUrl = '' } = {}) {
    this.fetchImpl = fetchImpl;
    this.baseUrl = String(baseUrl || '').replace(/\/+$/u, '');
  }

  async request(project, suffix, { method = 'GET', body = undefined } = {}) {
    const id = projectId(project);
    if (typeof this.fetchImpl !== 'function') fail('RUN_API_UNAVAILABLE', '内置出图任务接口不可用');
    let response;
    try {
      response = await this.fetchImpl(
        `${this.baseUrl}/api/projects/${encodeURIComponent(id)}/builtin-generation/run${suffix}`,
        {
          method,
          headers: body === undefined
            ? { accept: 'application/json' }
            : { accept: 'application/json', 'content-type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) })
        }
      );
    } catch (error) {
      fail('RUN_NETWORK_ERROR', '内置出图任务状态暂时不可用', error);
    }
    const result = await parseResponse(response, '内置出图任务');
    if (result.projectId !== id) fail('PROJECT_MISMATCH', '内置出图任务不属于当前项目');
    return result;
  }

  getStatus({ projectId: id }) {
    return this.request(id, '');
  }

  start({ projectId: id, mode, expectedPresetConfirmedAt }) {
    if (!['reuse-or-build', 'reclassify-selected'].includes(mode)
      || typeof expectedPresetConfirmedAt !== 'string'
      || !Number.isFinite(Date.parse(expectedPresetConfirmedAt))) {
      fail('INVALID_RUN_REQUEST', '启动内置出图任务参数无效');
    }
    return this.request(id, '/start', {
      method: 'POST',
      body: { mode, expectedPresetConfirmedAt }
    });
  }

  continueRun({ projectId: id }) {
    return this.request(id, '/continue', { method: 'POST' });
  }

  abandonRecovery({ projectId: id }) {
    return this.request(id, '/abandon-recovery', { method: 'POST' });
  }

  pause({ projectId: id }) {
    return this.request(id, '/pause', { method: 'POST' });
  }

  cancel({ projectId: id }) {
    return this.request(id, '', { method: 'DELETE' });
  }

  cancelPendingRebuild({ projectId: id }) {
    return this.request(id, '/cancel-pending-rebuild', { method: 'POST' });
  }

  recheckQuarantinedResult({ projectId: id, claimId }) {
    return this.request(id, '/quarantined-results/recheck', {
      method: 'POST',
      body: { claimId: quarantineClaimId(claimId) }
    });
  }

  discardQuarantinedResult({ projectId: id, claimId, requeue, confirmed }) {
    if (typeof requeue !== 'boolean' || confirmed !== true) {
      fail(
        confirmed === true
          ? 'INVALID_QUARANTINE_ACTION'
          : 'QUARANTINE_DISCARD_CONFIRMATION_REQUIRED',
        confirmed === true ? '必须明确是否重新生成' : '放弃隔离结果需要二次确认'
      );
    }
    return this.request(id, '/quarantined-results/discard', {
      method: 'POST',
      body: { claimId: quarantineClaimId(claimId), requeue, confirmed: true }
    });
  }
}
