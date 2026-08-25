const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const RUN_ID = /^builtin-run-[a-f0-9]{32}$/u;
const PHASES = new Set([
  'idle', 'waiting-safe-stop', 'preparing', 'classifying', 'queue-ready',
  'dispatching', 'generating', 'recovering', 'pausing', 'paused',
  'recovering-output', 'cancelling',
  'attention-required', 'completed', 'cancelled'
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
const projectId = (value) => {
  if (typeof value !== 'string' || !PROJECT_ID.test(value)) fail('INVALID_PROJECT_ID', '项目编号无效');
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
  const normalized = exactKeys(v2, v2Keys) && v2.version === 2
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
  if (!exactKeys(normalized, [
    ...v2Keys, 'intent', 'postCancelIntent', 'cancellation', 'sessionTermination'
  ]) || normalized.version !== 3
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
    || !['canStart', 'canPause', 'canContinue', 'canReclassify', 'canCancel']
      .every((key) => typeof normalized[key] === 'boolean')) {
    fail('INVALID_RESPONSE', '内置出图任务状态无效');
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
    })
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
}
